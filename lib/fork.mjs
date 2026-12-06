/**
 * 「从当前 leaf 复制一份新会话继续」的实现（pi 扩展 ctx.fork 的薄封装）。
 *
 * 2026-12-06 从 `pi-session-fork` 0.1.0（已退役）并入：fork 是**会话复制**能力，
 * 与「谁持有会话锁」无关；但唯一在用的调用方就是本包的冲突处理
 * （`/session-lock-fork`，含 `--auto`），独立 `/fork-session` 命令由 pi 原生 `/clone`
 * （`ctx.fork` position `"at"`）覆盖，所以不再单独成包。
 *
 * 只做一件事：复制当前分支（header 记 parentSession），把调用方交来的消息
 * 在 `withSession` 里逐条重放到新会话。取消/失败时返回结构化结果，不吞异常。
 */

/**
 * @param {any} ctx                pi ExtensionContext（命令上下文才有 ctx.fork）
 * @param {object} opts
 * @param {string} opts.leafId     要复制的 leaf（一般是 ctx.sessionManager.getLeafId()）
 * @param {{text:string, images?:unknown[]}[]} [opts.carry]  被拦下待重放的消息
 * @param {(item:any)=>unknown} [opts.contentFor]  消息 → pi 内容（默认文本 + 图片）
 * @param {"followUp"|"steer"} [opts.deliverAs="followUp"]  重放投递方式
 * @param {boolean} [opts.notify=true]  重放后在新会话里提示条数
 * @returns {Promise<{ok:boolean, cancelled?:boolean, reason?:string, error?:string, replayed?:number}>}
 */
export async function forkSessionWithReplay(ctx, opts = {}) {
  const leafId = opts.leafId;
  if (!leafId) return { ok: false, reason: "no-leaf" };
  const carry = Array.isArray(opts.carry) ? opts.carry : [];
  const contentFor =
    opts.contentFor ??
    ((item) => (item.images?.length ? [{ type: "text", text: item.text }, ...item.images] : item.text));
  const deliverAs = opts.deliverAs ?? "followUp";
  const notify = opts.notify ?? true;
  let replayed = 0;
  try {
    const result = await ctx.fork(leafId, {
      position: "at",
      withSession: async (fresh) => {
        for (const item of carry) {
          try {
            await fresh.sendUserMessage(contentFor(item), { deliverAs });
            replayed += 1;
          } catch {
            /* 单条失败不影响 fork 本身 */
          }
        }
        if (replayed && notify) {
          try {
            fresh.ui.notify(`🔀 已把 ${replayed} 条被拦下的消息重放到新会话。`, "info");
          } catch {
            /* notify 不是关键路径 */
          }
        }
      },
    });
    if (result?.cancelled) return { ok: false, cancelled: true, reason: "cancelled", replayed };
    return { ok: true, replayed };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), reason: "exception", replayed };
  }
}
