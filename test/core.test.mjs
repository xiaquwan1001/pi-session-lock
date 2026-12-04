#!/usr/bin/env node
// core.mjs 自测：认领 / 自认 / 冲突 / 死锁回收 / 释放 / 只读探测
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { claim, classify, lockDirFor, peek, readOwner, release } from "../core.mjs";

let failures = 0;
const test = (name, fn) => {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (err) {
    failures++;
    console.log(`FAIL ${name} — ${err.message}`);
  }
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-lock-test-"));
const agentDir = path.join(root, "agent");
const sessionFile = path.join(root, "proj", "s.jsonl");
fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
fs.writeFileSync(sessionFile, '{"type":"session"}\n');
const opts = { agentDir };

const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
const foreignOwner = (pid, extra = {}) => ({
  v: 1,
  pid,
  host: os.hostname(),
  bootId,
  startTicks: (() => {
    try {
      return fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")[19];
    } catch {
      return "";
    }
  })(),
  sessionFile,
  instanceId: "foreign",
  ...extra,
});

test("claim creates lock owned by us", () => {
  const res = claim(sessionFile, opts);
  assert.equal(res.ok, true);
  assert.equal(res.state, "owned");
  const owner = readOwner(res.dir);
  assert.equal(owner.pid, process.pid);
  assert.equal(owner.instanceId, claim(sessionFile, opts).owner.instanceId);
});

test("second claim in same process is 'self'", () => {
  const res = claim(sessionFile, opts);
  assert.equal(res.ok, true);
  assert.match(res.reason, /ours/);
});

test("peek sees own lock", () => {
  assert.equal(peek(sessionFile, opts).state, "self");
});

test("release removes lock", () => {
  const res = claim(sessionFile, opts);
  release(res.dir);
  assert.equal(fs.existsSync(res.dir), false);
  assert.equal(peek(sessionFile, opts).state, "none");
});

test("live foreign owner blocks", () => {
  const dir = lockDirFor(sessionFile, opts);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${dir}/owner.json`, JSON.stringify(foreignOwner(1)));
  const res = claim(sessionFile, opts);
  assert.equal(res.ok, false);
  assert.equal(res.state, "conflict");
  assert.match(res.warning, /活进程/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("dead owner is reclaimed", () => {
  const dir = lockDirFor(sessionFile, opts);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${dir}/owner.json`, JSON.stringify(foreignOwner(999999)));
  assert.equal(classify(readOwner(dir)).kind, "dead");
  const res = claim(sessionFile, opts);
  assert.equal(res.ok, true);
  assert.equal(res.state, "owned");
  release(res.dir);
});

test("reused pid (starttime mismatch) is reclaimed", () => {
  const dir = lockDirFor(sessionFile, opts);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${dir}/owner.json`, JSON.stringify(foreignOwner(1, { startTicks: "0" })));
  assert.equal(classify(readOwner(dir)).kind, "dead");
  const res = claim(sessionFile, opts);
  assert.equal(res.ok, true);
  release(res.dir);
});

test("other host is unknown → fail-open (claim succeeds? no: unknown is reported)", () => {
  const dir = lockDirFor(sessionFile, opts);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${dir}/owner.json`, JSON.stringify(foreignOwner(1, { host: "otherhost" })));
  assert.equal(peek(sessionFile, opts).state, "unknown");
  const res = claim(sessionFile, opts);
  assert.equal(res.state, "unknown");
  assert.equal(res.ok, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("writerPid is recorded as the writing process", () => {
  const res = claim(sessionFile, { ...opts, writerPid: 1, source: "pi-hub" });
  const owner = readOwner(res.dir);
  assert.equal(owner.pid, 1);
  assert.equal(owner.ownerPid, process.pid);
  assert.equal(owner.source, "pi-hub");
  release(res.dir);
});

test("disabled escape hatch", () => {
  process.env.PI_SESSION_LOCK = "off";
  const res = claim(sessionFile, opts);
  assert.equal(res.state, "off");
  assert.equal(fs.existsSync(lockDirFor(sessionFile, opts)), false);
  delete process.env.PI_SESSION_LOCK;
});

fs.rmSync(root, { recursive: true, force: true });
console.log(failures === 0 ? "CORE: OK" : `CORE: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);