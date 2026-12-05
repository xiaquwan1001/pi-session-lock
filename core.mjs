/**
 * session lock core —— 同一个 session .jsonl 只允许一个写者（advisory，本地 Linux）。
 *
 * 这是**唯一实现**：pi 侧的扩展（extensions/session-lock.ts）与进程外的调用方
 * （如 ~/pi-hub-suite/pi-hub 的 HTTP hub）都 import 这个文件，判定口径只有一份。
 *
 * 锁位置：<agentDir>/session-locks/<sha256(realpath(session))>.lock/{owner.json}
 *
 * 设计取舍（宁可少管，不可锁死自己）：
 *   1. 只在 session_start 之后「认领」锁，绝不阻止启动 —— 启动前 pi 仍会写
 *      model/thinking 元数据（核心层才能根治）。
 *   2. 只拦/缓「人的动作」：input 与 user_bash。不拦工具、不拦退出。
 *      （2026-12-05 起 pi 扩展默认不硬拦：请求让锁 → 等待 → 对方仍活动就 fork，见 README；
 *        这里仍只提供「谁持有」的判定，策略在调用方。）
 *   3. 只有**能证明**另一个活进程持锁时才判冲突；owner 残缺 / 跨主机 / 读不到
 *      /proc 一律 fail-open —— 避免把用户锁在自己的会话外面。
 *   4. 证明 owner 已死（ESRCH，或 boot_id / starttime 对不上 = PID 被复用）自动回收。
 *   5. 逃生阀：PI_SESSION_LOCK=off（PI_HUB_NO_SESSION_LOCK=1 对 hub 同效）。
 *
 * `owner.pid` 记录的是**实际写盘进程**。对 pi 进程即自身；对代管子进程的 hub 则
 * 是那个 pi 子进程 —— 否则 hub 被 SIGKILL 后锁会被判死回收，而孤儿 pi 还在写。
 *
 * paseo 兼容（2026-12-04）：paseo daemon 给每个 agent 常驻一个 pi 子进程（空闲也活着），
 * 照「启动即持锁」会永久占住会话。所以 paseo 托管的进程按轮持锁（`idleYield`），
 * 空转的一方看到 `yield-request.json` 就主动让锁，见下面 requestYield/readYieldRequest。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const HOST = os.hostname();

/** 对外消费方的兼容版本（pi-hub 等进程外调用方 import 本文件；README 列为冻结面）。 */
export const CORE_API_VERSION = 1;

/**
 * `~` / `~/x` 展开成 `<home>/x`（与 `bin/mailbox-send` 的 `os.path.expanduser` 同式；`~user` 不支持，原样返回）。
 * 不展开的话 `PI_MAILBOX_DIR=~/mbox` 在本仓是字面量目录 `<cwd>/~/mbox`，与读方算的不是一个地方。
 */
function expandHomeTilde(p) {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

/**
 * 信箱根（契约 D1，与 pi-mailbox 的 `mailboxRoot()` 同式）：
 *   `PI_MAILBOX_DIR` > 旧名 `PI_AUTO_MAILBOX_DIR` > `PI_WECHAT_MAILBOX` > `<home>/.pi/agent/mailbox`
 * 旧名只作只读别名；默认**不跟** `PI_CODING_AGENT_DIR` —— 读方 pi-mailbox 就固定在 home，
 * 跟了反而读不到名册（这正是 2026-12-05 审计里「一设就静默不投」的成因）。
 */
export function mailboxRoot(env = process.env) {
  return expandHomeTilde(
    env.PI_MAILBOX_DIR?.trim() ||
      env.PI_AUTO_MAILBOX_DIR?.trim() ||
      env.PI_WECHAT_MAILBOX?.trim() ||
      path.join(os.homedir(), ".pi", "agent", "mailbox"),
  );
}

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

/**
 * paseo 托管识别（纯函数）：daemon 直接 spawn 的 pi 子进程带 PASEO_AGENT_ID。
 * 只认「父进程命令行含 paseo」的那种 —— agent 内部用 bash 起 pi 会继承同一变量。
 * @param {Record<string,string|undefined>} env
 * @param {string} parentCmdline
 * @returns {{agentId:string,label:string}|null}
 */
export function detectPaseo(env, parentCmdline) {
  const agentId = (env?.PASEO_AGENT_ID ?? "").trim();
  if (!agentId) return null;
  if (!/paseo/i.test(parentCmdline ?? "")) return null;
  return { agentId, label: `paseo:${agentId.slice(0, 8)}` };
}

/** 本进程是否被 paseo daemon 托管；是则返回 {agentId,label}。 */
export function paseoManaged(env = process.env, ppid = process.ppid) {
  let parentCmdline = "";
  try {
    parentCmdline = fs.readFileSync(`/proc/${ppid}/cmdline`, "utf8").replaceAll("\0", " ").trim();
  } catch {
    return null;
  }
  return detectPaseo(env, parentCmdline);
}

/** 持锁者的一句话描述，供冲突提示复用。 */
export function describeOwner(owner) {
  const source = owner?.source ?? "unknown";
  const who = source === "pi-session-lock" ? "另一个 pi 进程" : source;
  return `${who}（pid ${owner?.pid ?? "?"}${owner?.idleYield ? "，空闲时会让锁" : ""}）`;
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
 * @param {{agentDir?:string, writerPid?:number, source?:string, idleYield?:boolean}} [opts]
 *   writerPid = 实际写盘进程（hub 传 pi 子进程 pid；pi 扩展不传，默认自身）
 *   idleYield = 持锁方会在空闲时让锁（paseo 托管的 pi 子进程）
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
        ...(opts.idleYield ? { idleYield: true } : {}),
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
        warning: `另一个活进程正在用这个会话（${verdict.reason}, ${owner.source || "pi-session-lock"}${owner.idleYield ? "，它空闲时会自动让锁" : ""}, ${owner.sessionFile ?? "?"}）`,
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
// ---- 让锁请求（idle yield） -------------------------------------------------
// 场景：长驻但空闲的持有者（TUI 窗口 / paseo agent）挡着另一个真正要写盘的一方。
// 要锁的一方只在**已被判冲突**时写 <lock>/yield-request.json；持有者空闲时看到
// 一个仍然活着的请求就 release，下次真正输入时再认领。请求自带 TTL，过期/发起者
// 已死即视为无效，不会把一个空转的持有者永久赶走。

const YIELD_FILE = "yield-request.json";
const YIELD_TTL_MS = 120_000;

/** 向持有者请求让锁；dir 是冲突那一侧返回的 lock 目录。 */
export function requestYield(dir, requester = {}) {
  if (!dir) return false;
  try {
    const me = identity();
    fs.writeFileSync(
      path.join(dir, YIELD_FILE),
      `${JSON.stringify(
        {
          at: new Date().toISOString(),
          pid: me.pid,
          host: HOST,
          bootId: me.bootId,
          startTicks: me.startTicks,
          source: requester.source ?? "pi",
          sessionFile: requester.sessionFile ?? null,
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    return true;
  } catch {
    return false; // 写不进去就只是不让锁，不影响主流程
  }
}

/** 读让锁请求；过期 / 跨主机 / 发起者已死都当作没有（顺手清掉）。 */
export function readYieldRequest(dir) {
  if (!dir) return null;
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(dir, YIELD_FILE), "utf8"));
  } catch {
    return null;
  }
  const at = Date.parse(raw?.at ?? "");
  if (!Number.isFinite(at) || Date.now() - at > YIELD_TTL_MS) {
    clearYieldRequest(dir);
    return null;
  }
  if (raw.host === HOST && raw.bootId === readBootId() && typeof raw.pid === "number" && !isAlive(raw.pid)) {
    clearYieldRequest(dir);
    return null;
  }
  return raw;
}

export function clearYieldRequest(dir) {
  if (!dir) return;
  try {
    fs.rmSync(path.join(dir, YIELD_FILE), { force: true });
  } catch {
    /* best effort */
  }
}

// ---- 削弱语义用到的辅助（冲突时先请求让锁、再决定是否 fork） -----------------
// 2026-12-05：paseo / pi-hub / 多个 TUI 同时打开同一会话时，「直接拦输入」太硬。
// 现在的默认策略是：先警告 + 请求让锁，等一小段时间；对方仍在活动就 fork 一份新会话
// （历史完整保留）继续，而不是把人挡在会话外面。下面只放与策略无关的共用读数。

const PRESENCE_STALE_MS = 90_000;

/**
 * 读 pi-mailbox 的在线名册条目（只读）；没有/坏掉返回 null。
 * 目录根走 `mailboxRoot()`（`PI_MAILBOX_DIR` 优先，旧名作别名；默认 home）。
 */
export function readPresence(pid, opts = {}) {
  if (!Number.isFinite(pid)) return null;
  const mailboxDir = opts.mailboxDir ?? mailboxRoot();
  try {
    return JSON.parse(fs.readFileSync(path.join(mailboxDir, "presence", `${pid}.json`), "utf8"));
  } catch {
    return null;
  }
}

/**
 * 持锁者现在到底在不在干活（给冲突提示/自动 fork 的判断用）。
 * 名册心跳新且 busy=true 才算「正在跑」；名册缺失时退化为「进程存活」。
 * @returns {{mailbox:boolean, fresh:boolean, busy:boolean, label:string}}
 */
export function describeActivity(owner, now = Date.now(), opts = {}) {
  const presence = readPresence(owner?.pid, opts);
  if (presence) {
    const at = Date.parse(presence.heartbeatAt ?? "");
    const fresh = Number.isFinite(at) && now - at < PRESENCE_STALE_MS;
    if (fresh) {
      const busy = Boolean(presence.busy);
      return { mailbox: true, fresh, busy, label: busy ? "在线且正在跑" : "在线但空闲" };
    }
    return { mailbox: true, fresh: false, busy: false, label: "名册心跳已过期" };
  }
  return { mailbox: false, fresh: false, busy: false, label: "进程存活（未注册 mailbox）" };
}

/**
 * 「先请求让锁，等对方空闲让出」的共用实现（扩展、pi-hub 等进程外调用方都可以用）。
 * 返回最后一次 claim 的结果；调用方据此决定继续等待、fork 还是报冲突。
 *
 * @param {string} sessionFile
 * @param {{agentDir?:string, source?:string, idleYield?:boolean, timeoutMs?:number, pollMs?:number, onTick?:(result:any)=>void}} [opts]
 */
export async function waitForRelease(sessionFile, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 6000;
  const pollMs = opts.pollMs ?? 1200;
  const dir = lockDirFor(sessionFile, opts);
  requestYield(dir, { source: opts.source ?? "pi", sessionFile });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = claim(sessionFile, { source: opts.source, idleYield: opts.idleYield, agentDir: opts.agentDir });
    opts.onTick?.(result);
    if (result.ok || result.state === "off") {
      clearYieldRequest(result.dir);
      return result;
    }
    if (Date.now() >= deadline) return result;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}
