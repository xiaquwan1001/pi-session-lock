/**
 * session-lock（pi 侧适配层）—— 逻辑全在 ../core.mjs，与进程外调用方共用一份实现。
 * 只读跟随的解析/渲染/信箱投递在 ../follow.mjs。
 *
 * 这里只做：把 pi 的 extension 钩子接到 core 的 claim/peek/release 上。
 *
 * 策略（2026-12-05 起「削弱语义」）：
 *   - 默认 PI_SESSION_LOCK_CONFLICT=ask：发现别的活进程持锁时弹窗询问发起方，二选一：
 *       「Fork 新会话」→ ctx.fork 复制当前分支（history 完整，header 记 parentSession）；
 *       「只读跟随」  → 不持锁/不写盘，输入经 pi-mailbox 转给对方（TUI 里打开跟随窗口）。
 *   - 没人能回答（自动化托管会话 / print / json）→ 退回 fork 流程：写 yield-request，
 *     等 PI_SESSION_LOCK_GRACE_MS，对方空闲就让锁接管原会话，否则自动 fork。
 *   - PI_SESSION_LOCK_CONFLICT=fork 跳过询问直接走 fork 流程；=follow 直接只读跟随；
 *     =block 恢复老的「直接拦输入」语义。
 *
 * paseo 兼容（2026-12-04 实测）：paseo daemon 给每个 agent 常驻一个 pi 子进程
 * （`input` 走 source=rpc，空闲时进程也活着），所以 paseo 托管进程按轮持锁
 * （session_start 不认领 → input/agent_start 认领 → agent_settled 释放），
 * 空闲时看到让锁请求就 release；**paseo 侧不自动 fork**（daemon 按会话 id 管理 agent，
 * 换文件会破坏它的映射），仍是「请求让锁 + 60s 内重放」。
 *
 * 只读跟随（/session-lock-follow）：渲染对方会话的当前分支，不持锁、不写盘；
 * 在这个界面里输入的话经 pi-mailbox 投给持有者进程（等同对方窗口里敲一句）。
 */
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  Editor,
  Key,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type EditorTheme,
} from "@earendil-works/pi-tui";
import {
  claim,
  classify,
  clearYieldRequest,
  describeActivity,
  describeOwner,
  enabled,
  lockDirFor,
  paseoManaged,
  peek,
  readOwner,
  readPresence,
  readYieldRequest,
  release,
  requestYield,
} from "../core.mjs";
import { activeBranch, readSessionDelta, sendToMailbox, transcriptLines } from "../follow.mjs";

const PASEO = paseoManaged();
const PASEO_SOURCE = PASEO?.label ?? "pi-session-lock";
const YIELD_POLL_MS = Number(process.env.PI_SESSION_LOCK_YIELD_POLL_MS ?? 5000); // 持锁方多久看一次让锁请求（≈ grace 的一半，空闲时通常能先让出）
const YIELD_RETRY_MS = 3_000; // paseo 请求方多久重试一次认领
const REPLAY_WINDOW_MS = 60_000; // paseo 重试多久还没拿到锁就放弃并提示重发
const DEBUG = process.env.PI_SESSION_LOCK_DEBUG === "1"; // 兼容排障用：事件流水落一个文件
const DEBUG_LOG = process.env.PI_SESSION_LOCK_DEBUG_LOG ?? "/tmp/pi-session-lock-debug.log";

/**
 * 冲突策略：
 *   ask（默认）—— 弹窗让发起方二选一：Fork 新会话 / 只读跟随（输入经 pi-mailbox 转给对方）
 *   fork        —— 不弹窗，等对方让锁，超时自动 fork
 *   follow      —— 不弹窗，直接只读跟随（输入都转给对方）
 *   block       —— 老语义：直接拦输入
 */
type Policy = "ask" | "fork" | "follow" | "block";
const POLICY: Policy = (() => {
  const raw = (process.env.PI_SESSION_LOCK_CONFLICT ?? "ask").toLowerCase();
  return raw === "fork" || raw === "follow" || raw === "block" ? raw : "ask";
})();
/** 询问弹窗自身多久没回答就当作「取消」（TUI 会显示倒计时，RPC 端由 pi 兜底）。 */
const ASK_TIMEOUT_MS = Number(process.env.PI_SESSION_LOCK_ASK_TIMEOUT_MS ?? 120_000);
/** 自动化托管会话（pi-auto / boot-*）没人回答弹窗，直接走 fork。 */
const AUTOMATION = Boolean(
  process.env.PI_AUTO_SESSION_ID || process.env.PI_BOOT_SESSION_ID || process.env.PI_GUARD_DIR || process.env.PI_RUN_DIR,
);
/** 请求让锁后最多等多久再决定 fork。 */
const GRACE_MS = Number(process.env.PI_SESSION_LOCK_GRACE_MS ?? 6000);
const WAIT_POLL_MS = 1200;
/** 自动 fork 的兜底：命令没被派发/一直没返回时，多久后解除 forking 标志。 */
const FORK_WATCHDOG_MS = 15_000;
const FOLLOW_LINES = Math.max(6, Number(process.env.PI_SESSION_LOCK_FOLLOW_LINES ?? 22));
const FORK_COMMAND = "/session-lock-fork --auto";

type Held = { dir: string | null; conflict: string | null; unknown: string | null };
type Queued = { text: string; images: unknown[]; deadline: number };
type SendUser = (content: unknown) => void;

export default function sessionLock(pi: ExtensionAPI) {
  let held: Held = { dir: null, conflict: null, unknown: null };
  let sessionFile: string | null = null;
  let lastCtx: ExtensionContext | null = null;
  let replaying = false;
  let queued: Queued[] = [];
  let yieldTimer: ReturnType<typeof setInterval> | null = null;
  let retryTimer: ReturnType<typeof setInterval> | null = null;
  let waitTimer: ReturnType<typeof setInterval> | null = null;
  let waitDeadline = 0;
  let forking = false;
  let forkAttempts = 0;
  let forkGuard: ReturnType<typeof setTimeout> | null = null;
  /** 发起方在弹窗里做的选择（每个会话记一次）。 */
  let choice: "fork" | "follow" | null = null;
  /** 只读跟随态：本窗口不写会话，输入经 pi-mailbox 转给对方。 */
  let spectating = false;
  let asking = false;
  let generation = 0;
  let warnedExtensionDrop = false;

  const warn = (ctx: ExtensionContext | null, message: string, level: "info" | "warning" | "error") => {
    if (!ctx) return;
    try {
      ctx.ui.notify(message, level);
    } catch {
      /* notify 不是关键路径 */
    }
  };

  const dbg = (tag: string, detail = "") => {
    if (!DEBUG) return;
    try {
      fs.appendFileSync(
        DEBUG_LOG,
        `${new Date().toISOString()} pid=${process.pid} paseo=${PASEO_SOURCE} policy=${POLICY} held=${held.dir ? "dir" : held.conflict ? "conflict" : "-"} file=${sessionFile ?? "null"} ${tag} ${detail}\n`,
      );
    } catch {
      /* 排障日志不是关键路径 */
    }
  };

  const take = (file: string): Held => {
    const result = claim(file, { source: PASEO_SOURCE, idleYield: Boolean(PASEO) });
    if (result.state === "conflict") {
      return { dir: result.dir ?? null, conflict: result.warning ?? "会话被另一活进程占用", unknown: null };
    }
    if (result.state === "unknown") {
      return { dir: result.dir ?? null, conflict: null, unknown: result.reason };
    }
    return { dir: result.dir ?? null, conflict: null, unknown: null };
  };

  /** 认领并清掉别人留在这把锁上的让锁请求。 */
  const claimNow = (ctx: ExtensionContext): void => {
    if (!sessionFile) sessionFile = ctx.sessionManager.getSessionFile() ?? null;
    if (!sessionFile) return; // --no-session / ephemeral
    held = take(sessionFile);
    if (held.dir && !held.conflict) clearYieldRequest(held.dir); // 别在冲突时把别人的让锁请求擦掉
    dbg("claim", `state=${held.conflict ? "conflict" : "owned"}`);
  };

  const stopRetry = () => {
    if (retryTimer) clearInterval(retryTimer);
    retryTimer = null;
  };

  const stopWait = () => {
    if (waitTimer) clearInterval(waitTimer);
    waitTimer = null;
  };

  const contentFor = (item: Queued): unknown =>
    item.images.length ? [{ type: "text", text: item.text }, ...item.images] : item.text;

  /** 把等待期间拦下的消息按到达顺序重放出去（此时已经拿到/换到了可写的会话）。 */
  const flushQueued = (send: SendUser): number => {
    const now = Date.now();
    const items = queued.splice(0).filter((item) => item.deadline > now);
    if (!items.length) return 0;
    replaying = true;
    try {
      for (const item of items) {
        try {
          send(contentFor(item));
        } catch {
          /* 单条失败不影响后续 */
        }
      }
    } finally {
      replaying = false;
    }
    return items.length;
  };

  /** paseo 被拦下的消息：反复重试认领，拿到锁就重放这条消息。 */
  const startReplay = () => {
    if (retryTimer) return;
    retryTimer = setInterval(() => {
      if (!queued.length) return stopRetry();
      if (!sessionFile || !lastCtx) return;
      held = take(sessionFile);
      dbg("retry", `owned=${Boolean(held.dir && !held.conflict)}`);
      if (held.conflict) {
        // 还没轮到我们：把请求续上（TTL 2 分钟），别让持有者错过窗口
        if (held.dir) requestYield(held.dir, { source: PASEO_SOURCE, sessionFile });
      } else if (held.dir) {
        clearYieldRequest(held.dir);
        const sent = flushQueued((content) => pi.sendUserMessage(content as never));
        stopRetry();
        if (sent > 0) warn(lastCtx, `🔒 已拿到会话锁，重放了 ${sent} 条被拦下的消息。`, "info");
        return;
      }
      if (Date.now() > (queued[0]?.deadline ?? 0)) {
        queued = [];
        stopRetry();
        warn(lastCtx, "🔒 等锁超时，这条消息没送达：先在占用方收尾，或关掉那个进程后重发。", "error");
      }
    }, YIELD_RETRY_MS);
    retryTimer.unref?.();
  };

  /** 持锁方空闲时看到让锁请求就让出（下次真的输入时会重新认领）。 */
  const pollYield = () => {
    if (!held.dir || held.conflict || !lastCtx) return;
    let idle = false;
    try {
      idle = lastCtx.isIdle();
    } catch {
      return;
    }
    dbg("poll", `idle=${idle}`);
    if (!idle) return;
    const request = readYieldRequest(held.dir);
    if (!request) return;
    dbg("yield", `to=${request.source}`);
    const dir = held.dir;
    release(dir);
    held = { dir: null, conflict: null, unknown: null };
    warn(
      lastCtx,
      `🔒 会话已让给 ${request.source ?? "另一个进程"}（pid ${request.pid}）：本窗口再输入会重新认领，对方占着就会被拦或被 fork。`,
      "info",
    );
  };

  /**
   * 自动 fork：不能从事件 ctx 直接调 fork（只有命令 ctx 有），
   * 所以用 sendUserMessage 派发扩展命令 —— prompt() 在 input 钩子之前处理扩展命令，
   * 不会反过来触发本插件的输入拦截。
   */
  const autoFork = (reason: string) => {
    if (forking) return;
    if (forkAttempts >= 2) {
      warn(lastCtx, "🔒 已经 fork 过一次仍然冲突：本窗口的输入会被拦，请用 /clone 另存一份。", "error");
      return;
    }
    forking = true;
    forkAttempts += 1;
    dbg("auto_fork", reason);
    try {
      pi.sendUserMessage(FORK_COMMAND, { expandPromptTemplates: true });
    } catch (error) {
      forking = false;
      warn(lastCtx, `🔀 自动 fork 没有派发成功（${String(error)}）：退回为拦输入。`, "error");
      return;
    }
    if (forkGuard) clearTimeout(forkGuard);
    forkGuard = setTimeout(() => {
      forkGuard = null;
      if (!forking) return;
      forking = false;
      warn(lastCtx, "🔀 fork 命令没有在预期时间内完成：本窗口输入仍会被拦，请手动 /session-lock-fork 或 /clone。", "error");
    }, FORK_WATCHDOG_MS);
    forkGuard.unref?.();
  };

  /** fork 只在有交互 UI 的模式里有意义（print/json 没有会话替换流程）。 */
  const forkCapable = (ctx: ExtensionContext): boolean => ctx.mode === "tui" || ctx.mode === "rpc";

  /** 能不能弹窗问人：有 UI、不是自动化会话。 */
  const askable = (ctx: ExtensionContext): boolean => ctx.hasUI && forkCapable(ctx) && !AUTOMATION;

  const currentOwner = () => (sessionFile ? peek(sessionFile).owner ?? null : null);
  const ownerPidNow = (): number | null => {
    const pid = currentOwner()?.pid;
    return typeof pid === "number" ? pid : null;
  };

  /** 把等待期间拦下的消息经 pi-mailbox 转给持有者（只读跟随的输入通道）。 */
  const forwardQueuedToMailbox = (ctx: ExtensionContext | null): { sent: number; failed: number } => {
    const now = Date.now();
    const items = queued.splice(0).filter((item) => item.deadline > now);
    const pid = ownerPidNow();
    let sent = 0;
    let failed = 0;
    let droppedImages = 0;
    for (const item of items) {
      if (item.images.length) droppedImages += 1;
      if (!pid) {
        failed += 1;
        continue;
      }
      const result = sendToMailbox({ pid, text: item.text, from: "session-lock-follow" });
      if (result.ok) sent += 1;
      else failed += 1;
    }
    if (droppedImages) warn(ctx, `🔭 ${droppedImages} 条消息带图片：pi-mailbox 只收文本，图片没有转过去。`, "warning");
    return { sent, failed };
  };

  /** 进入只读跟随态：不持锁、不写会话；输入全部走 pi-mailbox。 */
  const enterSpectator = async (ctx: ExtensionContext, openViewer: boolean): Promise<void> => {
    spectating = true;
    choice = "follow";
    stopWait();
    clearYieldRequest(held.dir); // 不打算接管了，别让原持有者白白放锁
    const pid = ownerPidNow();
    const { sent, failed } = forwardQueuedToMailbox(ctx);
    const parts = [`🔭 只读跟随：本窗口不写入该会话`];
    if (pid) parts.push(`输入会经 pi-mailbox 转给 pid ${pid}`);
    if (sent) parts.push(`已转输 ${sent} 条`);
    if (failed) parts.push(`${failed} 条没转出去（对方没有 mailbox 名册？）`);
    parts.push("要改成 fork 新会话：/session-lock-fork");
    warn(ctx, parts.join("；"), "info");
    if (openViewer && sessionFile && ctx.mode === "tui") {
      try {
        await openFollowScreen(ctx, sessionFile);
      } catch (error) {
        dbg("follow_screen_error", String(error));
      }
    }
  };

  /** 询问发起方：Fork 新会话，还是只读跟随（输入经 pi-mailbox 转给对方）。 */
  const askConflictChoice = (ctx: ExtensionContext, origin: "start" | "input"): void => {
    if (asking || choice) return;
    const gen = generation;
    asking = true;
    const delay = origin === "start" ? 600 : 0;
    setTimeout(async () => {
      const fail = (message: string, level: "info" | "warning" | "error") => {
        asking = false;
        warn(lastCtx, message, level);
      };
      if (gen !== generation || !sessionFile) return fail("会话已更换，放弃这次询问。", "info");
      const glance = peek(sessionFile);
      if (glance.state !== "live") {
        // 对方已经走了：直接接管原会话，不用问了
        asking = false;
        claimNow(ctx);
        if (held.dir && !held.conflict) {
          warn(ctx, "🔒 占用方已经退出：直接接管原会话继续。", "info");
          flushQueued((content) => pi.sendUserMessage(content as never));
        } else {
          warn(ctx, `🔒 占用方已退出，但认领没成功：${held.unknown ?? "未知原因"}`, "warning");
        }
        return;
      }

      const pid = typeof glance.owner?.pid === "number" ? glance.owner.pid : null;
      const mailboxReady = pid != null && Boolean(readPresence(pid));
      const followLabel = mailboxReady
        ? "只读跟随：不写会话，输入经 pi-mailbox 转给对方"
        : "只读跟随：对方没有 mailbox 名册（只能看，不能转输）";
      const forkLabel = "Fork 一份新会话继续（历史完整保留）";
      let picked: string | undefined;
      try {
        picked = await ctx.ui.select(
          `会话正被 ${describeOwner(glance.owner)} 使用（${describeActivity(glance.owner).label}）：怎么继续？`,
          [forkLabel, followLabel, "取消：先不动（本窗口保持不写）"],
          { timeout: ASK_TIMEOUT_MS },
        );
      } catch (error) {
        asking = false;
        warn(ctx, `🔒 询问弹窗不可用（${String(error)}）：退回为拦输入，可用 /session-lock-fork。`, "error");
        return;
      }
      asking = false;
      if (gen !== generation) return;

      if (!picked) {
        warn(lastCtx, "🔒 没选（超时/取消）：本窗口不写对方会话，再输入会重新询问。", "warning");
        return;
      }
      if (picked.startsWith("Fork")) {
        choice = "fork";
        warn(lastCtx, "🔀 已选择 fork：正在复制当前会话（历史完整保留）…", "info");
        // 不能在 input 钩子里同步 fork（prompt preflight 占着），放到下一个 tick
        setTimeout(() => autoFork("user-choice"), 0);
        return;
      }
      if (picked.startsWith("只读跟随")) {
        void enterSpectator(ctx, true);
        return;
      }
      // 取消
      queued = [];
      warn(lastCtx, "🔒 已取消：本窗口不会写入对方会话（输入仍会被拦/询问）。", "info");
    }, delay)?.unref?.();
  };

  /** 冲突处理：按策略问人 / 等让锁 / 自动 fork / 直接拦。 */
  const onConflict = (ctx: ExtensionContext, origin: "start" | "input" = "start") => {
    if (POLICY === "block" || !forkCapable(ctx)) {
      warn(ctx, `🔒 ${held.conflict}。已拦输入：先退出那个进程，或 /clone 一份新的再继续。`, "error");
      return;
    }
    if (POLICY === "follow") {
      void enterSpectator(ctx, origin === "input");
      return;
    }
    if (POLICY === "ask" && askable(ctx)) {
      warn(
        ctx,
        `🔒 ${held.conflict}。请选择怎么继续：Fork 新会话（历史完整）/ 只读跟随（输入转给对方，不写会话）。`,
        "warning",
      );
      askConflictChoice(ctx, origin);
      return;
    }
    if (!held.dir) {
      // 说不清锁目录（owner.json 残缺等）：别硬来
      warn(ctx, `🔒 ${held.conflict}：无法请求让锁，输入先被拦。`, "error");
      return;
    }
    requestYield(held.dir, { source: PASEO_SOURCE, sessionFile });
    warn(
      ctx,
      `🔒 ${held.conflict}。已请求对方让锁，等待 ${Math.round(GRACE_MS / 1000)}s：对方空闲就接管原会话，仍在跑就自动 fork 一份（历史完整保留）。只看不写可用 pi-session-follow。`,
      "warning",
    );
    startWait(ctx);
  };

  /** 轮询等待让锁；超时后按策略 fork / 放行。 */
  const startWait = (ctx: ExtensionContext) => {
    if (waitTimer || !sessionFile || !held.dir) return;
    waitDeadline = Date.now() + GRACE_MS;
    const dir = held.dir;
    dbg("wait_start", `dir=${dir}`);
    waitTimer = setInterval(() => {
      if (!sessionFile || !lastCtx) return stopWait();
      const result = claim(sessionFile, { source: PASEO_SOURCE });
      if (result.ok || result.state === "off") {
        held = { dir: result.dir ?? dir, conflict: null, unknown: null };
        if (held.dir) clearYieldRequest(held.dir);
        stopWait();
        warn(lastCtx, "🔒 对方已让出会话：现在由本窗口继续。", "info");
        const sent = flushQueued((content) => pi.sendUserMessage(content as never));
        if (sent) warn(lastCtx, `🔒 已重放 ${sent} 条等待中的消息。`, "info");
        return;
      }
      if (result.state === "unknown") {
        held = { dir: result.dir ?? dir, conflict: null, unknown: result.reason };
      }
      if (Date.now() < waitDeadline) return;
      stopWait();
      if (result.state === "conflict") {
        const activity = describeActivity(result.owner);
        dbg("wait_timeout", `${result.reason} / ${activity.label}`);
        warn(
          lastCtx,
          `🔀 会话仍被 ${describeOwner(result.owner)} 占用（${activity.label}）：自动 fork 一份新会话继续，历史完整保留。`,
          "warning",
        );
        autoFork(`still-live:${activity.label}`);
      } else {
        warn(lastCtx, `🔒 会话锁无法判定（${result.reason}）：本会话继续可用，并发保护未生效。`, "warning");
      }
    }, WAIT_POLL_MS);
    waitTimer.unref?.();
  };

  pi.on("session_start", (event, ctx) => {
    lastCtx = ctx;
    sessionFile = ctx.sessionManager.getSessionFile() ?? null;
    held = { dir: null, conflict: null, unknown: null };
    stopWait();
    stopRetry();
    queued = [];
    choice = null;
    spectating = false;
    asking = false;
    warnedExtensionDrop = false;
    generation += 1;
    dbg("session_start", `reason=${event.reason}`);
    if (!enabled() || !sessionFile) return;

    if (event.reason === "fork") {
      // fork 出来的新文件：认领它，并告诉用户刚刚发生了什么
      claimNow(ctx);
      if (held.unknown) warn(ctx, `🔒 会话锁无法判定（${held.unknown}）：本会话仍可用，但并发保护未生效。`, "warning");
      warn(ctx, "🔀 已 fork 到新会话（原会话历史完整保留）。原会话继续由对方使用；被拦下的消息（如果有）已重放到这里。", "info");
      if (!yieldTimer) {
        yieldTimer = setInterval(pollYield, YIELD_POLL_MS);
        yieldTimer.unref?.();
      }
      return;
    }

    if (PASEO) return; // paseo 托管：按轮持锁，空闲不占（见文件头）

    claimNow(ctx);
    if (held.conflict) onConflict(ctx, "start");
    else if (held.unknown) warn(ctx, `🔒 会话锁无法判定（${held.unknown}）：本会话仍可用，但并发保护未生效。`, "warning");
    if (!yieldTimer) {
      yieldTimer = setInterval(pollYield, YIELD_POLL_MS);
      yieldTimer.unref?.();
    }
  });

  // 只拦人的输入（TUI 打字 / RPC / 手机端 / steer 都经这里）。扩展命令在 input 之前处理，故 /session-lock 仍可用。
  pi.on("input", (event, ctx) => {
    lastCtx = ctx;
    if (!enabled() || replaying) return;
    dbg("input", `source=${event.source}${spectating ? " spectator" : ""}`);

    // 只读跟随态：不写会话，把这句话经 pi-mailbox 转给对方。
    if (spectating) {
      if (event.source === "extension") {
        // 自动化续轮/子代理结果这类消息不往对方会话里塞（那不是「用户插话」），只提示一次
        if (!warnedExtensionDrop) {
          warnedExtensionDrop = true;
          warn(ctx, "🔭 只读跟随中：扩展消息不会转给对方（只转发人打的字）。", "warning");
        }
        dbg("spectator_drop_extension", event.text.slice(0, 60));
        return { action: "handled" };
      }
      if (event.images?.length) warn(ctx, "🔭 图片不会转发（pi-mailbox 只收文本）。", "warning");
      const pid = ownerPidNow();
      const sent = pid ? sendToMailbox({ pid, text: event.text, from: "session-lock-follow" }) : { ok: false, reason: "没有持有者" };
      if (sent.ok) {
        warn(ctx, `🔭 已转给对方（pid ${pid}）：本窗口没有写入该会话。`, "info");
        return { action: "handled" };
      }
      // 对方走了：试试接管原会话，接着正常跑
      claimNow(ctx);
      if (held.dir && !held.conflict) {
        spectating = false;
        choice = null;
        warn(ctx, `🔭 对方已经不在了（${sent.reason}）：已接管原会话，这条消息按本地输入继续。`, "info");
        return; // 让 pi 继续处理这条输入
      }
      warn(ctx, `🔭 没能转输：${sent.reason}。本窗口保持只读（/session-lock-fork 可另起一份）。`, "error");
      return { action: "handled" };
    }
    // 空闲时没持锁（paseo 按轮持锁 / 自己刚才让过锁），或者上次判冲突而对方可能已经走了：
    // 现在真的要写了，重新认领一次（对方还活着就还是 conflict）。
    if (!held.dir || held.conflict) {
      claimNow(ctx);
      if (held.unknown) warn(ctx, `🔒 会话锁无法判定（${held.unknown}）：本会话仍可用，但并发保护未生效。`, "warning");
    }
    if (!held.conflict) return;

    if (PASEO) {
      // paseo 侧：请求对方让锁，并把这条消息挂起，拿到锁后重放（不 fork，daemon 按会话 id 管理）
      if (!held.dir) {
        warn(ctx, `🔒 输入已拦：${held.conflict}`, "error");
        return { action: "handled" };
      }
      requestYield(held.dir, { source: PASEO_SOURCE, sessionFile });
      queued.push({ text: event.text, images: event.images ?? [], deadline: Date.now() + REPLAY_WINDOW_MS });
      startReplay();
      warn(ctx, `🔒 输入已拦：${held.conflict}。已请求对方让锁，拿到后自动重放这条消息（60 秒内）。`, "error");
      return { action: "handled" };
    }

    if (POLICY === "block" || !forkCapable(ctx)) {
      warn(ctx, `🔒 输入已拦：${held.conflict}`, "error");
      return { action: "handled" };
    }

    // 削弱语义：先挂起这条消息，再按策略决定（询问 / 等让锁 / 直接跟随）
    queued.push({ text: event.text, images: event.images ?? [], deadline: Date.now() + ASK_TIMEOUT_MS + GRACE_MS });
    onConflict(ctx, "input");
    return { action: "handled" };
  });

  // paseo 侧的兜底：非 input 触发的 run（定时续轮、extension 发消息）也要先拿到锁
  pi.on("agent_start", (_event, ctx) => {
    lastCtx = ctx;
    if (spectating) {
      // 只读跟随态绝不让本窗口真正跑起来（否则就会写会话）
      warn(ctx, "🔭 只读跟随中：已拦下本地运行（输入应转给对方）。", "warning");
      try {
        ctx.abort();
      } catch {
        /* ignore */
      }
      return;
    }
    if (!enabled() || !PASEO || (held.dir && !held.conflict)) return;
    claimNow(ctx);
    if (!held.conflict) return;
    warn(ctx, `🔒 已中断本次运行：${held.conflict}`, "error");
    try {
      ctx.abort();
    } catch {
      /* 拿不到 abort 就让这次运行自己结束 */
    }
  });

  // paseo 侧写完就放：空闲进程不该继续占着会话
  pi.on("agent_settled", (_event, ctx) => {
    lastCtx = ctx;
    dbg("agent_settled");
    if (!PASEO || !held.dir) return;
    release(held.dir);
    held = { dir: null, conflict: null, unknown: null };
  });

  pi.on("user_bash", (_event, ctx) => {
    if (spectating) {
      warn(ctx, "🔭 只读跟随中：本窗口不执行用户 bash。", "error");
      return {
        result: {
          output: "blocked: read-only follow (this window does not write the session)",
          exitCode: 1,
          cancelled: false,
          truncated: false,
        },
      };
    }
    if (!held.conflict) return;
    warn(ctx, "🔒 会话被另一进程占用，用户 bash 已拦。", "error");
    return {
      result: {
        output: "blocked: session is locked by another live pi process",
        exitCode: 1,
        cancelled: false,
        truncated: false,
      },
    };
  });

  // 切到别人的会话前先看一眼。削弱语义下不再直接取消 resume：
  // 允许进去，session_start（reason=resume）会照常请求让锁、必要时自动 fork。
  pi.on("session_before_switch", (event, ctx) => {
    if (!enabled() || event.reason !== "resume" || !event.targetSessionFile) return;
    const probe = peek(event.targetSessionFile);
    if (probe.state !== "live") return;
    if (POLICY === "block" || !forkCapable(ctx)) {
      warn(ctx, `🔒 不能 resume：${probe.reason}`, "error");
      return { cancel: true };
    }
    warn(ctx, `🔒 目标会话正被另一个活进程使用（${probe.reason}）：进入后会先请求让锁，必要时自动 fork。`, "warning");
  });

  pi.on("session_shutdown", () => {
    stopRetry();
    stopWait();
    if (forkGuard) clearTimeout(forkGuard);
    forkGuard = null;
    if (yieldTimer) clearInterval(yieldTimer);
    yieldTimer = null;
    queued = [];
    release(held.dir);
    held = { dir: null, conflict: null, unknown: null };
  });

  const statusText = (file: string | null): string => {
    if (!file) return "no session file (ephemeral session)";
    if (!enabled()) return `disabled (PI_SESSION_LOCK=off)\n${lockDirFor(file)}`;
    if (spectating)
      return `follow: 只读跟随（不持锁、不写会话），输入经 pi-mailbox 转给 pid ${ownerPidNow() ?? "?"}\npolicy=${POLICY} choice=${choice}\n${lockDirFor(file)}`;
    if (held.conflict)
      return `conflict: ${held.conflict}\npolicy=${POLICY} grace=${GRACE_MS}ms waiting=${Boolean(waitTimer)} asking=${asking} choice=${choice ?? "-"}\n${held.dir}`;
    if (held.unknown) return `unknown: ${held.unknown}\n${held.dir}`;
    if (held.dir) return `owned by this process (pid ${process.pid})\n${held.dir}`;
    if (PASEO) return `paseo-managed (${PASEO.label}): 空闲不持锁，输入时认领\n${lockDirFor(file)}`;
    return "no lock (ephemeral session)";
  };

  pi.registerCommand("session-lock", {
    description: "查看当前会话锁状态",
    handler: async (_args, ctx) => {
      warn(ctx, `🔒 ${statusText(ctx.sessionManager.getSessionFile() ?? null)}`, held.conflict ? "error" : "info");
    },
  });

  pi.registerCommand("session-lock-release", {
    description: "回收已证明死掉的会话锁（不抢活进程的锁）",
    handler: async (_args, ctx) => {
      const file = ctx.sessionManager.getSessionFile();
      if (!file) return;
      const dir = lockDirFor(file);
      const owner = readOwner(dir);
      if (owner) {
        const verdict = classify(owner);
        if (verdict.kind === "live") {
          return warn(ctx, `🔒 拒绝回收：${verdict.reason}（真要强拆请自己删 ${dir} 并确认没有进程在用）`, "error");
        }
      }
      release(held.dir);
      claimNow(ctx);
      warn(ctx, `🔒 已回收并重新认领：${held.dir}`, "info");
    },
  });

  // 手动/自动共用的 fork 命令：从当前 leaf 复制一份新会话（history 完整保留）。
  pi.registerCommand("session-lock-fork", {
    description: "把当前会话 fork 成一份新会话继续（原会话留给占用它的进程），并重放被拦下的消息",
    handler: async (args, ctx) => {
      const auto = /\B--auto\b/.test(` ${args} `);
      const file = ctx.sessionManager.getSessionFile();
      if (!enabled() || !file) {
        if (auto) forking = false;
        return warn(ctx, "🔀 没有可 fork 的会话文件。", "warning");
      }
      const selfOwned = peek(file).state === "self";
      if (selfOwned && !queued.length && !/\B--force\b/.test(` ${args} `)) {
        if (auto) forking = false;
        return warn(ctx, "🔒 本进程已持有这个会话，不需要 fork（想复制一份用 /clone）。", "info");
      }
      const leafId = ctx.sessionManager.getLeafId();
      if (!leafId) {
        if (auto) forking = false;
        return warn(ctx, "🔀 会话还没有任何条目，无法 fork。", "error");
      }

      const now = Date.now();
      const carry = queued.splice(0).filter((item) => item.deadline > now);
      dbg("fork", `auto=${auto} leaf=${leafId} carry=${carry.length}`);

      let ok = false;
      try {
        const result = await ctx.fork(leafId, {
          position: "at",
          withSession: async (fresh) => {
            for (const item of carry) {
              try {
                await fresh.sendUserMessage(contentFor(item) as never, { deliverAs: "followUp" });
              } catch {
                /* 单条失败不影响 fork 本身 */
              }
            }
            if (carry.length) {
              try {
                fresh.ui.notify(`🔀 已把 ${carry.length} 条被拦下的消息重放到新会话。`, "info");
              } catch {
                /* notify 不是关键路径 */
              }
            }
          },
        });
        ok = !result.cancelled;
        if (result.cancelled) {
          queued = [...carry, ...queued];
          warn(ctx, "🔀 fork 已取消：本窗口仍在原会话上（冲突时输入会被拦）。", "warning");
        }
      } catch (error) {
        queued = [...carry, ...queued];
        warn(ctx, `🔀 fork 失败：${String(error)}。退回为拦输入，可以用 /clone 手动复制。`, "error");
      } finally {
        if (auto) forking = false;
        // fork 之后不再要原会话了：把让锁请求撤掉，否则原持有者空闲时会把锁也放掉，
        // 原会话就出现一个「谁都能抢」的空窗（它其实还在被人用）。
        clearYieldRequest(lockDirFor(file));
      }
      if (!ok) dbg("fork_failed", `auto=${auto}`);
    },
  });

  pi.registerCommand("session-lock-follow", {
    description: "只读跟随另一个进程在用的会话（不持锁、不写盘；输入经 pi-mailbox 转给对方）",
    handler: async (args, ctx) => {
      if (ctx.mode !== "tui") {
        return warn(ctx, "🔭 只读跟随需要 TUI 模式（rpc/print 下没有自定义界面）。", "error");
      }
      const target = await resolveFollowTarget(args.trim(), ctx);
      if (!target) return warn(ctx, `🔭 找不到要跟随的会话：${args.trim() || "(当前会话)"}`, "error");
      if (!fs.existsSync(target)) return warn(ctx, `🔭 会话文件不存在：${target}`, "error");

      const probe = peek(target);
      if (probe.state === "self") {
        return warn(ctx, "🔭 当前进程就是该会话的持有者，不需要只读跟随。", "info");
      }
      // 跟随的就是本窗口正在用的、被别人占着的会话：顺手进入跟随态（之后输入都转给对方），
      // 否则关掉跟随窗口后每次输入还会再弹一次询问。
      const isCurrent = (() => {
        if (!sessionFile) return false;
        try {
          return fs.realpathSync(target) === fs.realpathSync(sessionFile);
        } catch {
          return false;
        }
      })();
      if (isCurrent && probe.state === "live") {
        await enterSpectator(ctx, true);
        return;
      }
      await openFollowScreen(ctx, target);
      warn(ctx, `🔭 已退出只读跟随：${path.basename(target)}（没有写入对方会话）。`, "info");
    },
  });

  // ---- 只读跟随 -------------------------------------------------------------

  async function resolveFollowTarget(arg: string, ctx: ExtensionContext): Promise<string | null> {
    if (!arg) return ctx.sessionManager.getSessionFile() ?? null;
    const looksLikePath = arg.includes("/") || arg.endsWith(".jsonl") || arg.startsWith("~");
    if (looksLikePath) {
      const expanded = arg.startsWith("~") ? path.join(process.env.HOME ?? "", arg.slice(1)) : arg;
      try {
        return fs.realpathSync(path.resolve(ctx.cwd, expanded));
      } catch {
        return path.resolve(ctx.cwd, expanded);
      }
    }
    try {
      const infos = await SessionManager.listAll();
      const exact = infos.find((info) => info.id === arg);
      if (exact) return exact.path;
      const prefix = infos.filter((info) => info.id.startsWith(arg));
      if (prefix.length === 1) return prefix[0].path;
    } catch {
      /* 列表失败就只认路径 */
    }
    return null;
  }

  async function openFollowScreen(ctx: ExtensionContext, target: string): Promise<void> {
    const followed = path.basename(target);
    let stream = { entries: [] as unknown[], size: 0, ino: 0, mtimeMs: 0, reset: true };
    try {
      stream = readSessionDelta(target, stream);
    } catch {
      /* 读不到就先空着 */
    }

    await ctx.ui.custom<void>((tui, theme, _keys, done) => {
      const editorTheme: EditorTheme = {
        borderColor: (s: string) => theme.fg("accent", s),
        selectList: {
          selectedPrefix: (t: string) => theme.fg("accent", t),
          selectedText: (t: string) => theme.fg("accent", t),
          description: (t: string) => theme.fg("muted", t),
          scrollInfo: (t: string) => theme.fg("dim", t),
          noMatch: (t: string) => theme.fg("warning", t),
        },
      };
      const editor = new Editor(tui, editorTheme);

      const initial = peek(target);
      let ownerPid: number | null = initial.owner?.pid ?? null;
      let activity = initial.owner ? describeActivity(initial.owner) : null;
      let branch = activeBranch(stream.entries);
      let scrollBack = 0;
      let status = ownerPid
        ? `跟随 pid ${ownerPid}（${activity?.label ?? "?"}）`
        : "当前没有活进程持锁（可能已关闭）";
      let cached: { width: number; revision: number; lines: string[] } | null = null;
      let revision = 0;
      let closed = false;

      const invalidate = () => {
        cached = null;
      };
      const refresh = () => {
        const previousSize = stream.size;
        const next = readSessionDelta(target, stream);
        stream = next;
        if (next.reset || next.size !== previousSize) {
          branch = activeBranch(next.entries);
          revision += 1;
          invalidate();
          tui.requestRender();
        }
        const glance = peek(target);
        const pid = glance.owner?.pid ?? null;
        if (pid !== ownerPid) {
          ownerPid = pid;
          activity = glance.owner ? describeActivity(glance.owner) : null;
          status = ownerPid
            ? `跟随 pid ${ownerPid}（${activity?.label ?? "?"}）`
            : "当前没有活进程持锁（可能已关闭）";
          invalidate();
          tui.requestRender();
        }
      };
      const ticker = setInterval(refresh, 1000);
      ticker.unref?.();
      const stop = () => {
        if (closed) return;
        closed = true;
        clearInterval(ticker);
      };
      const finish = () => {
        stop();
        done();
      };

      editor.onSubmit = (value: string) => {
        const text = value.trim();
        editor.setText("");
        invalidate();
        if (!text) {
          tui.requestRender();
          return;
        }
        if (text === "/quit" || text === "/q" || text === "!q") {
          finish();
          return;
        }
        if (!ownerPid) {
          status = "✗ 没有持有者：不能转输（本窗口只读）";
        } else {
          const sent = sendToMailbox({ pid: ownerPid, text, from: "session-follow" });
          status = sent.ok ? `✓ ${clock()} 已转给 pid ${ownerPid}` : `✗ ${sent.reason}`;
        }
        invalidate();
        tui.requestRender();
      };

      const styleOf = (style: string) => {
        switch (style) {
          case "user":
            return { color: "accent", prefix: "❯ " };
          case "assistant":
            return { color: "text", prefix: "  " };
          case "tool":
            return { color: "muted", prefix: "  " };
          case "result":
            return { color: "dim", prefix: "  " };
          case "meta":
            return { color: "warning", prefix: "  " };
          default:
            return { color: "muted", prefix: "  " };
        }
      };

      const transcript = (width: number): string[] => {
        if (cached && cached.width === width && cached.revision === revision) return cached.lines;
        const out: string[] = [];
        for (const item of transcriptLines(branch, { maxEntries: 300 })) {
          const { color, prefix } = styleOf(item.style);
          const prefixWidth = visibleWidth(prefix);
          const bodyWidth = Math.max(1, width - prefixWidth);
          item.text.split("\n").forEach((raw, index) => {
            const wrapped = wrapTextWithAnsi(raw, bodyWidth);
            wrapped.forEach((line, wrappedIndex) => {
              const lead = index === 0 && wrappedIndex === 0 ? prefix : " ".repeat(prefixWidth);
              out.push(truncateToWidth(`${lead}${theme.fg(color, line)}`, width));
            });
          });
        }
        cached = { width, revision, lines: out };
        return out;
      };

      const render = (width: number): string[] => {
        const w = Math.max(1, width);
        const lines: string[] = [];
        lines.push(theme.fg("accent", "─".repeat(w)));
        lines.push(
          truncateToWidth(
            `${theme.fg("accent", theme.bold("🔭 只读跟随"))} ${theme.fg("text", followed)} ${theme.fg("dim", "· 不持锁 / 不写盘")}`,
            w,
          ),
        );
        lines.push(truncateToWidth(theme.fg("muted", status), w));
        lines.push(theme.fg("dim", "─".repeat(w)));

        const body = transcript(w);
        const total = body.length;
        const maxScroll = Math.max(0, total - FOLLOW_LINES);
        if (scrollBack > maxScroll) scrollBack = maxScroll;
        const end = Math.max(0, total - scrollBack);
        const start = Math.max(0, end - FOLLOW_LINES);
        const view = body.slice(start, end);
        for (let i = view.length; i < FOLLOW_LINES; i += 1) lines.push("");
        lines.push(...view);

        lines.push(theme.fg("dim", "─".repeat(w)));
        const inputLines = editor.render(Math.max(1, w - 2));
        for (const line of inputLines) lines.push(` ${line}`);
        const hint = ownerPid
          ? "Enter 转发给对方 • PgUp/PgDn 翻看 • Esc 退出（只读，不写对方会话）"
          : "当前无人持有：只能看 • PgUp/PgDn 翻看 • Esc 退出";
        lines.push(truncateToWidth(theme.fg("dim", hint), w));
        return lines;
      };

      const handleInput = (data: string) => {
        if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
          finish();
          return;
        }
        if (matchesKey(data, Key.pageUp)) {
          scrollBack += Math.max(1, Math.floor(FOLLOW_LINES / 2));
          invalidate();
          tui.requestRender();
          return;
        }
        if (matchesKey(data, Key.pageDown)) {
          scrollBack = Math.max(0, scrollBack - Math.max(1, Math.floor(FOLLOW_LINES / 2)));
          invalidate();
          tui.requestRender();
          return;
        }
        if (matchesKey(data, Key.end)) {
          scrollBack = 0;
          invalidate();
          tui.requestRender();
          return;
        }
        editor.handleInput(data);
        invalidate();
        tui.requestRender();
      };

      return {
        render,
        handleInput,
        invalidate,
      };
    });
  }
}

function clock(): string {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")}`;
}
