// e2e 用例的前置检查：这些测试会真 spawn `pi --mode rpc` 并读写 ~/.pi/agent/sessions，
// 裸 CI/新机器上没有 pi 或会话目录时必须**诚实 SKIP（退出码 77）**，而不是报错假红。
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function requirePi(name) {
	const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
	const sessions = path.join(agentDir, "sessions");
	const hasPi = spawnSync("pi", ["--version"], { stdio: "ignore" }).status === 0;
	if (hasPi && fs.existsSync(sessions)) return;
	console.log(`SKIP ${name}: 需要本机 \`pi\` 可执行且 ${sessions} 存在（裸 CI / 新机器没有）`);
	process.exit(77);
}
