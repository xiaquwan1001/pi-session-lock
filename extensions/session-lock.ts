/**
 * session-lock（pi 侧适配层）—— 逻辑全在 ../core.mjs，与进程外调用方共用一份实现。
 *
 * 这里只做：把 pi 的 extension 钩子接到 core 的 claim/peek/release 上。
 * 策略保持原样：不阻止启动、只拦人的动作（input / user_bash）、能证明冲突才拦、
 * 说不清就 fail-open、/session-lock 可查、/session-lock-release 只回收已证死的锁。
 *
 * paseo 兼容（2026-12-04 实测）：
 *   paseo daemon 给每个 agent 常驻一个 pi 子进程（`input` 走 source=rpc，空闲时进程也活着），
 *   所以「session_start 就认领」会让空转的 paseo agent 永久占住会话，TUI 里 /resume 直接报
 *   「另一个活进程正在用这个会话」。改成**按轮持锁**：
 *     session_start 不认领 → input / agent_start 认领 → agent_settled 立刻释放。
 *   锁只在真正写盘的窗口内存在，空闲的 paseo agent 什么都不占。
 *
 *   反方向（TUI 窗口空转持锁、paseo 要接着聊）：要锁的一方写 yield-request.json，
 *   持有者空闲时看到一个活着且未过期的请求就让锁；paseo 侧被拦下的那条消息会在
 *   拿到锁之后重放（60 秒窗口），做到「手机上发一句，桌面上那个窗口自动让位」。
 */
import fs from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  claim,
  classify,
  clearYieldRequest,
  enabled,
  lockDirFor,
  paseoManaged,
  readOwner,
  readYieldRequest,
  release,
  requestYield,
} from "../core.mjs";

const PASEO = paseoManaged();
const PASEO_SOURCE = PASEO?.label ?? "pi-session-lock";
const YIELD_POLL_MS = 15_000; // 持锁方多久看一次让锁请求
const YIELD_RETRY_MS = 3_000; // 请求方多久重试一次认领
const REPLAY_WINDOW_MS = 60_000; // 重试多久还没拿到锁就放弃并提示重发
const DEBUG = process.env.PI_SESSION_LOCK_DEBUG === "1"; // 兼容排障用：事件流水落一个文件
const DEBUG_LOG = process.env.PI_SESSION_LOCK_DEBUG_LOG ?? "/tmp/pi-session-lock-debug.log";

type Held = { dir: string | null; conflict: string | null; unknown: string | null };

export default function sessionLock(pi: ExtensionAPI) {
  let held: Held = { dir: null, conflict: null, unknown: null };
  let sessionFile: string | null = null;
  let lastCtx: ExtensionContext | null = null;
  let replaying = false;
  let pending: { text: string; images: unknown[]; deadline: number } | null = null;
  let yieldTimer: ReturnType<typeof setInterval> | null = null;
  let retryTimer: ReturnType<typeof setInterval> | null = null;

  const warn = (ctx: ExtensionContext, message: string, level: "info" | "warning" | "error") => {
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
        `${new Date().toISOString()} pid=${process.pid} paseo=${PASEO_SOURCE} held=${held.dir ? "dir" : held.conflict ? "conflict" : "-"} file=${sessionFile ?? "null"} ${tag} ${detail}\n`,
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

  /** paseo 被拦下的消息：反复重试认领，拿到锁就重放这条消息。 */
  const startReplay = () => {
    if (retryTimer) return;
    retryTimer = setInterval(() => {
      if (!pending) return stopRetry();
      if (!sessionFile || !lastCtx) return;
      held = take(sessionFile);
      dbg("retry", `owned=${Boolean(held.dir && !held.conflict)}`);
      if (held.conflict) {
        // 还没轮到我们：把请求续上（TTL 2 分钟），别让持有者错过窗口
        if (held.dir) requestYield(held.dir, { source: PASEO_SOURCE, sessionFile });
      } else if (held.dir) {
        clearYieldRequest(held.dir);
        const { text, images } = pending;
        pending = null;
        stopRetry();
        replaying = true;
        const content = images.length ? [{ type: "text", text }, ...images] : text;
        Promise.resolve()
          .then(() => pi.sendUserMessage(content as never /* 文本或 text+image 数组 */))
          .catch(() => {})
          .finally(() => {
            replaying = false;
          });
        return;
      }
      if (Date.now() > (pending?.deadline ?? 0)) {
        pending = null;
        stopRetry();
        if (lastCtx) warn(lastCtx, "🔒 等锁超时，这条消息没送达：先在占用方收尾，或关掉那个进程后重发。", "error");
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
    warn(lastCtx, `🔒 会话已让给 ${request.source ?? "另一个进程"}（pid ${request.pid}）：本窗口再输入会重新认领，对方占着就会被拦。`, "info");
  };

  pi.on("session_start", (event, ctx) => {
    lastCtx = ctx;
    sessionFile = ctx.sessionManager.getSessionFile() ?? null;
    held = { dir: null, conflict: null, unknown: null };
    dbg("session_start", `reason=${event.reason}`);
    if (!enabled() || !sessionFile) return;
    if (PASEO) return; // paseo 托管：按轮持锁，空闲不占（见文件头）
    claimNow(ctx);
    if (held.conflict) warn(ctx, `🔒 ${held.conflict}。已拦输入：先退出那个进程，或 /clone 一份新的再继续。`, "error");
    else if (held.unknown) warn(ctx, `🔒 会话锁无法判定（${held.unknown}）：本会话仍可用，但并发保护未生效。`, "warning");
    yieldTimer = setInterval(pollYield, YIELD_POLL_MS);
    yieldTimer.unref?.();
  });

  // 只拦人的输入（TUI 打字 / RPC / 手机端 / steer 都经这里）。扩展命令在 input 之前处理，故 /session-lock 仍可用。
  pi.on("input", (event, ctx) => {
    lastCtx = ctx;
    if (!enabled() || replaying) return;
    dbg("input", `source=${event.source}`);
    // 空闲时没持锁（paseo 按轮持锁 / 自己刚才让过锁），或者上次判冲突而对方可能已经走了：
    // 现在真的要写了，重新认领一次（对方还活着就还是 conflict）。
    if (!held.dir || held.conflict) {
      claimNow(ctx);
      if (held.unknown) warn(ctx, `🔒 会话锁无法判定（${held.unknown}）：本会话仍可用，但并发保护未生效。`, "warning");
    }
    if (!held.conflict) return;

    if (PASEO && held.dir) {
      // paseo 侧：请求对方让锁，并把这条消息挂起，拿到锁后重放
      requestYield(held.dir, { source: PASEO_SOURCE, sessionFile });
      pending = { text: event.text, images: event.images ?? [], deadline: Date.now() + REPLAY_WINDOW_MS };
      startReplay();
      warn(ctx, `🔒 输入已拦：${held.conflict}。已请求对方让锁，拿到后自动重放这条消息（60 秒内）。`, "error");
    } else {
      warn(ctx, `🔒 输入已拦：${held.conflict}`, "error");
    }
    return { action: "handled" };
  });

  // paseo 侧的兜底：非 input 触发的 run（定时续轮、extension 发消息）也要先拿到锁
  pi.on("agent_start", (_event, ctx) => {
    lastCtx = ctx;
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

  // 切到别人的会话前先看一眼（不让 /resume 撞上活进程）。拿不到就放行。
  pi.on("session_before_switch", (event, ctx) => {
    if (!enabled() || event.reason !== "resume" || !event.targetSessionFile) return;
    const probe = claim(event.targetSessionFile);
    if (probe.ok && probe.dir && probe.dir !== held.dir) {
      // 只是探测：别把目标会话的锁留着（当前会话的锁不动）
      release(probe.dir);
      return;
    }
    if (probe.state === "conflict") {
      warn(ctx, `🔒 不能 resume：${probe.warning ?? probe.reason}`, "error");
      return { cancel: true };
    }
  });

  pi.on("session_shutdown", () => {
    stopRetry();
    if (yieldTimer) clearInterval(yieldTimer);
    yieldTimer = null;
    pending = null;
    release(held.dir);
    held = { dir: null, conflict: null, unknown: null };
  });

  pi.registerCommand("session-lock", {
    description: "查看当前会话锁状态",
    handler: async (_args, ctx) => {
      const file = ctx.sessionManager.getSessionFile();
      const describe = () => {
        if (!file) return "no session file (ephemeral session)";
        if (!enabled()) return `disabled (PI_SESSION_LOCK=off)\n${lockDirFor(file)}`;
        if (held.conflict) return `conflict: ${held.conflict}\n${held.dir}`;
        if (held.unknown) return `unknown: ${held.unknown}\n${held.dir}`;
        if (held.dir) return `owned by this process (pid ${process.pid})\n${held.dir}`;
        if (PASEO) return `paseo-managed (${PASEO.label}): 空闲不持锁，输入时认领\n${lockDirFor(file)}`;
        return "no lock (ephemeral session)";
      };
      warn(ctx, `🔒 ${describe()}`, held.conflict ? "error" : "info");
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
}
