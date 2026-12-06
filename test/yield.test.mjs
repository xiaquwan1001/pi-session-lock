#!/usr/bin/env node
// 让锁协议端到端（TUI 空转挡着 paseo 的那个方向）：
//   A（普通 pi，不认 paseo）先占住会话并跑完一轮 —— 非 paseo 进程空闲也持锁；
//   B（paseo 托管的 pi）同一会话空闲不持锁；给 B 一条消息 → 冲突 → B 写让锁请求 →
//   A 空闲时让出 → B 认领后把那条消息重放，跑完再放锁。
//
// 观察点：A 的锁消失（让锁生效）、B 拿到锁（重放真的跑了）、A 收到「已让给」提示。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { readOwner, readYieldRequest } from "../core.mjs";
import { requirePi } from "./_e2e.mjs";

requirePi("yield");

const here = path.dirname(new URL(import.meta.url).pathname);
const agentDir = path.join(os.homedir(), ".pi", "agent");
const lockRoot = path.join(agentDir, "session-locks");
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-lock-yield-"));
const sessionId = randomUUID();

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms, step = 200) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await wait(step);
  }
};

const locks = () => {
  if (!fs.existsSync(lockRoot)) return [];
  return fs
    .readdirSync(lockRoot)
    .map((name) => path.join(lockRoot, name))
    .map((dir) => ({ dir, owner: readOwner(dir) }))
    .filter((entry) => entry.owner?.sessionFile?.includes(path.basename(cwd)));
};
const lockOf = (pid) => locks().find((entry) => entry.owner?.pid === pid) ?? null;
// B 的锁写在 paseo 子 pi 进程名下（b.child.pid 是假冒 daemon），按 source 认
const paseoLock = () => locks().find((entry) => /^paseo:/.test(entry.owner?.source ?? "")) ?? null;

const startPi = ({ paseo, target = sessionId }) => {
  const state = { out: "", notes: [], child: null };
  const bin = paseo ? path.join(here, "fake-paseo-daemon.mjs") : null;
  state.child = spawn(
    paseo ? process.execPath : "pi",
    paseo ? [bin, cwd, target] : ["--mode", "rpc", target.startsWith("/") ? "--session" : "--session-id", target],
    { cwd, stdio: ["pipe", "pipe", "pipe"] },
  );
  const onData = (chunk) => {
    state.out += chunk.toString("utf8");
    for (const line of state.out.split("\n")) {
      try {
        const rec = JSON.parse(line);
        if (rec.type === "extension_ui_request" && rec.method === "notify") state.notes.push(rec.message);
      } catch {}
    }
  };
  state.child.stdout.on("data", onData);
  state.child.stderr.on("data", onData);
  return state;
};
const prompt = (state, id) => state.child.stdin.write(`${JSON.stringify({ id, type: "prompt", message: "只回复 ok，不要用任何工具" })}\n`);
const stop = (state) => {
  try {
    state.child.kill("SIGTERM");
  } catch {}
};

const a = startPi({ paseo: false });
let b = null;

try {
  // A 跑一轮：非 paseo 进程跑完（settle）仍然持锁
  await wait(6000);
  prompt(a, "a1");
  const aLock = await waitFor(() => lockOf(a.child.pid), 20000);
  check("A claims the session", Boolean(aLock), aLock ? aLock.owner.source : `no lock; out=${a.out.slice(-200)}`);
  await wait(8000); // 让 A 跑完一轮
  check("A keeps holding while idle (non-paseo)", Boolean(lockOf(a.child.pid)));
  if (!aLock) throw new Error("A never claimed; 后续断言无意义");

  // B（paseo）接到同一个会话文件上；空闲不持锁
  b = startPi({ paseo: true, target: aLock.owner.sessionFile });
  await wait(6000);

  // B（paseo）空闲不持锁；给 B 一条消息
  check("B holds nothing while idle", paseoLock() === null);
  prompt(b, "b1");
  const requested = await waitFor(() => readYieldRequest(aLock.dir), 20000);
  check("B asks A to yield", Boolean(requested), requested ? `by ${requested.source}` : "no yield request");

  // A 空闲时让锁；B 重放那条消息
  const aReleased = await waitFor(() => (lockOf(a.child.pid) ? null : true), 40000, 300);
  check("A yields while idle", Boolean(aReleased));
  const bLock = await waitFor(() => paseoLock(), 20000);
  check("B claims after yield (message replayed)", Boolean(bLock), bLock ? bLock.owner.source : "no lock");
  check("A told who took over", a.notes.some((n) => /让给/.test(n ?? "")), a.notes.slice(-1)[0]?.slice(0, 80) ?? "no notify");
  const bDone = await waitFor(() => (paseoLock() ? null : true), 120000, 300);
  check("B releases after replay", Boolean(bDone), paseoLock() ? "still locked" : "released");
} finally {
  stop(a);
  if (b) stop(b);
  await wait(1500);
  const sessionsRoot = path.join(agentDir, "sessions");
  for (const dir of fs.readdirSync(sessionsRoot)) {
    if (!dir.startsWith("--") || !dir.includes("-pi-session-lock-yield-")) continue;
    fs.rmSync(path.join(sessionsRoot, dir), { recursive: true, force: true });
  }
  for (const entry of locks()) fs.rmSync(entry.dir, { recursive: true, force: true });
  fs.rmSync(cwd, { recursive: true, force: true });
}

console.log(failures === 0 ? "YIELD: OK" : `YIELD: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
