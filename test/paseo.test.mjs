#!/usr/bin/env node
// paseo 兼容回归：paseo 托管的 pi 子进程必须「按轮持锁」，空闲时一条锁都不许留。
//
// 验证四点（对应现实里 TUI 报「另一个活进程正在用这个会话」的那个 bug）：
//   1. 刚启动、还没干活的 paseo agent → 会话上没有任何锁（TUI 可以 /resume）
//   2. 收到 RPC 输入时认领锁，owner 记 source=paseo:*、idleYield=true
//   3. 运行期间别的进程来抢 → conflict，且提示里说明「空闲时会自动让锁」
//   4. agent_settled 之后锁被放掉（进程还活着，但不再占会话）
//
// 注意：RPC 模式的会话文件是第一次写盘时才落盘的，所以第 1 步用「锁里没有指向本
// 临时 cwd 的 sessionFile」来判，而不是等 .jsonl。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { claim, readOwner, release } from "../core.mjs";
import { requirePi } from "./_e2e.mjs";

requirePi("paseo");

const here = path.dirname(new URL(import.meta.url).pathname);
const agentDir = path.join(os.homedir(), ".pi", "agent");
const lockRoot = path.join(agentDir, "session-locks");
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-lock-paseo-"));
const sessionId = randomUUID();

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms, step = 100) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await wait(step);
  }
};

/** 找出「指向本次临时 cwd」的锁（会话文件第一次写盘才出现，所以先按 cwd 认）。 */
const findLock = () => {
  if (!fs.existsSync(lockRoot)) return null;
  for (const name of fs.readdirSync(lockRoot)) {
    const dir = path.join(lockRoot, name);
    const owner = readOwner(dir);
    if (owner?.sessionFile?.includes(path.basename(cwd))) return { dir, owner };
  }
  return null;
};

const daemon = spawn(process.execPath, [path.join(here, "fake-paseo-daemon.mjs"), cwd, sessionId], {
  cwd,
  stdio: ["pipe", "pipe", "pipe"],
});
let out = "";
daemon.stdout.on("data", (c) => {
  out += c.toString("utf8");
});
daemon.stderr.on("data", (c) => {
  out += c.toString("utf8");
});
const stop = () => {
  try {
    daemon.kill("SIGTERM");
  } catch {}
};

try {
  // 1) 空闲的 paseo agent 不占会话
  await wait(4000);
  check("idle paseo agent holds no lock", findLock() === null, findLock()?.owner?.source ?? "no lock");

  // 2) 真正干活时认领，标成 paseo + idleYield
  daemon.stdin.write(`${JSON.stringify({ id: "p1", type: "prompt", message: "只回复 ok，不要用任何工具" })}\n`);
  const hit = await waitFor(findLock, 20000);
  check("claim on rpc input", Boolean(hit), hit ? `pid=${hit.owner.pid}` : `no lock; out=${out.slice(0, 200)}`);
  if (hit) {
    check("owner source is paseo", /^paseo:/.test(hit.owner.source ?? ""), hit.owner.source ?? "-");
    check("owner marked idleYield", hit.owner.idleYield === true, String(hit.owner.idleYield));

    // 3) 运行期别人来抢 → conflict + 提示里带「空闲时会自动让锁」
    const grab = claim(hit.owner.sessionFile, { agentDir });
    check("concurrent claim conflicts", grab.state === "conflict", grab.state);
    check("conflict explains idle yield", /空闲时会自动让锁/.test(grab.warning ?? ""), (grab.warning ?? "").slice(0, 100));

    // 4) 跑完就放锁
    const gone = await waitFor(() => (fs.existsSync(hit.dir) ? null : true), 120000, 300);
    check("lock released after settle (process still alive)", Boolean(gone), fs.existsSync(hit.dir) ? "still locked" : "released");
    check("paseo child still alive", daemon.exitCode === null);
  }
} finally {
  stop();
  await wait(1500);
  const sessionsRoot = path.join(agentDir, "sessions");
  for (const dir of fs.readdirSync(sessionsRoot)) {
    if (!dir.startsWith("--") || !dir.includes("-pi-session-lock-paseo-")) continue;
    fs.rmSync(path.join(sessionsRoot, dir), { recursive: true, force: true });
  }
  const stale = findLock();
  if (stale) fs.rmSync(stale.dir, { recursive: true, force: true });
  fs.rmSync(cwd, { recursive: true, force: true });
}

console.log(failures === 0 ? "PASEO: OK" : `PASEO: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
