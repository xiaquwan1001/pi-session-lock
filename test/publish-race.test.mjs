#!/usr/bin/env node
// 并发 claim 的发布窗口（2026-12-06 复核 p2-3）。
//
// 旧写法 `mkdir(dir)` + `writeFileSync(dir/owner.json)` 是两步：并发 claimer 会在两步之间
// 读到「目录在、owner 缺失」→ 返回 unknown，而扩展对 unknown 是 fail-open（`extensions/session-lock.ts`
// 只 warn 不拦）⇒ 并发保护在微秒级窗口里失效，两个写者都以为可以用这个会话。
//
// 现在发布是原子的：`mkdir(<dir>.tmp.*)` → 写 owner.json → `rename(tmp, dir)`。目标位要么不存在
// （rename 成功），要么是一把完整锁（rename 失败 EEXIST/ENOTEMPTY）⇒ 输家拿到的是 **conflict**，
// 一个「说不清」的 unknown 都不该出现。
//
// 用两个子进程 + barrier + 打在「写 owner.json」上的不同延迟造出最坏交错，断言：
//   ① 每轮恰好一个 owned；输家必须是 conflict（不是 unknown，那正是要消灭的状态）；
//   ② 盘上 owner.json 是赢家那把；
//   ③ 不留 .tmp.* 发布残留。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { lockDirFor, readOwner } from "../core.mjs";

const CHILD = fileURLToPath(new URL("./publish-race-child.mjs", import.meta.url));
const ROUNDS = 5;
// 两侧延迟不同：先发布的一方占住目录，后发布的一方必须在**完整**锁上判出 conflict。
const DELAYS = [150, 300];

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-lock-publish-race-"));
const agentDir = path.join(root, "agent");
const lockRoot = path.join(agentDir, "session-locks");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const leftovers = (marker) => {
  try {
    return fs.readdirSync(lockRoot).filter((name) => name.includes(marker));
  } catch {
    return [];
  }
};

const runChild = (sessionFile, barrierDir, delayMs) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CHILD, sessionFile, agentDir, barrierDir, String(delayMs)], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PI_SESSION_LOCK: "on", PI_CODING_AGENT_DIR: agentDir },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("error", reject);
    child.on("exit", (code) => {
      const line = out.trim().split("\n").filter(Boolean).pop();
      if (code !== 0 || !line) {
        reject(new Error(`child exit ${code} stdout=${out.trim() || "-"} stderr=${err.trim() || "-"}`));
        return;
      }
      resolve(JSON.parse(line));
    });
  });

/** 起两个子进程、等它们都到 barrier 上，再一起放行，返回两侧的 claim 结果。 */
const raceOnce = async (sessionFile) => {
  const barrierDir = fs.mkdtempSync(path.join(root, "barrier-"));
  const both = Promise.all(DELAYS.map((delay) => runChild(sessionFile, barrierDir, delay)));
  const until = Date.now() + 20_000;
  while (fs.readdirSync(barrierDir).filter((name) => name.startsWith("ready.")).length < 2) {
    if (Date.now() > until) throw new Error("子进程没在 20s 内到达 barrier");
    await sleep(5);
  }
  fs.writeFileSync(path.join(barrierDir, "go"), "");
  const results = await both;
  fs.rmSync(barrierDir, { recursive: true, force: true });
  return results;
};

for (let round = 1; round <= ROUNDS; round += 1) {
  const sessionFile = path.join(root, "proj", `publish-${randomUUID()}.jsonl`);
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  fs.writeFileSync(sessionFile, '{"type":"session"}\n');
  const dir = lockDirFor(sessionFile, { agentDir });
  let results = [];
  try {
    results = await raceOnce(sessionFile);
  } catch (error) {
    check(`round ${round}/${ROUNDS}`, false, error.message);
    continue;
  }
  const owned = results.filter((r) => r.ok && r.state === "owned");
  const rest = results.filter((r) => !(r.ok && r.state === "owned"));
  const noUnknown = rest.every((r) => r.state === "conflict");
  const onDisk = readOwner(dir);
  const diskIsWinner = Boolean(onDisk) && owned.length === 1 && onDisk.pid === owned[0].pid;
  const junk = leftovers(".tmp.");
  const ok = owned.length === 1 && noUnknown && diskIsWinner && junk.length === 0;
  check(
    `round ${round}/${ROUNDS} 恰好一个 owned、输家是 conflict（不是 unknown）、盘上 owner 是赢家、无 .tmp 残留`,
    ok,
    ok
      ? `winner pid ${owned[0].pid} / loser ${rest.map((r) => `${r.state}:${r.reason}`).join(",")}`
      : `results=${JSON.stringify(results)} disk=${JSON.stringify(onDisk)} junk=${junk.join(",")}`,
  );
  fs.rmSync(dir, { recursive: true, force: true });
}

fs.rmSync(root, { recursive: true, force: true });
console.log(failures === 0 ? "PUBLISH-RACE: OK" : `PUBLISH-RACE: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
