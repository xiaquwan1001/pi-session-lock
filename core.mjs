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
/**
 * 本 module instance 亲自 claim 过的锁目录。
 *
 * 为什么需要它（而不是只按 instanceId 认）：同一个进程里可能有多个会话
 *（pi 切会话 / 进程内子会话），instanceId 是进程级、无法区分「哪个会话还活着」；
 * 而 CLAIMED 跟着**模块实例**走，pi 的 /reload 复用同一份 core.mjs 也还在。
 * 退出/切会话时据此批量释放，避免「上一个实例/上一把锁没人收」。
 */
const CLAIMED = new Set();
const PRUNE_STATE = { at: 0 };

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

/** 会话文件的规范绝对路径：相对路径按当前 cwd 解析，存在时取 realpath。 */
export function canonicalSessionPath(sessionFile) {
  const abs = path.resolve(sessionFile);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

export function lockDirFor(sessionFile, opts = {}) {
  const canonical = canonicalSessionPath(sessionFile);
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

/** 「目录在、owner.json 缺失」多久才算历史残留（旧版两步发布的残骸），而不是别人进行中的 claim。 */
const OWNERLESS_STALE_MS = 60_000;

/** 目录自身 mtime 距今多少毫秒；读不到返回 null。 */
function dirAgeMs(dir, now = Date.now()) {
  try {
    return now - fs.statSync(dir).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * 原子接管一把**能证明已死**的锁目录（2026-12-06 审计 §1.3）。
 *
 * 旧写法是 `readOwner 判 dead → rmSync(dir, recursive) → 重试 mkdir`：两个进程同时
 * 回收同一把死锁时，后手会在先手已经 `mkdir + writeFileSync(owner.json)` 之后才执行
 * 自己的 `rm -rf`，于是先手的新锁被删掉，双方都返回 owned。
 *
 * rename 是原子的：`renameSync(dir, <dir>.reclaim.<pid>.<rand>)` 只有在 dir 仍然存在
 * 时才可能成功，同一把死锁只有一个进程能赢，赢家独占这份目录树的删除权；输家拿到
 * ENOENT，不删任何东西，直接进下一轮重试。
 *
 * rename 之后还要复核归档里的 owner：readOwner 与 rename 之间仍有一个 ABA 窗口
 *（别的进程可能刚好完成回收并写好自己的**活**锁）。若抢到的不是已死锁，原样 rename
 * 回原位让出，绝不删除活锁；目标位已经回来（哪怕只是个空目录）就放弃还原（stolen）。
 *
 * @param {string} dir
 * @param {{ownerlessStaleMs?:number}} [opts]
 *   ownerlessStaleMs = 调用方已判「目录在、owner 缺失」陈旧到可回收时传入；归档复核据此把
 *   「仍然没有 owner.json 且归档目录自己也超过这个时长」按 dead 回收（否则一律 unknown）
 * @returns {{state:"reclaimed"|"retry"|"stolen", reason:string}}
 *   reclaimed = 归档已删，调用方下一轮重试即得；retry = 没抢到/让出，下一轮再看；
 *   stolen = 抢到的是别人的锁且放不回去 / 目标位已被别人占（未知态，调用方 fail-open 报 unknown）
 */
function takeOverDeadLock(dir, opts = {}) {
  const archived = `${dir}.reclaim.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  try {
    fs.renameSync(dir, archived);
  } catch (error) {
    return { state: "retry", reason: `lost takeover race (${error.code ?? error.message})` };
  }
  const racer = readOwner(archived);
  const age = dirAgeMs(archived);
  let verdict;
  if (racer && typeof racer.pid === "number") verdict = classify(racer);
  else if (opts.ownerlessStaleMs && age !== null && age > opts.ownerlessStaleMs)
    verdict = { kind: "dead", reason: "owner.json missing (stale)" };
  else verdict = { kind: "unknown", reason: "archived lock has no owner.json" };
  if (verdict.kind !== "dead") {
    // 放回只能用 rename，而 Linux 上 rename 到**空目录**是成功（替换）：ABA 场景里别人刚 mkdir
    // 的空锁目录会被顶掉，对端随后的 writeFileSync(owner.json) 就落进被还原的活锁 ⇒ 双写。
    // 所以目标位已存在就放弃还原（归档留在原地当惰性垃圾：不以 .lock 结尾，peek/prune 都不认）。
    if (fs.existsSync(dir))
      return { state: "stolen", reason: `took over a ${verdict.kind} lock but ${dir} came back (archived at ${archived})` };
    try {
      fs.renameSync(archived, dir);
      return { state: "retry", reason: `took over a ${verdict.kind} lock, put it back` };
    } catch (error) {
      return { state: "stolen", reason: `took over a ${verdict.kind} lock and could not put it back (${archived}: ${error.code ?? error.message})` };
    }
  }
  try {
    fs.rmSync(archived, { recursive: true, force: true });
  } catch {
    /* 删不掉只是留个垃圾目录：归档名不以 .lock 结尾，peek/prune 都不会认它，不影响接管 */
  }
  return { state: "reclaimed", reason: "stale lock reclaimed" };
}

/**
 * 原子发布锁目录：先在 `<dir>.tmp.<pid>.<rand>` 里写好 owner.json，再 rename 成 `<dir>`。
 *
 * 旧写法 `mkdir(dir)` + `writeFileSync(dir/owner.json)` 是两步：并发 claimer 会读到
 * 「目录在、owner 缺失」的中间态 → unknown，而扩展对 unknown 是 fail-open ⇒ 微秒级双写窗口。
 * 现在认领的产物（目录 + owner.json）在 rename 之前就完整，目标位要么不存在（rename 成功），
 * 要么是一把**完整**的锁（rename 失败 EEXIST/ENOTEMPTY）⇒ 中间态从根上不存在。
 *
 * 目标已存在时先 `existsSync` 再 rename：rename 到空目录会成功（替换），不能靠它挡残留目录。
 * tmp 目录不以 `.lock` 结尾，peek/prune 都不会把它当锁；无论成败都在 finally 里清掉。
 *
 * @param {string} dir
 * @param {object} owner
 * @returns {{state:"published"|"exists"|"error", reason:string}}
 */
function publishLock(dir, owner) {
  const tmp = `${dir}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  try {
    fs.mkdirSync(tmp, { mode: 0o700 });
    fs.writeFileSync(path.join(tmp, "owner.json"), `${JSON.stringify(owner, null, 2)}\n`, { mode: 0o600 });
    if (fs.existsSync(dir)) return { state: "exists", reason: "lock directory already exists" };
    fs.renameSync(tmp, dir);
    return { state: "published", reason: "published" };
  } catch (error) {
    if (error.code === "EEXIST" || error.code === "ENOTEMPTY")
      return { state: "exists", reason: `lock directory already exists (${error.code})` };
    return { state: "error", reason: String(error) };
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true }); // 成功 rename 后 tmp 已不存在，force 只兜残留
    } catch {
      /* 清不掉只是留个 .tmp.* 垃圾目录，不影响锁 */
    }
  }
}

/**
 * 认领锁（rename 发布给出原子 claim）。死锁自动回收后重试。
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
    const owner = {
      ...me,
      pid: writer,
      startTicks: readStartTicks(writer),
      source: opts.source ?? "pi-session-lock",
      ...(opts.idleYield ? { idleYield: true } : {}),
      sessionFile: canonicalSessionPath(sessionFile),
      acquiredAt: new Date().toISOString(),
    };
    if (me.pid !== writer) owner.ownerPid = me.pid; // 代管者（hub）自己，便于排查
    let published;
    try {
      fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
      published = publishLock(dir, owner);
    } catch (error) {
      return { ok: false, state: "unknown", dir, reason: String(error) };
    }
    if (published.state === "error") return { ok: false, state: "unknown", dir, reason: published.reason };
    if (published.state === "published") {
      CLAIMED.add(dir);
      return { ok: true, state: "owned", dir, reason: "claimed", owner };
    }
    const existing = readOwner(dir);
    if (!existing && !fs.existsSync(dir)) {
      // 目录已被别人 rename 走（回收抢占的输家/被回收方刚被接管）→ 下一轮重新竞争，
      // 比直接报 unknown 更贴近事实：此刻没人持有这把锁。
      continue;
    }
    if (!existing || typeof existing.pid !== "number") {
      // 新发布路径不会留下这种目录；只有旧版两步发布的残骸才会「目录在、owner 缺失」。
      // 随手就能造出的新鲜残缺目录也可能是别人进行中的 claim ⇒ 仍 fail-open 报 unknown；
      // 陈旧到不可能是进行中的 claim 才按 dead 回收。
      const age = dirAgeMs(dir);
      if (age !== null && age > OWNERLESS_STALE_MS) {
        const takeover = takeOverDeadLock(dir, { ownerlessStaleMs: OWNERLESS_STALE_MS });
        if (takeover.state === "stolen") return { ok: false, state: "unknown", dir, reason: takeover.reason };
        continue;
      }
      return { ok: false, state: "unknown", dir, reason: "owner.json missing or malformed" };
    }
    const verdict = classify(existing);
    if (verdict.kind === "self") {
      CLAIMED.add(dir);
      return { ok: true, state: "owned", dir, reason: "already ours", owner: existing };
    }
    if (verdict.kind === "unknown")
      return { ok: false, state: "unknown", dir, reason: verdict.reason, owner: existing };
    if (verdict.kind === "live") {
      return {
        ok: false,
        state: "conflict",
        dir,
        reason: verdict.reason,
        owner: existing,
        warning: `另一个活进程正在用这个会话（${verdict.reason}, ${existing.source || "pi-session-lock"}${existing.idleYield ? "，它空闲时会自动让锁" : ""}, ${existing.sessionFile ?? "?"}）`,
      };
    }
    // dead → rename 抢占回收，然后（赢家/输家都）进下一轮
    const takeover = takeOverDeadLock(dir);
    if (takeover.state === "stolen") return { ok: false, state: "unknown", dir, reason: takeover.reason };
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

/**
 * 只释放自己持有的锁：本 module instance claim 过的（CLAIMED），或 owner 的
 * instanceId 与本进程一致（兼容 hub 这类外部消费者）。
 */
export function release(dir) {
  if (!dir) return;
  const mine = CLAIMED.has(dir);
  CLAIMED.delete(dir);
  try {
    const owner = readOwner(dir);
    if (mine || (owner && owner.instanceId === identity().instanceId)) fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

/**
 * 批量释放本 module instance claim 过的锁（切会话 / 退出时的兜底）。
 * `keepDir` 保留当前会话那把；不传即全释放。
 * @param {{keepDir?:string|null}} [opts]
 * @returns {{released:string[]}}
 */
export function releaseClaimed(opts = {}) {
  const keep = opts.keepDir ?? null;
  const released = [];
  for (const dir of [...CLAIMED]) {
    if (keep && dir === keep) continue;
    release(dir);
    released.push(dir);
  }
  return { released };
}

/**
 * 回收**能证明已死**的锁目录（不会碰活进程的锁）：
 *   1. owner.json 残缺且目录已存在 > 60s（只有旧版两步发布的残骸会这样）；
 *   2. classify() = dead（boot 变化 / pid 消失 / starttime 对不上）；
 *   3. owner.sessionFile 是绝对路径且文件已不存在、锁也超过 10 分钟（会话被删，锁守不住任何东西）。
 * 跨主机 / owner 残缺但很新 / 活进程一律保留（fail-open）。
 * @param {{agentDir?:string, now?:number}} [opts]
 * @returns {{removed:{dir:string,reason:string}[], kept:number, scanned:number}}
 */
export function pruneLocks(opts = {}) {
  const root = path.join(resolveAgentDir(opts.agentDir), "session-locks");
  const now = opts.now ?? Date.now();
  const removed = [];
  let kept = 0;
  let scanned = 0;
  let names;
  try {
    names = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return { removed, kept, scanned };
  }
  for (const entry of names) {
    if (!entry.isDirectory() || !entry.name.endsWith(".lock")) continue;
    scanned += 1;
    const dir = path.join(root, entry.name);
    if (CLAIMED.has(dir)) {
      kept += 1;
      continue;
    }
    let ageMs = 0;
    try {
      ageMs = now - fs.statSync(dir).mtimeMs;
    } catch {
      continue;
    }
    const owner = readOwner(dir);
    let reason = null;
    if (!owner || typeof owner.pid !== "number") {
      if (ageMs > OWNERLESS_STALE_MS) reason = "owner.json missing or malformed (stale)";
    } else {
      const verdict = classify(owner);
      if (verdict.kind === "dead") reason = verdict.reason;
      else if (
        typeof owner.sessionFile === "string" &&
        path.isAbsolute(owner.sessionFile) &&
        !fs.existsSync(owner.sessionFile) &&
        ageMs > 10 * 60_000
      ) {
        reason = `session file is gone (${owner.sessionFile})`;
      }
    }
    if (!reason) {
      kept += 1;
      continue;
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push({ dir, reason });
    } catch {
      kept += 1;
    }
  }
  return { removed, kept, scanned };
}

/** 进程内限频的 prune（默认 5 分钟一次），session_start 之类热路径调用。 */
export function maybePruneLocks(opts = {}) {
  const now = Date.now();
  const intervalMs = opts.intervalMs ?? 5 * 60_000;
  if (now - PRUNE_STATE.at < intervalMs) return { removed: [], kept: 0, scanned: 0, skipped: true };
  PRUNE_STATE.at = now;
  return pruneLocks({ ...opts, now });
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
