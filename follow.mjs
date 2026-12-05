/**
 * 只读跟随（read-only follow）—— 渲染另一个进程正在写的会话，但不持有会话、不写会话文件。
 *
 * 为什么单独一份实现：
 *   pi 没有「只读 attach」模式：任何进程打开同一个 .jsonl 都会在启动/切换时写元数据，
 *   compaction 还会整文件重写（上游 #8300）。所以跟随只能**旁观文件**，不能 resume 它。
 *   本文件只做纯读取：增量解析 JSONL → 还原当前分支 → 渲染成可显示的逻辑行。
 *   输入不经过本进程：由调用方写 pi-mailbox 的 inbox（`sendToMailbox`），
 *   交给持有会话的那个 pi 进程用 sendUserMessage(followUp) 注入。
 *
 * 边界（实测）：
 *   - 会话文件是 append-only，但 compaction 用 truncate 原地重写 ⇒ 必须按 (ino,size) 判重扫。
 *   - 只吃完整行：最后一行没有换行符时留到下次再拼，避免把半截 JSON 当条目。
 *   - 只渲染当前分支（最后一条的 parentId 链），不渲染旁支；不还原 compaction 投影。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** 名册心跳超过这个时间视为僵尸（与 mailbox-send 的默认 --stale 一致）。 */
export const PRESENCE_STALE_MS = 90_000;

/**
 * 增量读取会话文件。
 * @param {string} sessionFile
 * @param {{ino?:number,size?:number,entries?:any[]}|null} prev 上次读到的状态
 * @returns {{entries:any[], size:number, ino:number, mtimeMs:number, reset:boolean}}
 */
export function readSessionDelta(sessionFile, prev = null) {
  let stat;
  try {
    stat = fs.statSync(sessionFile);
  } catch {
    return { entries: prev?.entries ?? [], size: prev?.size ?? 0, ino: prev?.ino ?? 0, mtimeMs: 0, reset: false };
  }
  const ino = Number(stat.ino);
  const reset = !prev || prev.ino !== ino || stat.size < (prev.size ?? 0);
  const from = reset ? 0 : prev.size ?? 0;
  if (!reset && stat.size === from) {
    return { entries: prev.entries ?? [], size: from, ino, mtimeMs: stat.mtimeMs, reset: false };
  }

  let chunk = "";
  try {
    const fd = fs.openSync(sessionFile, "r");
    try {
      const length = stat.size - from;
      const buf = Buffer.alloc(length);
      const read = fs.readSync(fd, buf, 0, length, from);
      chunk = buf.subarray(0, read).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { entries: prev?.entries ?? [], size: prev?.size ?? 0, ino, mtimeMs: stat.mtimeMs, reset: false };
  }

  // 只吃完整行；末尾没有换行的那截留到下一轮（从它的起点继续读）。
  const lastNewline = chunk.lastIndexOf("\n");
  const complete = lastNewline === -1 ? "" : chunk.slice(0, lastNewline + 1);
  const consumed = Buffer.byteLength(complete, "utf8");
  const parsed = reset ? [] : [...(prev.entries ?? [])];
  for (const line of complete.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      parsed.push(JSON.parse(trimmed));
    } catch {
      /* 半截/损坏的行直接跳过：跟随不能因为一条坏行停摆 */
    }
  }
  return { entries: parsed, size: from + consumed, ino, mtimeMs: stat.mtimeMs, reset };
}

/**
 * 当前分支：最后一条条目的 parentId 链（文件是 append-only，最后一条就是当前 leaf）。
 * 头部的 session 行没有 id，不参与。
 */
export function activeBranch(entries) {
  const byId = new Map();
  for (const entry of entries) {
    if (entry && typeof entry.id === "string") byId.set(entry.id, entry);
  }
  let leaf = null;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry && typeof entry.id === "string" && entry.type !== "session") {
      leaf = entry;
      break;
    }
  }
  const chain = [];
  const seen = new Set();
  while (leaf && !seen.has(leaf.id)) {
    seen.add(leaf.id);
    chain.push(leaf);
    leaf = leaf.parentId ? byId.get(leaf.parentId) ?? null : null;
  }
  return chain.reverse();
}

function contentToText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text") parts.push(String(block.text ?? ""));
    else if (block.type === "image") parts.push("[image]");
  }
  return parts.join("\n");
}

function compactArgs(args) {
  if (args === undefined || args === null) return "";
  let text;
  try {
    text = typeof args === "string" ? args : JSON.stringify(args);
  } catch {
    text = String(args);
  }
  text = text.replace(/\s+/g, " ").trim();
  return text.length > 100 ? `${text.slice(0, 97)}…` : text;
}

/**
 * 把分支渲染成逻辑行（不按宽度折行，也不带 ANSI；折行/上色由 UI 层做）。
 * @param {any[]} branch
 * @param {{maxEntries?:number, toolResults?:boolean, maxCharsPerEntry?:number}} [opts]
 * @returns {{style:"user"|"assistant"|"tool"|"result"|"meta"|"system", text:string}[]}
 */
export function transcriptLines(branch, opts = {}) {
  const maxEntries = opts.maxEntries ?? 400;
  const toolResults = opts.toolResults ?? false;
  const maxChars = opts.maxCharsPerEntry ?? 4000;
  const slice = branch.slice(-maxEntries);
  const out = [];

  const push = (style, text) => {
    let body = String(text ?? "").trimEnd();
    if (!body) return;
    if (body.length > maxChars) body = `${body.slice(0, maxChars)}\n…（截断，共 ${body.length} 字符）`;
    out.push({ style, text: body });
  };

  for (const entry of slice) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "compaction") {
      push("meta", `⟳ 上下文已压缩：${firstLine(entry.summary)}`);
      continue;
    }
    if (entry.type === "branch_summary") {
      push("meta", `↩ 分支摘要：${firstLine(entry.summary)}`);
      continue;
    }
    if (entry.type === "custom_message") {
      if (entry.display === false) continue;
      push("system", contentToText(entry.content));
      continue;
    }
    if (entry.type !== "message" || !entry.message) continue;
    const message = entry.message;
    const role = message.role;

    if (role === "user") {
      push("user", contentToText(message.content));
      continue;
    }
    if (role === "assistant") {
      const blocks = Array.isArray(message.content) ? message.content : [];
      const texts = [];
      for (const block of blocks) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "text") texts.push(String(block.text ?? ""));
        else if (block.type === "toolCall") {
          if (texts.length) {
            push("assistant", texts.join("\n"));
            texts.length = 0;
          }
          push("tool", `⏵ ${block.name}(${compactArgs(block.arguments)})`);
        }
      }
      if (texts.length) push("assistant", texts.join("\n"));
      if (message.stopReason === "error") push("meta", `⚠ 上一轮以错误结束：${message.errorMessage ?? "unknown"}`);
      continue;
    }
    if (role === "toolResult") {
      if (!toolResults) continue;
      const text = contentToText(message.content) || (message.isError ? "（工具报错）" : "（无输出）");
      push("result", `⎿ ${message.toolName ?? "tool"}: ${firstLine(text)}`);
      continue;
    }
    if (role === "bashExecution") {
      if (!toolResults) continue;
      push("tool", `$ ${message.command ?? ""}`);
      push("result", firstLine(message.output ?? ""));
      continue;
    }
    if (role === "custom") {
      if (message.display === false) continue;
      push("system", contentToText(message.content));
      continue;
    }
    if (role === "branchSummary") {
      push("meta", `↩ 分支摘要：${firstLine(message.summary)}`);
      continue;
    }
    if (role === "compactionSummary") {
      push("meta", `⟳ 上下文已压缩：${firstLine(message.summary)}`);
      continue;
    }
    if (role === "system") continue; // 系统提示不给人看
    // 未知自定义角色：尽力而为，别把窗口搞挂
    const fallback = contentToText(message.content);
    if (fallback) push("system", fallback);
  }
  return out;
}

function firstLine(text) {
  const line = String(text ?? "").trim().split("\n")[0] ?? "";
  return line.length > 160 ? `${line.slice(0, 157)}…` : line;
}

/** 读 pi-mailbox 名册（只读）。 */
export function readPresence(pid, mailboxDir = process.env.PI_MAILBOX_DIR ?? path.join(os.homedir(), ".pi", "agent", "mailbox")) {
  if (!Number.isFinite(pid)) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(mailboxDir, "presence", `${pid}.json`), "utf8"));
  } catch {
    return null;
  }
}

/**
 * 把一句话投给持有会话的 pi 进程（等同用户在他那边敲一句）。
 * 只写 mailbox 的 inbox 文件，不碰会话文件。
 * @param {{pid:number, text:string, from?:string, ttlMs?:number, mailboxDir?:string, now?:number}} opts
 * @returns {{ok:boolean, reason:string, file?:string}}
 */
export function sendToMailbox(opts) {
  const pid = opts.pid;
  const text = String(opts.text ?? "").trim();
  if (!Number.isFinite(pid)) return { ok: false, reason: "没有持有者 pid" };
  if (!text) return { ok: false, reason: "空消息" };
  const mailboxDir = opts.mailboxDir ?? process.env.PI_MAILBOX_DIR ?? path.join(os.homedir(), ".pi", "agent", "mailbox");
  const presence = readPresence(pid, mailboxDir);
  if (!presence) return { ok: false, reason: `pid ${pid} 没有 mailbox 名册（可能不是交互会话）` };
  const now = opts.now ?? Date.now();
  const beat = Date.parse(presence.heartbeatAt ?? "");
  if (!Number.isFinite(beat) || now - beat > PRESENCE_STALE_MS) {
    return { ok: false, reason: `pid ${pid} 的名册心跳已过期（进程可能已经不在）` };
  }
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code !== "EPERM") return { ok: false, reason: `pid ${pid} 已经不在` };
  }
  const inboxDir = path.join(mailboxDir, "inbox", String(pid));
  try {
    fs.mkdirSync(inboxDir, { recursive: true });
    const file = path.join(inboxDir, `${now}-${Math.random().toString(36).slice(2, 8)}.json`);
    fs.writeFileSync(
      file,
      `${JSON.stringify({
        text,
        from: opts.from ?? "session-follow",
        ts: new Date(now).toISOString(),
        expiresAt: new Date(now + (opts.ttlMs ?? 3600_000)).toISOString(),
      })}\n`,
      { mode: 0o600 },
    );
    return { ok: true, reason: "已投递", file };
  } catch (error) {
    return { ok: false, reason: `写入信箱失败：${String(error)}` };
  }
}
