# Changelog

## Unreleased

- 认领改为**原子发布**（2026-12-06 复核 p2-3）：`mkdir(<dir>.tmp.<pid>.<rand>)` → 写 `owner.json`
  → `rename(tmp, dir)`。旧写法 `mkdir(dir)` + 写 `owner.json` 是两步，并发 claimer 会读到
  「目录在、owner 缺失」→ 返回 `unknown`，而扩展对 `unknown` 是 fail-open ⇒ 微秒级双写窗口。
  现在目标位要么不存在（rename 成功），要么是一把完整锁（rename 失败 `EEXIST`/`ENOTEMPTY`）⇒
  输家拿到的是 `conflict`。`.tmp.*` 不以 `.lock` 结尾，`peek`/`pruneLocks` 不认，且发布完即清理。
  兜底：`owner.json` 缺失且目录 mtime > 60s 的历史残骸按已死回收（新鲜的仍 fail-open 报 `unknown`）。
- 回收的**放回路径**加目标位检查（复核 p2-4）：Linux 上 `rename` 到空目录会成功，ABA 场景会把
  别人刚 `mkdir` 的空锁目录顶掉（对端随后写 `owner.json` 就落进被还原的活锁）⇒ 目标位已存在时
  放弃还原、返回 `stolen`（`claim` 报 `unknown`，fail-open），活锁归档留在原地当惰性垃圾。
- 新增 `test/publish-race.test.mjs`（两个子进程 + barrier + 打在写 `owner.json` 上的延迟，5 轮
  断言恰好一个 `owned` 且输家是 `conflict` 而非 `unknown`）；`test/core.test.mjs` 新增新鲜/过期的
  「目录在、owner 缺失」两条、`.tmp.*` 不被 `peek`/`prune` 误认、放回路径 `stolen` 回归。
- `CORE_API_VERSION` 仍为 1，导出面不变。

- `claim()` 的**死锁回收改成 rename 抢占**（审计 §1.3）：`renameSync(dir, <dir>.reclaim.<pid>.<rand>)`
  同一把死锁只有一个进程能赢，赢家删归档后重新 `mkdir` 写 `owner.json`；输家（rename 失败）进下一轮，
  3 次上限与 fail-open 语义不变。rename 之后再复核归档里的 owner —— 若抢到的是别人刚建好的**活锁**
  （readOwner 与 rename 之间的 ABA 窗口）就原样放回，绝不删除。修掉「两个进程同时回收 ⇒ 双方都返回 owned」的窗口。
  `CORE_API_VERSION` 仍为 1，导出面与 `release`/`CLAIMED` 语义不变。
- 新增 `test/reclaim-race.test.mjs`：20 轮 × 两个子进程同时 claim 同一把已死锁，每轮断言恰好一个
  `owned`（另一侧 conflict/unknown）且盘上 owner.json 仍是赢家；阴性对照=活锁两侧都 conflict；
  另含 ABA 窗口回归（用一次性 `fs.renameSync` 钩子把活锁塞进那个窗口）。

## 0.7.1 — 2026-12-06

主题：**吸收 pi-session-fork 的重放逻辑，退役独立 `/fork-session`**。

- 新增 `lib/fork.mjs`：`forkSessionWithReplay(ctx, { leafId, carry, contentFor, deliverAs, notify })`
  从 `pi-session-fork` 0.1.0 原样搬入（JSDoc 契约与返回值不变：`{ok, cancelled?, reason?, error?, replayed?}`；
  单条重放失败不影响 fork，取消/异常不向外抛）。
- `extensions/session-lock.ts` 改为 `import { forkSessionWithReplay } from "../lib/fork.mjs"`；
  `/session-lock-fork`（含 `--auto`）行为不变。
- 去掉 `pi-session-fork` 依赖（及本地 `node_modules/pi-session-fork` 软链）；`files` 加入 `lib`。
- `test/fork.test.mjs` 改为注入假 `ctx.fork` 的单测（7 项，不起真实会话）；原端到端自动 fork
  用例移到 `test/auto-fork.test.mjs`（`npm test` 仍覆盖）。
- 独立 `/fork-session` 命令随 `pi-session-fork` 退役，等价能力用 pi 原生 `/clone`
  （`ctx.fork` position `"at"`）。
- e2e 用例（paseo/yield/takeover/ask/two-process）新增 `requirePi` 前置：缺 `pi` 或 `~/.pi/agent/sessions` 时退出 77 诚实 SKIP；`test/run.mjs` 把 77 记为 skipped 而非失败。
- 新增 `.github/workflows/ci.yml`（install + `npm test`）。


## 0.7.0 — 2026-12-06

主题：**只留锁 + 孤儿锁回收；只读跟随 / fork 拆成独立包**。

- 拆分：`follow.mjs` + 跟随浮层 + `bin/session-follow` 移到 **`pi-session-follow`**；
  fork + 重放移到 **`pi-session-fork`**。两者是可复用的库（`dependencies`），
  `pi-sub-view` 直接复用 follow 的读取面（`readSessionDelta` / `activeBranch`）。
  扩展保留 `/session-lock-follow`、`/session-lock-fork` 两个兼容命令，行为不变。
- 孤儿锁回收：
  - `pruneLocks()` / `maybePruneLocks()`：回收**能证明已死**的锁（boot 变化 / pid 消失 /
    starttime 对不上 / owner.json 残缺且 >60s / 会话文件已消失且 >10min）；跨主机与活进程不动。
    `session_start` 限频自动跑一次，新增 `/session-lock-gc` 手动入口。
  - `releaseClaimed({keepDir})`：按**本 module instance claim 过的目录**批量释放；
    `session_start` 释放上一会话残留（`/new`、`/resume`、fork、异常 reload），退出时全释放。
    这修掉了「同一进程换会话后旧锁一直挂着」的历史泄漏。
- `owner.sessionFile` 改存绝对路径（相对路径按 claim 时 cwd 规范化），诊断/prune 不再受读者 cwd 影响。
- `classify` / 冻结面语义不变；`CORE_API_VERSION` 仍为 1（新增导出为只增不改）。
- `test/core.test.mjs` 加 4 项：owner 绝对路径、releaseClaimed、pruneLocks 分类（阴性控制：
  活进程/跨主机/刚建的残缺锁不回收）、maybePrune 限频；`test/follow.test.mjs` 移到新包。

## 0.6.1 — 2026-12-05

主题：**只读跟随的页面被工具调用占满**（实机反馈：整屏都是 `⏵ bash({…})`，人和正文都看不见）。

- `follow.mjs` 新增导出 `collapseToolRuns(items, {limit})`：一段连续 `tool` 行超过 `limit`（默认 4）
  时折叠成「首条 + `… 省略 N 条工具调用（bash×9 read×3）` + 末条」，短段一条不折（阴性控制）。
- 跟随窗口：正文行数改成跟终端高度走（`rows - 9`，至少 6），不再固定 22 行；
  `PI_SESSION_LOCK_FOLLOW_LINES` 仍可硬钉。工具调用行固定占一行（不再按宽度折成 2–3 行）。
- 新增 `PI_SESSION_LOCK_FOLLOW_TOOL_RUN`（默认 4，0 = 不折叠）。
- `test/follow.test.mjs` 增「折叠」一项（含超限/未超限/名字统计三组断言）。
- 相关（另一仓）：`pi-hub` 改成与 paseo 同一套**按轮持锁**（`agent_settled` 释放、写命令前重认领、
  只读命令不抢锁），空闲的 hub 不再占着会话；本插件只跟着文档与 `idleYield` 语义对齐，代码未改。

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
