# Changelog

## 0.6.0 — 2026-12-05

- 新增导出 `CORE_API_VERSION = 1`：给 pi-hub 等进程外消费者的兼容契约（README 列为冻结面）。
- 新增导出 `mailboxRoot(env)`（`core.mjs`）：信箱根的解析口径与 pi-mailbox 的 `mailboxRoot()` 同式 ——
  `PI_MAILBOX_DIR` > 旧名 `PI_AUTO_MAILBOX_DIR` / `PI_WECHAT_MAILBOX` > `<home>/.pi/agent/mailbox`。
  `core.mjs:readPresence` / `describeActivity` 与 `follow.mjs:readPresence` / `sendToMailbox` 都改走它，
  不再各写一份 `PI_MAILBOX_DIR ?? home`（旧别名此前被静默忽略）。默认仍不跟 `PI_CODING_AGENT_DIR`。
  取值里的 `~/…` 前缀也会展开（与 `bin/mailbox-send` 的 `os.path.expanduser` 同式，`~user` 不支持），
  否则 `PI_MAILBOX_DIR=~/mbox` 在本仓是字面量 `<cwd>/~/mbox`，读不到 pi-mailbox 写的名册。

## 0.5.0 — 2026-12-05

冲突处理从「拦输入」改成「把选择权交给发起方」，并新增只读跟随通道。语义上这是一次**削弱**：
锁不再把人挡在会话外面。

- `PI_SESSION_LOCK_CONFLICT=ask`（新默认）：被占用的会话进入时弹窗二选一 ——
  **Fork 一份新会话**（`ctx.fork` 复制当前分支，header 记 `parentSession`，被拦消息重放）
  或 **只读跟随**（不持锁/不写盘，TUI 打开跟随窗口，输入经 pi-mailbox 转给持有者）。
  `fork` / `follow` / `block` 可跳过询问；无人应答（自动化会话、`print`/`json`）退回 0.3.x 的
  「请求让锁 → 必要时自动 fork」流程。
- 新增只读跟随：`pi-session-follow <session-id|session-file>`、`/session-lock-follow`，
  以及 `follow.mjs` 的增量解析（按 `(ino,size)` 判重扫，只吃完整行，只渲染当前分支）。
- 新增 `bin/session-follow`（`package.json` 的 `bin`），`files`/`exports` 同步补齐。
- `core.mjs` 增加让锁请求（`requestYield` / `readYieldRequest` / `clearYieldRequest`）
  与 `describeActivity()`（读 pi-mailbox 名册判忙闲），paseo 托管进程改按轮持锁。
- 补 `npm test`（8 个测试文件：core / paseo / yield / takeover / ask / fork / follow / two-process）。

## 0.3.1 — 2026-12-03

- 锁 owner 记录 `host` + `bootId` + `startTicks`，只有能证明是「同一台机器上另一个活进程」
  才判冲突；跨主机 / 读取失败一律 fail-open。已证死的锁自动回收（PID 复用靠 startTicks 识别）。

## 0.3.0

- `core.mjs` 抽成 pi 扩展与进程外服务（pi-hub）共用的一份实现；`claim({writerPid})` 支持
  代管子进程的服务。
