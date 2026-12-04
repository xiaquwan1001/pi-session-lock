#!/usr/bin/env node
// 冒充 paseo daemon：把进程标题设成 daemon（/proc/<ppid>/cmdline 决定 session-lock 的
// 托管识别），再像 paseo 那样 spawn 一个带 PASEO_AGENT_ID 的 pi 子进程。
// stdout/stdin 全继承：调用方往自己的 stdin 写 RPC 行，就会直达 pi。
// 用法：node fake-paseo-daemon.mjs <cwd> <sessionId|sessionFilePath>
//   绝对路径 → --session <path>（接到已有会话上）；否则 → --session-id。
import { spawn } from "node:child_process";

process.title = "Paseo Daemon";

const [cwd, target] = process.argv.slice(2);
const sessionFlag = target.startsWith("/") ? "--session" : "--session-id";
const child = spawn("pi", ["--mode", "rpc", sessionFlag, target], {
  cwd,
  env: { ...process.env, PASEO_AGENT_ID: "fake-agent-0123456789", PASEO_AGENT_CWD: cwd },
  stdio: "inherit",
});

const stop = () => {
  try {
    child.kill("SIGTERM");
  } catch {}
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
child.on("exit", (code) => process.exit(code ?? 0));
