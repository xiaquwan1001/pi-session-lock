#!/usr/bin/env node
// 两进程互斥：A 先占住会话（prompt → started），B 对同一会话的输入必须被拦（handled）。
// 这是「扩展 × 扩展」方向；hub × 扩展 的方向见 ~/pi-hub-suite/pi-hub/test/interop-desktop-lock.mjs。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { requirePi } from "./_e2e.mjs";

requirePi("two-process");

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-lock-2proc-"));
const sessionId = randomUUID();

const start = () => {
  const child = spawn("pi", ["--mode", "rpc", "--session-id", sessionId], {
    cwd,
    // 这个用例专门验老语义的逃生阀：PI_SESSION_LOCK_CONFLICT=block 时直接拦输入、不 fork。
    env: { ...process.env, PI_SESSION_LOCK_CONFLICT: "block" },
  });
  const state = { child, buf: "", dispositions: [], notes: [] };
  child.stdout.on("data", (chunk) => {
    state.buf += chunk.toString("utf8");
    let i;
    while ((i = state.buf.indexOf("\n")) >= 0) {
      const line = state.buf.slice(0, i);
      state.buf = state.buf.slice(i + 1);
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (rec.type === "response" && rec.command === "prompt") {
        state.dispositions.push(rec.data?.disposition ?? rec.error ?? "error");
      }
      if (rec.type === "extension_ui_request" && rec.method === "notify") state.notes.push(rec.message);
    }
  });
  return state;
};

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const prompt = (s) => s.child.stdin.write(`${JSON.stringify({ id: "p", type: "prompt", message: "锁互斥测试，请勿执行工具" })}\n`);
const stop = (s) => {
  try {
    s.child.kill("SIGTERM");
  } catch {
    // ignore
  }
};

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const a = start();
await wait(6000);
prompt(a);
await wait(5000);
const b = start();
await wait(6000);
prompt(b);
await wait(8000);

check("owner input accepted", a.dispositions.includes("started"), `A=${JSON.stringify(a.dispositions)}`);
check("second process input blocked", b.dispositions.includes("handled"), `B=${JSON.stringify(b.dispositions)}`);
check("second process warned", b.notes.some((n) => /🔒/.test(n)), b.notes.slice(-1)[0]?.slice(0, 80) ?? "no notify");

stop(a);
stop(b);
await wait(1500);

// 清理：删掉这次生成的会话目录
for (const dir of fs.readdirSync(path.join(os.homedir(), ".pi", "agent", "sessions"))) {
  if (!dir.startsWith("--") || !dir.includes("-pi-session-lock-2proc-")) continue;
  fs.rmSync(path.join(os.homedir(), ".pi", "agent", "sessions", dir), { recursive: true, force: true });
}
fs.rmSync(cwd, { recursive: true, force: true });

console.log(failures === 0 ? "TWO-PROCESS: OK" : `TWO-PROCESS: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);