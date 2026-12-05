#!/usr/bin/env node
// follow.mjs 自测：增量解析（含截断/半截行）、分支还原、渲染、mailbox 投递。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { activeBranch, readPresence, readSessionDelta, sendToMailbox, transcriptLines } from "../follow.mjs";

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

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-follow-test-"));
const sessionFile = path.join(root, "s.jsonl");

const header = { type: "session", version: 3, id: "sess-1", timestamp: "2026-12-05T00:00:00.000Z", cwd: root };
const entry = (id, parentId, message, timestamp = "2026-12-05T00:00:01.000Z") => ({
  type: "message",
  id,
  parentId,
  timestamp,
  message,
});
const user = (text, ts) => ({ role: "user", content: text, timestamp: Date.now() });
const assistant = (blocks, extra = {}) => ({ role: "assistant", content: blocks, timestamp: Date.now(), ...extra });

const lines = [
  header,
  entry("a1", null, user("你好，帮我看下这个 bug")),
  entry("a2", "a1", assistant([{ type: "text", text: "先看看日志。" }, { type: "toolCall", name: "read", arguments: { path: "src/a.ts" } }])),
  // 旁支：从 a2 长出一条（后面又回到主分支，所以它不是 leaf）
  entry("b1", "a2", user("另一个分支的消息")),
  entry("a3", "a2", { role: "toolResult", toolName: "read", content: [{ type: "text", text: "line1\nline2" }], isError: false, timestamp: Date.now() }),
  entry("a4", "a3", assistant([{ type: "text", text: "已经定位到问题。" }])),
];
fs.writeFileSync(sessionFile, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);

test("增量读取：全量解析 + 只吃完整行", () => {
  const first = readSessionDelta(sessionFile, null);
  assert.equal(first.reset, true);
  assert.equal(first.entries.length, lines.length);
  assert.equal(first.size, fs.statSync(sessionFile).size);

  // 追加半截行：不能被当成条目，size 也不能越过它
  const extra = JSON.stringify(entry("b2", "b1", user("半截")));
  fs.appendFileSync(sessionFile, extra.slice(0, 20));
  const second = readSessionDelta(sessionFile, first);
  assert.equal(second.entries.length, lines.length, "半截行不该被解析");
  assert.equal(second.size, first.size);

  // 补齐后能读到
  fs.appendFileSync(sessionFile, `${extra.slice(20)}\n`);
  const third = readSessionDelta(sessionFile, second);
  assert.equal(third.entries.length, lines.length + 1);
  assert.equal(third.entries.at(-1).id, "b2");
});

test("截断（compaction 原地重写）触发重扫", () => {
  const before = readSessionDelta(sessionFile, null);
  fs.writeFileSync(sessionFile, `${[header, entry("c1", null, user("重写后的会话"))].map((l) => JSON.stringify(l)).join("\n")}\n`);
  const after = readSessionDelta(sessionFile, before);
  assert.equal(after.reset, true);
  assert.equal(after.entries.length, 2);
  assert.equal(activeBranch(after.entries).at(-1).id, "c1");
  // 恢复成完整样本，供后面的用例使用
  fs.writeFileSync(sessionFile, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
});

test("分支还原：从最后一条回溯 parentId 链（不含旁支）", () => {
  const { entries } = readSessionDelta(sessionFile, null);
  const branch = activeBranch(entries);
  assert.deepEqual(
    branch.map((e) => e.id),
    ["a1", "a2", "a3", "a4"],
  );
});

test("渲染：用户/助手/工具调用可见，工具输出默认隐藏", () => {
  const { entries } = readSessionDelta(sessionFile, null);
  const items = transcriptLines(activeBranch(entries));
  const text = items.map((i) => i.text).join("\n");
  assert.match(text, /你好，帮我看下这个 bug/);
  assert.match(text, /先看看日志/);
  assert.match(text, /⏵ read\(/);
  assert.match(text, /已经定位到问题/);
  assert.ok(!text.includes("line2"), "toolResult 默认不展开");
  assert.ok(!text.includes("另一个分支的消息"), "旁支不渲染");
  assert.equal(items.filter((i) => i.style === "user").length, 1);
});

test("渲染：toolResults=true 时展开工具输出首行", () => {
  const { entries } = readSessionDelta(sessionFile, null);
  const items = transcriptLines(activeBranch(entries), { toolResults: true });
  const results = items.filter((i) => i.style === "result");
  assert.equal(results.length, 1);
  assert.match(results[0].text, /read: line1/);
  assert.ok(!results[0].text.includes("line2"));
});

test("渲染：compaction / branch_summary 有可见行", () => {
  const branch = [
    { type: "compaction", id: "z1", parentId: null, summary: "之前聊了很多\n细节", timestamp: "" },
    { type: "branch_summary", id: "z2", parentId: "z1", summary: "换了个方向", timestamp: "" },
  ];
  const items = transcriptLines(activeBranch(branch));
  assert.match(items[0].text, /上下文已压缩：之前聊了很多/);
  assert.match(items[1].text, /分支摘要：换了个方向/);
});

test("mailbox：没有名册时拒绝投递", () => {
  const mailboxDir = path.join(root, "mailbox");
  const res = sendToMailbox({ pid: process.pid, text: "hi", mailboxDir });
  assert.equal(res.ok, false);
  assert.match(res.reason, /没有 mailbox 名册/);
});

test("mailbox：心跳新则写入 inbox，文件名带时间戳", () => {
  const mailboxDir = path.join(root, "mailbox");
  fs.mkdirSync(path.join(mailboxDir, "presence"), { recursive: true });
  fs.writeFileSync(
    path.join(mailboxDir, "presence", `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, heartbeatAt: new Date().toISOString(), busy: false }),
  );
  assert.equal(readPresence(process.pid, mailboxDir)?.pid, process.pid);
  const res = sendToMailbox({ pid: process.pid, text: "  转一句话  ", from: "test", mailboxDir });
  assert.equal(res.ok, true, res.reason);
  const files = fs.readdirSync(path.join(mailboxDir, "inbox", String(process.pid)));
  assert.equal(files.length, 1);
  const payload = JSON.parse(fs.readFileSync(path.join(mailboxDir, "inbox", String(process.pid), files[0]), "utf8"));
  assert.equal(payload.text, "转一句话");
  assert.equal(payload.from, "test");
  assert.ok(payload.expiresAt, "默认带有效期");
});

test("mailbox：心跳过期/pid 已死时拒绝", () => {
  const mailboxDir = path.join(root, "mailbox2");
  fs.mkdirSync(path.join(mailboxDir, "presence"), { recursive: true });
  fs.writeFileSync(
    path.join(mailboxDir, "presence", `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, heartbeatAt: new Date(Date.now() - 10 * 60_000).toISOString() }),
  );
  const stale = sendToMailbox({ pid: process.pid, text: "x", mailboxDir });
  assert.equal(stale.ok, false);
  assert.match(stale.reason, /心跳已过期/);

  fs.writeFileSync(
    path.join(mailboxDir, "presence", "999999.json"),
    JSON.stringify({ pid: 999999, heartbeatAt: new Date().toISOString() }),
  );
  const dead = sendToMailbox({ pid: 999999, text: "x", mailboxDir });
  assert.equal(dead.ok, false);
  assert.match(dead.reason, /已经不在/);
});


// 契约 D1：sendToMailbox 的目录根与 pi-mailbox 同式（PI_MAILBOX_DIR > 旧别名 > home）。
// 之前这里只认 PI_MAILBOX_DIR，旧别名（pi-auto / wechat 的覆盖名）被静默忽略 ⇒ 投到没人轮询的目录。
const withMailboxEnv = (patch, fn) => {
  const keys = ["PI_MAILBOX_DIR", "PI_AUTO_MAILBOX_DIR", "PI_WECHAT_MAILBOX"];
  const saved = new Map(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, patch);
  try {
    return fn();
  } finally {
    for (const k of keys) {
      const v = saved.get(k);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
};

test("mailbox：没传 mailboxDir 时环境变量决定根（旧别名也算，PI_MAILBOX_DIR 优先）", () => {
  const dir = path.join(root, "mailbox-env");
  fs.mkdirSync(path.join(dir, "presence"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "presence", `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, heartbeatAt: new Date().toISOString(), busy: false }),
  );
  const viaAlias = withMailboxEnv({ PI_WECHAT_MAILBOX: dir }, () => sendToMailbox({ pid: process.pid, text: "走别名" }));
  assert.equal(viaAlias.ok, true, viaAlias.reason);
  assert.ok(viaAlias.file.startsWith(path.join(dir, "inbox", String(process.pid))), viaAlias.file);

  // 正式名设成空目录 ⇒ 别名不再被读（负向控制）
  const empty = path.join(root, "mailbox-empty");
  fs.mkdirSync(empty, { recursive: true });
  const shadowed = withMailboxEnv({ PI_MAILBOX_DIR: empty, PI_WECHAT_MAILBOX: dir }, () =>
    sendToMailbox({ pid: process.pid, text: "x" }),
  );
  assert.equal(shadowed.ok, false);
  assert.match(shadowed.reason, /没有 mailbox 名册/);
});

fs.rmSync(root, { recursive: true, force: true });
console.log(failures === 0 ? "FOLLOW: OK" : `FOLLOW: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
