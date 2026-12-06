#!/usr/bin/env node
// core.mjs 自测：认领 / 自认 / 冲突 / 死锁回收 / 释放 / 只读探测
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CORE_API_VERSION, canonicalSessionPath, claim, classify, clearYieldRequest, describeActivity, describeOwner, detectPaseo, lockDirFor, mailboxRoot, maybePruneLocks, peek, pruneLocks, readOwner, readPresence, readYieldRequest, release, releaseClaimed, requestYield, waitForRelease } from "../core.mjs";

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

// ---- paseo 兼容 -----------------------------------------------------------

test("detectPaseo: daemon 直接 spawn 的 pi 子进程才认", () => {
  const env = { PASEO_AGENT_ID: "8d6ff4ec-7757-49f8-9114-abba52de97d8" };
  const hit = detectPaseo(env, "Paseo Daemon");
  assert.equal(hit.agentId, "8d6ff4ec-7757-49f8-9114-abba52de97d8");
  assert.equal(hit.label, "paseo:8d6ff4ec");
  // paseo agent 内部用 bash 起的 pi 会继承同一个 env，父进程不是 daemon → 不算托管
  assert.equal(detectPaseo(env, "pi"), null);
  assert.equal(detectPaseo({}, "Paseo Daemon"), null);
});

test("describeOwner marks idle-yield holders", () => {
  assert.match(describeOwner({ pid: 42, source: "paseo:8d6ff4ec", idleYield: true }), /paseo:8d6ff4ec.*空闲时会让锁/);
  assert.match(describeOwner({ pid: 42, source: "pi-session-lock" }), /另一个 pi 进程/);
});

test("idleYield is recorded and shows up in the conflict warning", () => {
  const dir = lockDirFor(sessionFile, opts);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${dir}/owner.json`, JSON.stringify(foreignOwner(1, { source: "paseo:8d6ff4ec", idleYield: true })));
  const res = claim(sessionFile, opts);
  assert.equal(res.state, "conflict");
  assert.match(res.warning, /空闲时会自动让锁/);
  fs.rmSync(dir, { recursive: true, force: true });

  const mine = claim(sessionFile, { ...opts, source: "paseo:8d6ff4ec", idleYield: true });
  assert.equal(readOwner(mine.dir).idleYield, true);
  release(mine.dir);
  const plain = claim(sessionFile, opts);
  assert.equal(readOwner(plain.dir).idleYield, undefined);
  release(plain.dir);
});

test("yield request: write / read / clear", () => {
  const res = claim(sessionFile, opts);
  assert.equal(readYieldRequest(res.dir), null);
  assert.equal(requestYield(res.dir, { source: "paseo:8d6ff4ec" }), true);
  const req = readYieldRequest(res.dir);
  assert.equal(req.source, "paseo:8d6ff4ec");
  assert.equal(req.pid, process.pid);
  clearYieldRequest(res.dir);
  assert.equal(readYieldRequest(res.dir), null);
  release(res.dir);
});

test("stale yield request (expired TTL) is ignored and cleaned", () => {
  const res = claim(sessionFile, opts);
  fs.writeFileSync(`${res.dir}/yield-request.json`, JSON.stringify({ at: new Date(Date.now() - 10 * 60_000).toISOString(), pid: process.pid, source: "x" }));
  assert.equal(readYieldRequest(res.dir), null);
  assert.equal(fs.existsSync(`${res.dir}/yield-request.json`), false);
  release(res.dir);
});

test("yield request from a dead requester is ignored", () => {
  const res = claim(sessionFile, opts);
  fs.writeFileSync(
    `${res.dir}/yield-request.json`,
    JSON.stringify({ at: new Date().toISOString(), pid: 999999, host: os.hostname(), bootId, source: "x" }),
  );
  assert.equal(readYieldRequest(res.dir), null);
  release(res.dir);
});

// ---- 削弱语义辅助（震荡/等待/活动判定） -------------------------------------

const agentDir2 = path.join(root, "agent2");
const mailboxDir2 = path.join(root, "mailbox2");
const presenceDir = path.join(mailboxDir2, "presence");
fs.mkdirSync(presenceDir, { recursive: true });

test("describeActivity: 名册忙 / 闲 / 心跳过期 / 缺失", () => {
  const file = path.join(presenceDir, `${process.pid}.json`);
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, heartbeatAt: new Date().toISOString(), busy: true }));
  assert.equal(describeActivity({ pid: process.pid }, Date.now(), { mailboxDir: mailboxDir2 }).busy, true);
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, heartbeatAt: new Date().toISOString(), busy: false }));
  const idle = describeActivity({ pid: process.pid }, Date.now(), { mailboxDir: mailboxDir2 });
  assert.equal(idle.busy, false);
  assert.match(idle.label, /空闲/);
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, heartbeatAt: new Date(Date.now() - 10 * 60_000).toISOString(), busy: true }));
  const stale = describeActivity({ pid: process.pid }, Date.now(), { mailboxDir: mailboxDir2 });
  assert.equal(stale.fresh, false);
  assert.match(stale.label, /过期/);
  assert.equal(readPresence(999999, { mailboxDir: mailboxDir2 }), null);
  const absent = describeActivity({ pid: 999999 }, Date.now(), { mailboxDir: mailboxDir2 });
  assert.equal(absent.mailbox, false);
  assert.match(absent.label, /未注册/);
});

// waitForRelease 是异步的：单独跑
const asyncTest = async (name, fn) => {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (err) {
    failures++;
    console.log(`FAIL ${name} — ${err.message}`);
  }
};

await asyncTest("waitForRelease: 活着的持有者不让锁 → 超时返回 conflict，并留下让锁请求", async () => {
  const dir = lockDirFor(sessionFile, opts);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${dir}/owner.json`, JSON.stringify(foreignOwner(1)));
  const t0 = Date.now();
  const res = await waitForRelease(sessionFile, { ...opts, source: "test", timeoutMs: 300, pollMs: 100 });
  assert.equal(res.state, "conflict");
  assert.ok(Date.now() - t0 >= 250, "应该等满超时");
  assert.ok(fs.existsSync(`${dir}/yield-request.json`), "应该写了让锁请求");
  fs.rmSync(dir, { recursive: true, force: true });
});

await asyncTest("waitForRelease: 持有者已死 → 立刻回收并认领", async () => {
  const dir = lockDirFor(sessionFile, opts);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${dir}/owner.json`, JSON.stringify(foreignOwner(999999)));
  const res = await waitForRelease(sessionFile, { ...opts, source: "test", timeoutMs: 300, pollMs: 100 });
  assert.equal(res.state, "owned");
  release(res.dir);
});

await asyncTest("waitForRelease: 禁用时直接 off", async () => {
  process.env.PI_SESSION_LOCK = "off";
  const res = await waitForRelease(sessionFile, { ...opts, timeoutMs: 100, pollMs: 50 });
  assert.equal(res.state, "off");
  delete process.env.PI_SESSION_LOCK;
});


// ---- 契约 D1：信箱根只有一个解析口径（与 pi-mailbox:mailboxRoot 同式） --------------
// 2026-12-05 审计 §1.1：读方固定 home，写方各自认自己的覆盖名 ⇒ 设了覆盖名就「发了没反应」。
// 锁的冲突提示与只读跟随都靠这份名册判忙闲，所以这里必须与读方同一口径。

const withEnv = (patch, fn) => {
  const saved = new Map(Object.keys(patch).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
};

test("mailboxRoot：PI_MAILBOX_DIR > 旧别名 > <home>/.pi/agent/mailbox", () => {
  const home = path.join(os.homedir(), ".pi", "agent", "mailbox");
  assert.equal(mailboxRoot({}), home, "默认仍是 home（不跟 PI_CODING_AGENT_DIR，不迁移数据）");
  assert.equal(mailboxRoot({ PI_CODING_AGENT_DIR: "/tmp/agent-dir" }), home, "PI_CODING_AGENT_DIR 不参与");
  assert.equal(mailboxRoot({ PI_AUTO_MAILBOX_DIR: "/tmp/a" }), "/tmp/a", "旧名 pi-auto 可读");
  assert.equal(mailboxRoot({ PI_WECHAT_MAILBOX: "/tmp/w" }), "/tmp/w", "旧名 wechat 可读");
  assert.equal(
    mailboxRoot({ PI_MAILBOX_DIR: "/tmp/1", PI_AUTO_MAILBOX_DIR: "/tmp/2", PI_WECHAT_MAILBOX: "/tmp/3" }),
    "/tmp/1",
    "正式名优先",
  );
  assert.equal(mailboxRoot({ PI_MAILBOX_DIR: "   ", PI_AUTO_MAILBOX_DIR: "/tmp/a" }), "/tmp/a", "空串等于没设");
  // `~` 前缀必须展开（与 Python `os.path.expanduser` 同式），否则同一个变量两侧落点不同
  assert.equal(mailboxRoot({ PI_MAILBOX_DIR: "~/mbox" }), path.join(os.homedir(), "mbox"));
  assert.equal(mailboxRoot({ PI_MAILBOX_DIR: "~someone/mbox" }), "~someone/mbox", "~user 形式不支持，原样返回");
});

test("CORE_API_VERSION：外部消费方（pi-hub）判兼容用的冻结版本", () => {
  assert.equal(CORE_API_VERSION, 1);
});

test("readPresence 认旧别名；PI_MAILBOX_DIR 设了就只认它", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-lock-mailbox-"));
  fs.mkdirSync(path.join(dir, "presence"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "presence", `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, cwd: "/x", heartbeatAt: new Date().toISOString(), contractVersion: 1 }),
  );
  try {
    withEnv({ PI_MAILBOX_DIR: undefined, PI_WECHAT_MAILBOX: undefined, PI_AUTO_MAILBOX_DIR: dir }, () => {
      assert.equal(readPresence(process.pid)?.pid, process.pid, "只设 PI_AUTO_MAILBOX_DIR 也能读到名册");
    });
    // 正式名设成空目录 ⇒ 读不到（证明优先级，别名不再被读）
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-lock-mailbox-empty-"));
    withEnv({ PI_MAILBOX_DIR: empty, PI_AUTO_MAILBOX_DIR: dir }, () => {
      assert.equal(readPresence(process.pid), null);
    });
    fs.rmSync(empty, { recursive: true, force: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("owner.sessionFile 存绝对路径（相对路径按 claim 时的 cwd 规范化）", () => {
  const rel = path.join("proj", "rel.jsonl");
  fs.mkdirSync(path.join(root, "proj"), { recursive: true });
  fs.writeFileSync(path.join(root, rel), '{"type":"session"}\n');
  const cwd = process.cwd();
  process.chdir(root);
  try {
    const res = claim(rel, opts);
    assert.equal(res.ok, true);
    const owner = readOwner(res.dir);
    assert.equal(owner.sessionFile, canonicalSessionPath(path.join(root, rel)));
    assert.ok(path.isAbsolute(owner.sessionFile));
    release(res.dir);
  } finally {
    process.chdir(cwd);
  }
});

test("releaseClaimed：只释放本 module instance claim 的，keepDir 保留当前", () => {
  const a = path.join(root, "proj", "rc-a.jsonl");
  const b = path.join(root, "proj", "rc-b.jsonl");
  fs.writeFileSync(a, "");
  fs.writeFileSync(b, "");
  const ra = claim(a, opts);
  const rb = claim(b, opts);
  assert.equal(ra.ok && rb.ok, true);
  const first = releaseClaimed({ keepDir: ra.dir });
  assert.ok(first.released.includes(rb.dir));
  assert.equal(fs.existsSync(rb.dir), false);
  assert.equal(fs.existsSync(ra.dir), true, "keepDir 保留");
  releaseClaimed();
  assert.equal(fs.existsSync(ra.dir), false);
});

// ---- p2-3 / p2-4：认领发布的微秒级双写窗口（2026-12-06 复核） -------------------
// 旧写法 `mkdir(dir)` + `writeFileSync(dir/owner.json)` 是两步：并发 claimer 会看到
// 「目录在、owner 缺失」→ unknown → 扩展 fail-open ⇒ 两个写者。现在发布是
// `mkdir(<dir>.tmp.*) + 写 owner.json + rename`，下面把两侧都钉住。

const lockRoot = path.dirname(lockDirFor(sessionFile, opts));
const lockLeftovers = (marker) => {
  try {
    return fs.readdirSync(lockRoot).filter((name) => name.includes(marker));
  } catch {
    return [];
  }
};

test("owner.json 缺失但新鲜（<60s）⇒ 不判 owned（可能是别人进行中的 claim）", () => {
  const dir = lockDirFor(sessionFile, opts);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); // 只有目录，没有 owner.json
  const res = claim(sessionFile, opts);
  assert.equal(res.ok, false);
  assert.equal(res.state, "unknown");
  assert.equal(fs.existsSync(path.join(dir, "owner.json")), false, "不许往别人的目录里写 owner.json");
  assert.deepEqual(lockLeftovers(".tmp."), [], "拿不到锁时要自清理 .tmp.* 目录");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("owner.json 缺失且过期（>60s）⇒ 按 dead 回收并 owned", () => {
  const dir = lockDirFor(sessionFile, opts);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stale = new Date(Date.now() - 5 * 60_000);
  fs.utimesSync(dir, stale, stale); // 旧版两步发布留下的残骸
  const res = claim(sessionFile, opts);
  assert.equal(res.ok, true);
  assert.equal(res.state, "owned");
  assert.equal(readOwner(dir).pid, process.pid);
  assert.ok(!fs.readdirSync(lockRoot).some((name) => name.includes(".reclaim.")), "回收完不留 .reclaim 残留");
  release(res.dir);
});

test(".tmp.* 发布目录不被 peek/prune 当成锁", () => {
  const dir = lockDirFor(sessionFile, opts);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(lockRoot, { recursive: true, mode: 0o700 });
  const tmp = `${dir}.tmp.${process.pid}.deadbeef`;
  fs.mkdirSync(tmp, { mode: 0o700 });
  try {
    assert.equal(peek(sessionFile, opts).state, "none", "peek 只看 .lock 本身");
    const pruned = pruneLocks(opts);
    assert.ok(!pruned.removed.some((item) => item.dir === tmp), "prune 只认 .lock 结尾");
    assert.equal(fs.existsSync(tmp), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// p2-4：ABA 还原（readOwner 与 rename 之间被换成活锁）时，目标位若已被别人 mkdir 出来，
// 旧写法 rename 到**空目录**会成功 ⇒ 顶掉对端的空锁目录并把活锁还原进去（对端随后写
// owner.json 就落进这把活锁）。正确行为：放弃还原，返回 stolen（claim 报 unknown，fail-open）。
test("放回路径：目标位已存在 ⇒ stolen，不覆盖对端的空锁目录", () => {
  const dir = lockDirFor(sessionFile, opts);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify(foreignOwner(999999))); // 能证明已死

  const strayOwner = foreignOwner(1); // 抢进窗口的活锁
  const realRename = fs.renameSync;
  const realExists = fs.existsSync;
  let tookOver = false;
  let planted = false;
  fs.renameSync = function renameWithRacingWriter(from, to) {
    if (!tookOver && path.resolve(String(from)) === path.resolve(dir)) {
      tookOver = true;
      // 另一个进程刚好回收完并写好自己的活锁
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { mode: 0o700 });
      fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify(strayOwner));
    }
    return realRename.call(fs, from, to);
  };
  fs.existsSync = function existsWithFreshPeer(from, ...rest) {
    if (tookOver && !planted && path.resolve(String(from)) === path.resolve(dir)) {
      planted = true; // 对端在还原之前又 mkdir 了一个空锁目录
      fs.mkdirSync(dir, { mode: 0o700 });
    }
    return realExists.call(fs, from, ...rest);
  };
  let res;
  try {
    res = claim(sessionFile, { ...opts, source: "stolen-test" });
  } finally {
    fs.renameSync = realRename;
    fs.existsSync = realExists;
  }
  assert.equal(planted && tookOver, true, "用例前提：ABA 与空锁目录都塞进了窗口");
  assert.equal(res.ok, false);
  assert.equal(res.state, "unknown");
  assert.equal(fs.existsSync(dir), true, "对端的空锁目录不许被顶掉");
  assert.equal(readOwner(dir), null, "空锁目录里不许出现被还原的 owner.json");
  const archived = lockLeftovers(".reclaim.").map((name) => path.join(lockRoot, name));
  assert.equal(archived.length, 1, "活锁归档留在原地当惰性垃圾，不删");
  assert.equal(readOwner(archived[0]).instanceId, strayOwner.instanceId, "归档里还是那把活锁，没丢");
  for (const item of archived) fs.rmSync(item, { recursive: true, force: true });
  if (res.ok) release(res.dir);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("pruneLocks：回收已死/残缺过久/会话文件已消失，保留活进程与跨主机", () => {
  const mk = (name, owner, ageMin = 0) => {
    const file = path.join(root, "proj", `${name}.jsonl`);
    fs.writeFileSync(file, "");
    const dir = lockDirFor(file, opts);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (owner) fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify(owner));
    if (ageMin) {
      const t = new Date(Date.now() - ageMin * 60_000);
      fs.utimesSync(dir, t, t);
    }
    return dir;
  };
  const dead = mk("dead", foreignOwner(999999));
  const live = mk("live", foreignOwner(process.pid));
  const foreignHost = mk("foreignhost", foreignOwner(process.pid, { host: "other-host" }));
  const emptyFresh = mk("emptyfresh", null, 0);
  const emptyOld = mk("emptyold", null, 5);
  const goneFile = mk("gone", { ...foreignOwner(process.pid), sessionFile: path.join(root, "proj", "does-not-exist.jsonl") }, 11);

  const result = pruneLocks(opts);
  const removed = new Set(result.removed.map((r) => r.dir));
  assert.ok(removed.has(dead), "pid 消失 → 回收");
  assert.ok(removed.has(emptyOld), "owner.json 残缺且 >60s → 回收");
  assert.ok(removed.has(goneFile), "会话文件消失且 >10min → 回收");
  assert.ok(!removed.has(live), "活进程不碰");
  assert.ok(!removed.has(foreignHost), "跨主机 fail-open");
  assert.ok(!removed.has(emptyFresh), "刚建还没写 owner 的不碰（claim 窗口）");
  assert.equal(fs.existsSync(live), true);
});

test("maybePruneLocks：进程内限频，第二次直接 skipped", () => {
  const first = maybePruneLocks({ agentDir, intervalMs: 60_000 });
  const second = maybePruneLocks({ agentDir, intervalMs: 60_000 });
  assert.equal(first.skipped, undefined);
  assert.equal(second.skipped, true);
});

fs.rmSync(root, { recursive: true, force: true });
console.log(failures === 0 ? "CORE: OK" : `CORE: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);