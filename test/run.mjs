// 依次跑各测试文件；退出码 77 = 诚实 SKIP（缺本机 pi / sessions 的 e2e），不算失败。
import { spawnSync } from "node:child_process";

const files = ["core", "reclaim-race", "publish-race", "paseo", "yield", "takeover", "ask", "fork", "two-process"];
let failed = 0;
let skipped = 0;
for (const name of files) {
	const r = spawnSync(process.execPath, [`test/${name}.test.mjs`], { stdio: "inherit" });
	if (r.status === 77) {
		skipped++;
		continue;
	}
	if (r.status !== 0) {
		console.error(`FAIL ${name}.test.mjs (exit ${r.status})`);
		failed++;
	}
}
console.log(`\npi-session-lock test: ${files.length - failed - skipped} ok, ${skipped} skipped(77), ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
