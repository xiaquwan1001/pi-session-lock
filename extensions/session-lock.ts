/**
 * session-lock（pi 侧适配层）—— 逻辑全在 ../core.mjs，与进程外调用方共用一份实现。
 *
 * 这里只做：把 pi 的 extension 钩子接到 core 的 claim/peek/release 上。
 * 策略保持原样：不阻止启动、只拦人的动作（input / user_bash）、能证明冲突才拦、
 * 说不清就 fail-open、/session-lock 可查、/session-lock-release 只回收已证死的锁。
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { claim, classify, enabled, lockDirFor, readOwner, release } from "../core.mjs";

type Held = { dir: string | null; conflict: string | null; unknown: string | null };

export default function sessionLock(pi: ExtensionAPI) {
  let held: Held = { dir: null, conflict: null, unknown: null };

  const warn = (ctx: ExtensionContext, message: string, level: "info" | "warning" | "error") => {
    try {
      ctx.ui.notify(message, level);
    } catch {
      /* notify 不是关键路径 */
    }
  };

  const take = (file: string): Held => {
    const result = claim(file);
    if (result.state === "conflict") {
      return { dir: result.dir ?? null, conflict: result.warning ?? "会话被另一活进程占用", unknown: null };
    }
    if (result.state === "unknown") {
      return { dir: result.dir ?? null, conflict: null, unknown: result.reason };
    }
    return { dir: result.dir ?? null, conflict: null, unknown: null };
  };

  pi.on("session_start", (_event, ctx) => {
    if (!enabled()) return;
    const file = ctx.sessionManager.getSessionFile();
    if (!file) return; // --no-session / ephemeral
    held = take(file);
    if (held.conflict) warn(ctx, `🔒 ${held.conflict}。已拦输入：先退出那个进程，或 /clone 一份新的再继续。`, "error");
    else if (held.unknown) warn(ctx, `🔒 会话锁无法判定（${held.unknown}）：本会话仍可用，但并发保护未生效。`, "warning");
  });

  // 只拦人的输入（TUI 打字 / RPC / 手机端 / steer 都经这里）。扩展命令在 input 之前处理，故 /session-lock 仍可用。
  pi.on("input", (_event, ctx) => {
    if (!held.conflict) return;
    warn(ctx, `🔒 输入已拦：${held.conflict}`, "error");
    return { action: "handled" };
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
      held = take(file);
      warn(ctx, `🔒 已回收并重新认领：${held.dir}`, "info");
    },
  });
}