#!/usr/bin/env node
// 削弱语义端到端：会话被 A 占着时，B 进入不再「一直拦输入」：
//   请求让锁（yield-request）→ 等 PI_SESSION_LOCK_GRACE_MS → A 仍在活动（空闲也活着）→ 自动 fork。
// 断言：B 拿到的是**另一个**会话文件、原会话仍归 A、fork 文件带 parentSession 且历史完整。
//
// 为了不花模型调用，会话文件是手写的两条消息（user + assistant）；fork 只读文件、不需要模型。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { lockDirFor, peek, readOwner } from "../core.mjs";

const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-lock-fork-"));
const sessionId = randomUUID();
const encoded = `--${cwd.replace(/^\//, "").replaceAll("/", "-")}--`;
const sessionDir = path.join(agentDir, "sessions", encoded);
fs.mkdirSync(sessionDir, { recursive: true });

const sessionFile = path.join(sessionDir, `2026-12-05T00-00-00-000Z_${sessionId}.jsonl`);
const header = { type: "session", version: 3, id: sessionId, timestamp: "2026-12-05T00:00:00.000Z", cwd };
const entries = [
  { type: "message", id: "aaaa0001", parentId: null, timestamp: "2026-12-05T00:00:01.000Z", message: { role: "user", content: "原始会话的第一句（要保留）", timestamp: 1764892801000 } },
  { type: "message", id: "aaaa0002", parentId: "aaaa0001", timestamp: "2026-12-05T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "原始会话的回复（要保留）" }], api: "test", provider: "test", model: "test", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 1764892802000 } },
];
fs.writeFileSync(sessionFile, `${[header, ...entries].map((item) => JSON.stringify(item)).join("\n")}\n`);

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const start = () => {
  const state = { child: null, buf: "", notes: [], responses: new Map() };
  state.child = spawn("pi", ["--mode", "rpc", "--session-id", sessionId], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, PI_SESSION_LOCK_CONFLICT: "fork", PI_SESSION_LOCK_GRACE_MS: "700" },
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

const a = start();
await wait(6000);
const aState = await getState(a);
const aFile = aState?.sessionFile ?? null;
const ownsBy = (file, pid) => {
  const glance = file ? peek(file) : null;
  return glance?.state === "live" && glance.owner?.pid === pid;
};
check("A 启动后持有原会话的锁", ownsBy(aFile, a.child.pid), `file=${aFile}`);

const b = start();
await wait(9000);
const bState = await getState(b);
const bFile = bState?.sessionFile ?? null;
const bNotes = b.notes.join("\n");

check("B 收到了 fork 告知", /fork/i.test(bNotes), bNotes.split("\n").filter(Boolean).slice(-2).join(" | ") || "no notify");
check("B 在另一个会话文件里继续", Boolean(aFile) && Boolean(bFile) && bFile !== aFile, `A=${aFile} B=${bFile}`);
check("A 的原会话仍归 A", ownsBy(aFile, a.child.pid), `file=${aFile}`);
check("B 持有了 fork 出来的新会话", ownsBy(bFile, b.child.pid), `file=${bFile}`);

const forkLines = bFile && fs.existsSync(bFile) ? fs.readFileSync(bFile, "utf8").trim().split("\n") : [];
const forkHeader = forkLines.length ? JSON.parse(forkLines[0]) : null;
check("fork 文件 header 记着 parentSession 指向原会话", Boolean(aFile) && Boolean(forkHeader?.parentSession) && fs.realpathSync(forkHeader.parentSession) === fs.realpathSync(aFile), `parent=${forkHeader?.parentSession}`);
check(
  "fork 保留了完整历史",
  forkLines.some((line) => line.includes("原始会话的第一句")) && forkLines.some((line) => line.includes("原始会话的回复")),
  `lines=${forkLines.length}`,
);

// 观测：A 的锁仍在它自己手里（没被 B 抢走）
if (aFile) {
  const owner = readOwner(lockDirFor(aFile));
  check("原锁 owner 仍是 A 的进程", owner?.pid === a.child.pid, `owner=${owner?.pid} A=${a.child.pid}`);
}

stop(a);
stop(b);
await wait(1500);

for (const file of [sessionFile, bFile]) {
  try {
    if (file) fs.rmSync(file, { force: true });
  } catch {
    /* ignore */
  }
}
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
for (const file of [sessionFile, bFile]) {
  try {
    if (file) fs.rmSync(lockDirFor(file), { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

console.log(failures === 0 ? "FORK: OK" : `FORK: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
