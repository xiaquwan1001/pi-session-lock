#!/usr/bin/env node
// reclaim-race.test.mjs 的子进程：在 barrier 上与另一个子进程对齐后，只做**一次** claim，
// 把结果按一行 JSON 打到 stdout。
//
// 独立成文件（而不是 `node -e`）是为了让子进程真的各自走一遍 core.mjs 的模块初始化：
// identity()（instanceId / pid / startTicks）每个进程一份，才可能出现「两个写者」。
//
// 认领后故意多活 HOLD_MS：另一侧的 classify() 必须看到「持锁的 pid 还活着」，
// 否则赢家先退出会被当成死锁回收，测的就不是互斥而是回收了。
import fs from "node:fs";
import path from "node:path";
import { claim } from "../core.mjs";

const HOLD_MS = 400;
const [sessionFile, agentDir, barrierDir] = process.argv.slice(2);
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

fs.writeFileSync(path.join(barrierDir, `ready.${process.pid}`), "");
const go = path.join(barrierDir, "go");
const until = Date.now() + 10_000;
while (!fs.existsSync(go)) {
  if (Date.now() > until) {
    console.error("barrier timeout");
    process.exit(3);
  }
  sleep(1);
}

const res = claim(sessionFile, { agentDir, source: "race-child" });
console.log(
  JSON.stringify({ pid: process.pid, ok: res.ok, state: res.state, reason: res.reason, ownerPid: res.owner?.pid ?? null }),
);
sleep(HOLD_MS);
process.exit(0);
