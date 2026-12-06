#!/usr/bin/env node
// 询问弹窗（默认 PI_SESSION_LOCK_CONFLICT=ask）：发起方在 fork / 只读跟随之间二选一。
// 用 RPC 的 extension_ui 子协议真实回答 select，验证两条分支都按选择执行：
//   fork   → 新会话文件（parentSession 指向原会话），原会话仍归 A；
//   follow → 仍在原会话上但不持锁、不跑本地（输入该走 mailbox，这里不触发模型调用）。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { peek } from "../core.mjs";
import { requirePi } from "./_e2e.mjs";

requirePi("ask");

const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const makeSession = () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-lock-ask-"));
  const sessionId = randomUUID();
  const encoded = `--${cwd.replace(/^\//, "").replaceAll("/", "-")}--`;
  const sessionDir = path.join(agentDir, "sessions", encoded);
  fs.mkdirSync(sessionDir, { recursive: true });
  const sessionFile = path.join(sessionDir, `2026-12-05T00-00-00-000Z_${sessionId}.jsonl`);
  const header = { type: "session", version: 3, id: sessionId, timestamp: "2026-12-05T00:00:00.000Z", cwd };
  const entries = [
    { type: "message", id: "cccc0001", parentId: null, timestamp: "2026-12-05T00:00:01.000Z", message: { role: "user", content: "弹窗测试的原始消息", timestamp: 1764892801000 } },
    { type: "message", id: "cccc0002", parentId: "cccc0001", timestamp: "2026-12-05T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "原始回复" }], api: "t", provider: "t", model: "t", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 1764892802000 } },
  ];
  fs.writeFileSync(sessionFile, `${[header, ...entries].map((item) => JSON.stringify(item)).join("\n")}\n`);
  return { cwd, sessionId, sessionDir, sessionFile };
};

const start = (session, env, onSelect) => {
  const state = { child: null, buf: "", notes: [], selects: [], responses: new Map() };
  state.child = spawn("pi", ["--mode", "rpc", "--session-id", session.sessionId], {
    cwd: session.cwd,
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
      if (record.type === "extension_ui_request" && record.method === "select") {
        state.selects.push(record);
        const answer = onSelect?.(record);
        if (answer !== undefined && answer !== null) {
          state.child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: record.id, value: answer })}\n`);
        }
      }
      if (record.type === "response") state.responses.set(record.command, record);
    }
  });
  return state;
};
const getState = async (state) => {
  state.child.stdin.write(`${JSON.stringify({ id: `s-${Date.now()}`, type: "get_state" })}\n`);
  for (let i = 0; i < 60; i += 1) {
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

const cleanup = (session, extra = []) => {
  for (const file of [session.sessionFile, ...extra]) {
    try {
      if (file) fs.rmSync(file, { force: true });
    } catch {
      /* ignore */
    }
  }
  try {
    fs.rmSync(session.sessionDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(session.cwd, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
};

// ---- 场景 1：选 fork -------------------------------------------------------
{
  const session = makeSession();
  const a = start(session, { PI_SESSION_LOCK_CONFLICT: "fork", PI_SESSION_LOCK_GRACE_MS: "600" });
  await wait(6000);
  const aFile = (await getState(a))?.sessionFile ?? null;

  const b = start(
    session,
    { PI_SESSION_LOCK_CONFLICT: "ask", PI_SESSION_LOCK_ASK_TIMEOUT_MS: "20000" },
    (request) => request.options?.find((option) => option.startsWith("Fork")),
  );
  await wait(9000);
  const bState = await getState(b);
  const bFile = bState?.sessionFile ?? null;

  check("fork：弹窗出现过且有两个主选项", b.selects.length === 1 && b.selects[0].options.length >= 2, JSON.stringify(b.selects[0]?.options ?? []));
  check("fork：选完落到新会话文件", Boolean(aFile) && Boolean(bFile) && aFile !== bFile, `A=${aFile} B=${bFile}`);
  check("fork：原会话仍归 A", Boolean(aFile) && peek(aFile).state === "live" && peek(aFile).owner?.pid === a.child.pid);
  check("fork：有新会话的 header 指回原会话", Boolean(bFile) && fs.readFileSync(bFile, "utf8").includes('"parentSession"'));

  stop(a);
  stop(b);
  await wait(1200);
  cleanup(session, [bFile]);
}

// ---- 场景 2：选只读跟随 ----------------------------------------------------
{
  const session = makeSession();
  const a = start(session, { PI_SESSION_LOCK_CONFLICT: "fork", PI_SESSION_LOCK_GRACE_MS: "600" });
  await wait(6000);
  const aFile = (await getState(a))?.sessionFile ?? null;
  const before = fs.readdirSync(session.sessionDir).filter((name) => name.endsWith(".jsonl"));

  const b = start(
    session,
    { PI_SESSION_LOCK_CONFLICT: "ask", PI_SESSION_LOCK_ASK_TIMEOUT_MS: "20000" },
    (request) => request.options?.find((option) => option.startsWith("只读跟随")),
  );
  await wait(9000);
  const bState = await getState(b);
  const bFile = bState?.sessionFile ?? null;
  const after = fs.readdirSync(session.sessionDir).filter((name) => name.endsWith(".jsonl"));
  const notes = b.notes.join("\n");

  check("follow：弹窗出现过", b.selects.length === 1);
  check("follow：仍留在原会话（没有 fork）", Boolean(bFile) && bFile === aFile && after.length === before.length, `B=${bFile} files=${after.length}`);
  check("follow：B 没有持有锁", Boolean(bFile) && !(peek(bFile).state === "live" && peek(bFile).owner?.pid === b.child.pid));
  check("follow：提示了只读跟随/转输", /只读跟随/.test(notes), notes.split("\n").filter(Boolean).slice(-1)[0] ?? "no notify");
  check("follow：原锁仍在 A 手里", Boolean(aFile) && peek(aFile).owner?.pid === a.child.pid);

  stop(a);
  stop(b);
  await wait(1200);
  cleanup(session);
}

console.log(failures === 0 ? "ASK: OK" : `ASK: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
