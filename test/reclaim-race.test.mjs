#!/usr/bin/env node
// 并发回收同一把死锁（2026-12-06 审计 §1.3）。
//
// 旧写法 `readOwner 判 dead → rmSync(dir, recursive) → 重试 mkdir` 的窗口：
// A 已经 mkdir + 写好 owner.json，B 的 readOwner 却更早完成 ⇒ B 的 rm -rf 删掉 A 的活动锁，
// 随后 B 也认领成功 —— 双方都返回 owned（同一会话两个写者）。
//
// 这里锁三件事：
//   ① 正向：20 轮 × 两个子进程同时 claim 同一把**已证死**的锁 ⇒ 每轮恰好一个 owned,
//      另一侧 conflict/unknown，且盘上 owner.json 还是赢家那把（没被输家删掉）；
//   ② 阴性对照：同一把**活锁**（owner.pid 是活进程）两侧都只能 conflict，谁都不许接管；
//   ③ ABA 窗口：readOwner 与 rename 之间被人换成活锁时，必须放回活锁而不是删掉。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { claim, lockDirFor, readOwner, release } from "../core.mjs";

const CHILD = fileURLToPath(new URL("./reclaim-race-child.mjs", import.meta.url));
const ROUNDS = 20;

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-lock-reclaim-race-"));
const agentDir = path.join(root, "agent");
const lockRoot = path.join(agentDir, "session-locks");
const sessionFile = path.join(root, "proj", "s.jsonl");
fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
fs.writeFileSync(sessionFile, '{"type":"session"}\n');
const dir = lockDirFor(sessionFile, { agentDir });

const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
// 与 core.test.mjs 同式：pid 999999 = 已消失（dead），pid 1 = 活进程（live）
const foreignOwner = (pid) => ({
  v: 1,
  pid,
  host: os.hostname(),
  bootId,
  startTicks: (() => {
    try {
      return fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")[19];
    } catch {
      return "";
    }
  })(),
  sessionFile,
  instanceId: `foreign-${randomUUID()}`,
});

const seedLock = (owner) => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify(owner));
};
const seedDead = () => seedLock(foreignOwner(999999));
const seedLive = () => seedLock(foreignOwner(1));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const reclaimJunk = () => (fs.existsSync(lockRoot) ? fs.readdirSync(lockRoot).filter((n) => n.includes(".reclaim.")) : []);

const runChild = (barrierDir) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CHILD, sessionFile, agentDir, barrierDir], {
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
const raceOnce = async () => {
  const barrierDir = fs.mkdtempSync(path.join(root, "barrier-"));
  const both = Promise.all([runChild(barrierDir), runChild(barrierDir)]);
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

// ---- ① 正向：20 轮并发回收，每轮恰好一个 owned --------------------------------
for (let round = 1; round <= ROUNDS; round += 1) {
  seedDead();
  let results = [];
  try {
    results = await raceOnce();
  } catch (error) {
    check(`round ${round}/${ROUNDS}`, false, error.message);
    continue;
  }
  const owned = results.filter((r) => r.ok && r.state === "owned");
  const rest = results.filter((r) => !(r.ok && r.state === "owned"));
  const noSecondOwner = rest.every((r) => r.state === "conflict" || r.state === "unknown");
  const onDisk = readOwner(dir);
  const diskIsWinner = Boolean(onDisk) && owned.length === 1 && onDisk.pid === owned[0].pid;
  const junk = reclaimJunk();
  const ok = owned.length === 1 && noSecondOwner && diskIsWinner && junk.length === 0;
  check(
    `round ${round}/${ROUNDS} 恰好一个 owned、另一侧不持锁、盘上 owner 是赢家、无 .reclaim 残留`,
    ok,
    ok
      ? `winner pid ${owned[0].pid} / other ${rest.map((r) => r.state).join(",")}`
      : `results=${JSON.stringify(results)} disk=${JSON.stringify(onDisk)} junk=${junk.join(",")}`,
  );
}
fs.rmSync(dir, { recursive: true, force: true });

// ---- ② 阴性对照：活锁不许被「并发回收」顺手接管 -----------------------------
seedLive();
const liveResults = await raceOnce();
check(
  "活锁：两侧都 conflict、owner.json 未被改写",
  liveResults.every((r) => r.state === "conflict") && readOwner(dir)?.pid === 1 && reclaimJunk().length === 0,
  `results=${JSON.stringify(liveResults)} diskPid=${readOwner(dir)?.pid} junk=${reclaimJunk().join(",")}`,
);
fs.rmSync(dir, { recursive: true, force: true });

// ---- ③ ABA 窗口：readOwner 判死后、rename 之前被换成活锁 ----------------------
// 用一次性钩子把「另一个进程刚好回收完并写好自己的活锁」塞进那个窗口里：
// 正确实现 rename 之后会复核归档，发现是活锁就原样放回；不会把它删掉。
seedDead();
const live = foreignOwner(1);
const realRename = fs.renameSync;
let swapped = false;
fs.renameSync = function renameSyncWithRacingWriter(from, to) {
  if (!swapped && path.resolve(String(from)) === path.resolve(dir)) {
    swapped = true;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify(live));
  }
  return realRename.call(fs, from, to);
};
let abaResult;
try {
  abaResult = claim(sessionFile, { agentDir, source: "aba-test" });
} finally {
  fs.renameSync = realRename;
}
check(
  "ABA：抢到的是别人的活锁 → 返回 conflict，不认领",
  swapped && abaResult.state === "conflict" && abaResult.ok === false,
  `swapped=${swapped} result=${JSON.stringify({ ok: abaResult.ok, state: abaResult.state, reason: abaResult.reason })}`,
);
const restored = readOwner(dir);
check(
  "ABA：活锁被放回原位（pid/instanceId 未变），没有 .reclaim 残留",
  restored?.pid === 1 && restored?.instanceId === live.instanceId && reclaimJunk().length === 0,
  `owner=${JSON.stringify(restored)} junk=${reclaimJunk().join(",")}`,
);
// 兜底清理：万一实现退化成「接管成功」，也别把脏锁留给下一轮
if (abaResult.ok) release(abaResult.dir);
fs.rmSync(dir, { recursive: true, force: true });

fs.rmSync(root, { recursive: true, force: true });
console.log(failures === 0 ? "RECLAIM-RACE: OK" : `RECLAIM-RACE: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
