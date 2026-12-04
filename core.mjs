/**
 * session lock core —— 同一个 session .jsonl 只允许一个写者（advisory，本地 Linux）。
 *
 * 这是**唯一实现**：pi 侧的扩展（extensions/session-lock.ts）与进程外的调用方
 * （如 ~/src/pi-hub 的 HTTP hub）都 import 这个文件，判定口径只有一份。
 *
 * 锁位置：<agentDir>/session-locks/<sha256(realpath(session))>.lock/{owner.json}
 *
 * 设计取舍（宁可少管，不可锁死自己）：
 *   1. 只在 session_start 之后「认领」锁，绝不阻止启动 —— 启动前 pi 仍会写
 *      model/thinking 元数据（核心层才能根治）。
 *   2. 只拦「人的动作」：input 与 user_bash。不拦工具、不拦退出。
 *   3. 只有**能证明**另一个活进程持锁时才判冲突；owner 残缺 / 跨主机 / 读不到
 *      /proc 一律 fail-open —— 避免把用户锁在自己的会话外面。
 *   4. 证明 owner 已死（ESRCH，或 boot_id / starttime 对不上 = PID 被复用）自动回收。
 *   5. 逃生阀：PI_SESSION_LOCK=off（PI_HUB_NO_SESSION_LOCK=1 对 hub 同效）。
 *
 * `owner.pid` 记录的是**实际写盘进程**。对 pi 进程即自身；对代管子进程的 hub 则
 * 是那个 pi 子进程 —— 否则 hub 被 SIGKILL 后锁会被判死回收，而孤儿 pi 还在写。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const HOST = os.hostname();

export function resolveAgentDir(explicit) {
  return explicit || process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

export function enabled() {
  if ((process.env.PI_SESSION_LOCK ?? "").toLowerCase() === "off") return false;
  if (process.env.PI_HUB_NO_SESSION_LOCK === "1") return false;
  return true;
}

function readBootId() {
  try {
    return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return "";
  }
}

function readStartTicks(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    // 字段从 "pid (comm) " 之后从 #3(state) 开始；starttime 是 #22 → 下标 19。
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return rest[19] ?? "";
  } catch {
    return "";
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

const IDENTITY = Symbol.for("pi.session-lock.identity");

/** 本进程的稳定身份；扩展 reload 时经 globalThis 复用，避免自己把自己判成冲突。 */
export function identity() {
  const g = globalThis;
  if (!g[IDENTITY]) {
    g[IDENTITY] = {
      v: 1,
      pid: process.pid,
      host: HOST,
      bootId: readBootId(),
      startTicks: readStartTicks(process.pid),
      instanceId: crypto.randomUUID(),
    };
  }
  return g[IDENTITY];
}

export function lockDirFor(sessionFile, opts = {}) {
  const canonical = (() => {
    try {
      return fs.realpathSync(sessionFile);
    } catch {
      return path.resolve(sessionFile);
    }
  })();
  const hash = crypto.createHash("sha256").update(canonical).digest("hex");
  return path.join(resolveAgentDir(opts.agentDir), "session-locks", `${hash}.lock`);
}

export function readOwner(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "owner.json"), "utf8"));
  } catch {
    return null;
  }
}

/** live = 证明有另一个活进程；dead = 证明所有者已消失；unknown = 说不清（→ fail-open）。 */
export function classify(owner) {
  const me = identity();
  if (owner.instanceId === me.instanceId) return { kind: "self", reason: "owned by this process" };
  if (owner.host !== HOST) return { kind: "unknown", reason: `owner on another host (${owner.host})` };
  if (owner.bootId !== me.bootId) return { kind: "dead", reason: "host rebooted since lock was taken" };
  if (!isAlive(owner.pid)) return { kind: "dead", reason: `pid ${owner.pid} is gone` };
  if (owner.startTicks && owner.startTicks !== readStartTicks(owner.pid))
    return { kind: "dead", reason: `pid ${owner.pid} was reused (starttime mismatch)` };
  return { kind: "live", reason: `pid ${owner.pid} is alive` };
}

/**
 * 认领锁（mkdir 的 O_EXCL 语义给出原子 claim）。死锁自动回收后重试。
 *
 * @param {string} sessionFile
 * @param {{agentDir?:string, writerPid?:number, source?:string}} [opts]
 *   writerPid = 实际写盘进程（hub 传 pi 子进程 pid；pi 扩展不传，默认自身）
 * @returns {{ok:boolean, state:"owned"|"conflict"|"unknown"|"off", dir:string|null, reason:string, owner?:any}}
 */
export function claim(sessionFile, opts = {}) {
  if (!enabled()) return { ok: true, state: "off", dir: null, reason: "disabled" };
  const dir = lockDirFor(sessionFile, opts);
  const me = identity();
  const writer = opts.writerPid ?? me.pid;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
      fs.mkdirSync(dir, { mode: 0o700 });
      const owner = {
        ...me,
        pid: writer,
        startTicks: readStartTicks(writer),
        source: opts.source ?? "pi-session-lock",
        sessionFile,
        acquiredAt: new Date().toISOString(),
      };
      if (me.pid !== writer) owner.ownerPid = me.pid; // 代管者（hub）自己，便于排查
      fs.writeFileSync(path.join(dir, "owner.json"), `${JSON.stringify(owner, null, 2)}\n`, { mode: 0o600 });
      return { ok: true, state: "owned", dir, reason: "claimed", owner };
    } catch (error) {
      if (error.code !== "EEXIST") return { ok: false, state: "unknown", dir, reason: String(error) };
    }
    const owner = readOwner(dir);
    if (!owner || typeof owner.pid !== "number") {
      return { ok: false, state: "unknown", dir, reason: "owner.json missing or malformed" };
    }
    const verdict = classify(owner);
    if (verdict.kind === "self") return { ok: true, state: "owned", dir, reason: "already ours", owner };
    if (verdict.kind === "unknown") return { ok: false, state: "unknown", dir, reason: verdict.reason, owner };
    if (verdict.kind === "live") {
      return {
        ok: false,
        state: "conflict",
        dir,
        reason: verdict.reason,
        owner,
        warning: `另一个活进程正在用这个会话（${verdict.reason}${owner.source ? `, ${owner.source}` : ""}，${owner.sessionFile ?? "?"}）`,
      };
    }
    // dead → 回收后重试
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      return { ok: false, state: "unknown", dir, reason: "stale lock could not be removed" };
    }
  }
  return { ok: false, state: "unknown", dir, reason: "lock reclaim retried 3x" };
}

/** 只读探测：不创建、不回收。 */
export function peek(sessionFile, opts = {}) {
  if (!enabled()) return { state: "off", dir: null, owner: null, reason: "disabled" };
  const dir = lockDirFor(sessionFile, opts);
  if (!fs.existsSync(dir)) return { state: "none", dir, owner: null, reason: "no lock" };
  const owner = readOwner(dir);
  if (!owner || typeof owner.pid !== "number") {
    return { state: "unknown", dir, owner: null, reason: "owner.json missing or malformed" };
  }
  const verdict = classify(owner);
  return { state: verdict.kind, dir, owner, reason: verdict.reason };
}

/** 只释放自己持有的锁（按 instanceId 认）。 */
export function release(dir) {
  if (!dir) return;
  try {
    const owner = readOwner(dir);
    if (owner && owner.instanceId === identity().instanceId) fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}