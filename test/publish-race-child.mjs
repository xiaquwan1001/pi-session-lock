#!/usr/bin/env node
// publish-race.test.mjs 的子进程：在 barrier 上与另一个子进程对齐后只做**一次** claim，
// 但在「mkdir(.tmp.*) → 写 owner.json → rename 发布」中间人为插一段延迟。
//
// 延迟打在 writeFileSync（写 owner.json 那一步）上，两个进程用不同延迟对齐出最坏交错：
// 先起的一方已经存在、后起的一方正要发布 —— 这正是旧版两步发布（mkdir 目录 + 写 owner.json）
// 里「目录在、owner 缺失」会被观察到的窗口。独立成文件是为了让两边各自走一遍 core.mjs 的
// 模块初始化（identity() 的 instanceId / pid / startTicks 每进程一份）。
//
// 认领后故意多活 HOLD_MS：另一侧的 classify() 必须看到持锁的 pid 还活着，否则赢家先退出
// 会被当成死锁回收，测的就不是「发布原子性」而是回收了。
import fs from "node:fs";
import path from "node:path";
import { claim } from "../core.mjs";

const HOLD_MS = 800;
const [sessionFile, agentDir, barrierDir, delayArg] = process.argv.slice(2);
const delayMs = Number(delayArg ?? 0);
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const realWrite = fs.writeFileSync;
fs.writeFileSync = function writeFileSyncWithPublishDelay(file, data, options) {
  if (delayMs > 0 && String(file).endsWith("owner.json")) sleep(delayMs);
  return realWrite.call(fs, file, data, options);
};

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

const res = claim(sessionFile, { agentDir, source: "publish-race-child" });
console.log(JSON.stringify({ pid: process.pid, ok: res.ok, state: res.state, reason: res.reason, ownerPid: res.owner?.pid ?? null }));
sleep(HOLD_MS);
process.exit(0);
