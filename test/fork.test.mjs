#!/usr/bin/env node
// forkSessionWithReplay 单测（lib/fork.mjs）：注入假 ctx.fork，不起真实会话。
// 覆盖：正常 fork / 带 carry 重放 / 单条重放失败仍 ok / cancelled / ctx.fork 抛异常。
import assert from "node:assert/strict";
import { test } from "node:test";
import { forkSessionWithReplay } from "../lib/fork.mjs";

/**
 * 假 ctx：记录 ctx.fork(leafId, {position, withSession}) 调用；
 * 正常路径下先把 fresh 交给 withSession，再返回 {cancelled}。
 * `sendUserMessage` 对 failOn 里的文本抛错，用来验「单条失败不影响 fork」。
 */
const fakeCtx = ({ cancelled = false, throwError = null, failOn = [] } = {}) => {
  const calls = { fork: [], sent: [], notifies: [] };
  const ctx = {
    calls,
    async fork(leafId, opts) {
      calls.fork.push({ leafId, position: opts.position });
      if (throwError) throw throwError;
      if (cancelled) return { cancelled: true };
      const fresh = {
        ui: {
          notify: (text) => calls.notifies.push(text),
        },
        async sendUserMessage(content, options) {
          const text =
            typeof content === "string"
              ? content
              : Array.isArray(content)
                ? content.find((part) => part?.type === "text")?.text
                : undefined;
          if (failOn.includes(text)) throw new Error(`send failed: ${text}`);
          calls.sent.push({ content, options });
        },
      };
      await opts.withSession(fresh);
      return { cancelled: false };
    },
  };
  return ctx;
};

test("没有 leaf：不调用 ctx.fork，返回 no-leaf", async () => {
  const ctx = fakeCtx();
  const result = await forkSessionWithReplay(ctx, { leafId: null });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "no-leaf");
  assert.equal(result.replayed, undefined);
  assert.deepEqual(ctx.calls.fork, []);
});

test("正常 fork：position=at 复制该 leaf，无重放也不提示", async () => {
  const ctx = fakeCtx();
  const result = await forkSessionWithReplay(ctx, { leafId: "leaf-1" });
  assert.deepEqual(result, { ok: true, replayed: 0 });
  assert.deepEqual(ctx.calls.fork, [{ leafId: "leaf-1", position: "at" }]);
  assert.deepEqual(ctx.calls.sent, []);
  assert.deepEqual(ctx.calls.notifies, []);
});

test("带 carry：按到达顺序以 followUp 重放，图片拼在文本后，并提示条数", async () => {
  const ctx = fakeCtx();
  const result = await forkSessionWithReplay(ctx, {
    leafId: "leaf-2",
    carry: [
      { text: "第一句", images: [] },
      { text: "第二句", images: [{ type: "image", data: "x" }] },
    ],
  });
  assert.deepEqual(result, { ok: true, replayed: 2 });
  assert.equal(ctx.calls.sent.length, 2);
  assert.equal(ctx.calls.sent[0].content, "第一句");
  assert.deepEqual(ctx.calls.sent[1].content, [
    { type: "text", text: "第二句" },
    { type: "image", data: "x" },
  ]);
  assert.ok(ctx.calls.sent.every((entry) => entry.options.deliverAs === "followUp"));
  assert.deepEqual(ctx.calls.notifies, ["🔀 已把 2 条被拦下的消息重放到新会话。"]);
});

test("deliverAs / contentFor / notify 可由调用方覆盖", async () => {
  const ctx = fakeCtx();
  const result = await forkSessionWithReplay(ctx, {
    leafId: "leaf-3",
    carry: [{ text: "hi" }],
    contentFor: (item) => ({ wrapped: item.text }),
    deliverAs: "steer",
    notify: false,
  });
  assert.deepEqual(result, { ok: true, replayed: 1 });
  assert.deepEqual(ctx.calls.sent[0].content, { wrapped: "hi" });
  assert.equal(ctx.calls.sent[0].options.deliverAs, "steer");
  assert.deepEqual(ctx.calls.notifies, []);
});

test("单条重放失败：fork 仍 ok，replayed 只计成功条数", async () => {
  const ctx = fakeCtx({ failOn: ["第二句"] });
  const result = await forkSessionWithReplay(ctx, {
    leafId: "leaf-4",
    carry: [{ text: "第一句" }, { text: "第二句" }, { text: "第三句" }],
  });
  assert.deepEqual(result, { ok: true, replayed: 2 });
  assert.deepEqual(
    ctx.calls.sent.map((entry) => entry.content),
    ["第一句", "第三句"],
  );
  assert.deepEqual(ctx.calls.notifies, ["🔀 已把 2 条被拦下的消息重放到新会话。"]);
});

test("cancelled：返回结构化 cancelled，不当异常，也不重放", async () => {
  const ctx = fakeCtx({ cancelled: true });
  const result = await forkSessionWithReplay(ctx, { leafId: "leaf-5", carry: [{ text: "a" }] });
  assert.deepEqual(result, { ok: false, cancelled: true, reason: "cancelled", replayed: 0 });
  assert.deepEqual(ctx.calls.sent, []);
});

test("ctx.fork 抛异常：返回结构化 error，不向外抛", async () => {
  const ctx = fakeCtx({ throwError: new Error("boom") });
  const result = await forkSessionWithReplay(ctx, { leafId: "leaf-6" });
  assert.deepEqual(result, { ok: false, error: "boom", reason: "exception", replayed: 0 });
});
