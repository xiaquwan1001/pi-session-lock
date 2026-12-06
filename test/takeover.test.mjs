#!/usr/bin/env node
// 削弱语义的「对方让步」分支：B 进入 A 的会话 → 请求让锁 → A 空闲看到请求释放 →
// B 接管**原会话**（不 fork），并被告知「对方已让出」。与 fork.test.mjs 是同一条流程的两个出口。
//
// 用 PI_SESSION_LOCK_YIELD_POLL_MS 把 A 的轮询压到 300ms，让「让锁」先于 grace 到期发生。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { peek } from "../core.mjs";
import { requirePi } from "./_e2e.mjs";

requirePi("takeover");

const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-lock-takeover-"));
const sessionId = randomUUID();
const encoded = `--${cwd.replace(/^\//, "").replaceAll("/", "-")}--`;
const sessionDir = path.join(agentDir, "sessions", encoded);
fs.mkdirSync(sessionDir, { recursive: true });

const sessionFile = path.join(sessionDir, `2026-12-05T00-00-00-000Z_${sessionId}.jsonl`);
const header = { type: "session", version: 3, id: sessionId, timestamp: "2026-12-05T00:00:00.000Z", cwd };
const entries = [
  { type: "message", id: "bbbb0001", parentId: null, timestamp: "2026-12-05T00:00:01.000Z", message: { role: "user", content: "接管测试的原始消息", timestamp: 1764892801000 } },
];
fs.writeFileSync(sessionFile, `${[header, ...entries].map((item) => JSON.stringify(item)).join("\n")}\n`);

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const start = (env) => {
  const state = { child: null, buf: "", notes: [], responses: new Map() };
  state.child = spawn("pi", ["--mode", "rpc", "--session-id", sessionId], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  state.child.stdout.on("data", (chunk) => {
    state.buf += chunk.toString("utf8");
    let index;
    while ((index = state.buf.indexOf("\n")) >= 0) {
      const line = state.buf.slice(0, index);
      state.buf = state.buf.slice(index + 1);
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (record.type === "extension_ui_request" && record.method === "notify") state.notes.push(record.message ?? "");
      if (record.type === "response") state.responses.set(record.command, record);
    }
  });
  return state;
};
const request = (state, payload) => state.child.stdin.write(`${JSON.stringify(payload)}\n`);
const getState = async (state) => {
  request(state, { id: `s-${Date.now()}`, type: "get_state" });
  for (let i = 0; i < 50; i += 1) {
    if (state.responses.has("get_state")) break;
    await wait(200);
  }
  return state.responses.get("get_state")?.data ?? null;
};
const stop = (state) => {
  try {
    state.child.kill("SIGTERM");
  } catch {
    /* ignore */
  }
};

const a = start({ PI_SESSION_LOCK_YIELD_POLL_MS: "300", PI_SESSION_LOCK_CONFLICT: "fork", PI_SESSION_LOCK_GRACE_MS: "500" });
await wait(6000);
const aFile = (await getState(a))?.sessionFile ?? null;

const b = start({ PI_SESSION_LOCK_YIELD_POLL_MS: "300", PI_SESSION_LOCK_CONFLICT: "fork", PI_SESSION_LOCK_GRACE_MS: "8000" });
await wait(9000);
const bFile = (await getState(b))?.sessionFile ?? null;
const bNotes = b.notes.join("\n");
const aNotes = a.notes.join("\n");

check("B 接管的是原会话（没有 fork）", Boolean(aFile) && aFile === bFile, `A=${aFile} B=${bFile}`);
check("B 提示「对方已让出」", /让出/.test(bNotes), bNotes.split("\n").filter(Boolean).slice(-1)[0] ?? "no notify");
check("A 提示「已让给」B", /已让给/.test(aNotes), aNotes.split("\n").filter(Boolean).slice(-1)[0] ?? "no notify");
check("B 现在是原会话的持有者", Boolean(bFile) && peek(bFile).state === "live" && peek(bFile).owner?.pid === b.child.pid);
check("A 已经不再持有锁", Boolean(aFile) && (peek(aFile).owner?.pid !== a.child.pid), `owner=${peek(aFile).owner?.pid} A=${a.child.pid}`);

// 同一目录里不应该多出 fork 出来的会话文件
const created = fs.readdirSync(sessionDir).filter((name) => name.endsWith(".jsonl"));
check("没有被 fork 出额外会话文件", created.length === 1, created.join(","));

stop(a);
stop(b);
await wait(1500);
try {
  fs.rmSync(sessionDir, { recursive: true, force: true });
} catch {
  /* ignore */
}
try {
  fs.rmSync(cwd, { recursive: true, force: true });
} catch {
  /* ignore */
}

console.log(failures === 0 ? "TAKEOVER: OK" : `TAKEOVER: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
