# pi-session-lock

单会话单写者（advisory）。pi 的 `SessionManager` 没有并发保护：两个进程共写同一个
`~/.pi/agent/sessions/**/*.jsonl` 会各按内存里的旧 leafId 追加，长出一棵两叉树；
compaction 的整文件重写还会抹掉对方条目（上游 `#8300`）。

**2026-12-05 起语义削弱**：锁不再把人挡在会话外面。进入一个被占用的会话时，
发起方会看到一个询问弹窗，二选一：

1. **Fork 一份新会话继续** —— 当前分支完整复制（header 带 `parentSession`），原会话不动；
2. **只读跟随** —— 不持锁、不写对方会话；TUI 里直接打开跟随窗口，输入经 pi-mailbox 转给对方。

没人回答弹窗（自动化会话、`print`/`json` 模式）时退回老的「请求让锁 → 必要时自动 fork」。

![session-lock](docs/demo.png)

*实机截图：`/session-lock` —— 当前持有者（pid）与锁文件路径。*

本插件提供**一份**实现（`core.mjs`），三个消费者共用：

| 消费者 | 怎么用 |
|---|---|
| pi 扩展 `extensions/session-lock.ts` | `session_start` 认领（paseo 托管则推迟到 `input`）；冲突时请求让锁 → 等待 → 必要时自动 fork；空闲时响应让锁请求；`/session-lock`、`/session-lock-release`、`/session-lock-fork`、`/session-lock-follow` |
| 只读跟随 `bin/session-follow` + `follow.mjs` | 不持锁、不写会话文件地渲染对方当前分支；输入经 pi-mailbox 投给持有者 |
| 进程外服务（如 `~/pi-hub-suite/pi-hub`） | `import { claim, peek, release, waitForRelease, describeActivity } from "…/pi-session-lock/core.mjs"`，attach 前 `peek` 判冲突，占住时 `claim({writerPid})`，冲突时可 `waitForRelease` 后 fork |

## 冻结面（外部消费者的 API 契约，`CORE_API_VERSION = 1`）

`core.mjs` 不只是一个实现细节：pi-hub 之类**进程外消费者直接 import 它**（不是通过扩展）。
所以下面这五项 + 版本常量是**冻结面**（2026-12-05 审计 §4 要求把它写下来）：

```js
import { CORE_API_VERSION, claim, peek, release, waitForRelease, describeActivity } from "…/pi-session-lock/core.mjs";
```

| 导出 | 契约（返回形状 = 代码实测，见 LANE-L5.md「冻结面逐项核对记录」） |
|---|---|
| `CORE_API_VERSION` | `number`，当前 **1**。外部消费者可 `assert(CORE_API_VERSION === 1)` 再使用；不匹配就自己降级（不要去猜算法） |
| `claim(sessionFile, opts)` | `{ ok: boolean, state: "owned"\|"conflict"\|"unknown"\|"off", dir: string\|null, reason: string, owner?: Owner }`，冲突时额外带 `warning: string`（可直接当提示文案）；`unknown` 一律 fail-open |
| `peek(sessionFile, opts)` | 只读判定，不写盘，返回 `{ state: "off"\|"none"\|"unknown"\|"self"\|"live"\|"dead", dir: string\|null, owner: Owner\|null, reason: string }` |
| `release(dir)` | 按 `instanceId` 只释放自己的锁，不碰别人的；返回 `void`（`undefined`，不要拿返回值判成败，要判就再 `peek` 一次） |
| `waitForRelease(sessionFile, opts)` | `await` 到对方释放或超时，返回**最后一次 `claim` 的结果**（同 `claim` 的形状：`{ ok, state, dir, reason, owner? }`）；超时不是异常 |
| `describeActivity(owner)` | 读 pi-mailbox 名册判忙闲，返回 `{ mailbox: boolean, fresh: boolean, busy: boolean, label: string }`：`mailbox`=名册里有该 pid、`fresh`=心跳 ≤90s、`busy`=对方正在跑、`label`=可直接展示的中/英文案；名册缺失退化为 `{mailbox:false, …, label:"进程存活（未注册 mailbox）"}` |

**`describeActivity` 的返回形状属于冻结面的一部分**：`{ mailbox, fresh, busy, label }` ——
**只增字段、不改名**（尤其不要把它改成 `{ state: … }` 那种枚举：索引不存在的 `state` 字段是 `undefined`，
消费方 `if (state === "online-busy")` 会静默走错分支）。本仓自己的消费者
（`extensions/session-lock.ts:363`）用的就是 `busy` / `mailbox` 这一套。

**语义：只增不改。** 加新导出、加可选参数、加返回对象字段 —— 不升版本；
删/改名/改签名/改已有字段含义 —— 必须先 `CORE_API_VERSION += 1`，并在 CHANGELOG 写明迁移。
`owner.json` 里的 `v: 1` 是**文件格式**版本，与本常量（**import API** 版本）是两回事，分开演进。

范围提醒：本 README 其余章节里的 **fork / 只读跟随 / paseo 让锁**是 **0.5.0** 的能力面
（`extensions/session-lock.ts`、`follow.mjs`、`bin/session-follow` 的行为，需要 TUI/命令/环境配合），
**不在 `core.mjs` 冻结面内**，可以随策略调整；上面五项才是其他仓 import 的部分。

锁位置：`<agentDir>/session-locks/<sha256(realpath(session))>.lock/owner.json`

```json
{
  "v": 1, "pid": 1234, "host": "…", "bootId": "…", "startTicks": "…",
  "instanceId": "…", "source": "pi-hub", "sessionFile": "…/s.jsonl",
  "ownerPid": 1200, "acquiredAt": "…"
}
```

- `pid` = **实际写盘进程**。pi 进程自己就是写者；代管子进程的服务（hub）要传 `writerPid`，
  否则服务被 SIGKILL 后锁会被判死回收，而孤儿子进程还在写。
- `source` = 持有者种类，便于排查（`pi-session-lock` / `paseo:<agentId 前 8 位>` / `pi-hub` / 自定义）。
- `idleYield: true` = 持有者是 paseo 托管的 pi 子进程，空闲时会主动让锁（见下）。

## 策略（宁可少管，不可锁死自己）

1. 只在 `session_start` 之后认领，**不阻止启动**（启动前 pi 仍会写 model/thinking 元数据）。
2. 只拦/缓「人的动作」：`input`（TUI 打字 / RPC / 手机端 / steer）与 `user_bash`；不拦工具、不拦退出。
3. 只有**能证明**另一个活进程持锁才判冲突（host + boot_id + pid + starttime），
   跨主机 / owner.json 残缺 / 读不到 `/proc` 一律 fail-open。
4. 已证死（pid 消失、boot_id 变化、starttime 不匹配=PID 复用）自动回收。
5. 策略开关：`PI_SESSION_LOCK_CONFLICT=ask`（默认，弹窗二选一）`| fork`（不问了，等让锁后 fork）
   `| follow`（不问了，直接只读跟随）`| block`（老语义：冲突直接拦）。`PI_SESSION_LOCK=off` 全关。

## 冲突处理（默认 `ask`：把选择权交给发起方）

```
B 进入 A 正在用的会话
  → 警告；有 UI 且不是自动化会话 → 弹窗（默认 ask）
      ├─ 选「Fork 新会话」→ B `ctx.fork(leaf, {position:"at"})`
      │     新会话 = 原分支的完整副本（header 带 parentSession），被拦的消息重放到新会话
      ├─ 选「只读跟随」→ 不持锁、不写盘；TUI 里打开跟随窗口，输入经 pi-mailbox 转给 A
      └─ 取消/超时（PI_SESSION_LOCK_ASK_TIMEOUT_MS，默认 120s）→ 本窗口不写，再输入会重新询问
  → 没人能回答（自动化托管会话 / print / json）→ 退回 fork 流程：
      写 <lock>/yield-request.json → 等 PI_SESSION_LOCK_GRACE_MS → 接管原会话或自动 fork
  → PI_SESSION_LOCK_CONFLICT=fork 可跳过询问，直接走这条 fork 流程
```

弹窗只在**发起方**这边出现（TUI 的 `input` 来源是 `interactive`，RPC 是 `rpc`；
`extension` 来源的自动化消息不会弹窗）。选项文案里会标出对方有没有 mailbox 名册：
没有名册（如 pi-hub 的 `--no-extensions` 子进程）时「只读跟随」只能看，不能转输。

- 判断「仍在活动」用 `describeActivity()`：读 pi-mailbox 名册（`busy` + 心跳 ≤90s），
  名册缺失时退化为「进程存活」。
- fork 由 `/session-lock-fork` 命令执行：事件回调拿不到 `ctx.fork`，所以插件用
  `sendUserMessage("/session-lock-fork --auto", {expandPromptTemplates:true})` 派发
  （扩展命令在 input 钩子之前执行，不会反过来触发拦截）。
- 被拦下的消息不丢：最多等 `GRACE + 30s`，fork 后在 `withSession` 里逐条重放；
  fork 取消/失败则退回拦输入，并提示 `/clone`。
- `/session-lock` 会显示当前 policy、grace、是否在等待/询问、以及是否处于只读跟随态；
  `/session-lock-fork` 可随时手动 fork（跟随态里用它「转正」成新会话）。
- 只读跟随态下本窗口不跑 agent：输入（人打的字/RPC）转发，扩展消息直接丢弃并提示一次，
  `user_bash` 与任何本地运行都会被拦。

## 只读跟随（`/session-lock-follow` / `session-follow`）

pi 没有「只读 attach」：任何进程 resume 同一个 `.jsonl` 都会在启动/切换时写元数据，
compaction 还会整文件重写。所以跟随是**旁观文件**，不是第二个写者：

```bash
pi-session-follow <session-id|session-file>   # 等价：pi --no-session "/session-lock-follow <target>"
# 或在任意 TUI 会话里： /session-lock-follow <session-id|session-file>
```

- 转录每 1s 增量解析（按 `(ino,size)` 判重扫，只吃完整行），渲染当前分支的
  用户/助手文本、工具调用、压缩摘要；默认不展开工具输出。
- **不持锁、不写对方会话**；本窗口用 `--no-session`（内存会话）时连自己的会话文件都没有。
- 在这个窗口里输入（Enter）→ 写 `~/.pi/agent/mailbox/inbox/<ownerPid>/`，
  由持有者的 pi-mailbox 用 `sendUserMessage(followUp)` 注入，等同在他那边敲一句。
  对方没有 mailbox 名册（`pi -p` / 无 UI）或心跳过期时只读，界面会明确说明。
- 翻看：PgUp/PgDn，End 回到底部，Esc 退出。仓库根目录 `bin/session-follow` 是入口脚本。

**可行性结论**（2026-12-05 实机验证）：

| 能力 | 结论 |
|---|---|
| 渲染对方实时转录（只读） | 可行：文件增量解析 + 分支回溯；compaction 截断也能识别 |
| 不写对方会话 | 可行：跟随进程不 resume 目标文件 |
| 经 pi-mailbox 输入 | 可行：名册给 pid，inbox 文件即投递协议；中文输入走 pi-tui Editor |
| 用第二个 pi 实例「attach 原文件」 | **不可行**：pi 启动即写元数据、整文件重写会互相覆盖；只能旁观或 fork |

已知盲区：pi-hub 起的 pi 子进程带 `--no-extensions`，既不加载本扩展（所以不会让锁），
也不加载 pi-mailbox（名册里没有它）⇒ 对 hub 持有的会话，只读跟随**只能看、不能转输**；
想发消息要走 hub 自己的接口（手机端）。反过来，TUI 进 hub 的会话会在 grace 之后自动 fork
（hub 那边不会让锁，也不该让：它的 daemon 正按会话 id 服务）。

## paseo 兼容（2026-12-04 实测加入）

paseo daemon 给每个 agent 常驻一个 pi 子进程：空闲也活着，`input` 走 `source=rpc`，
`agent_settled` 之后进程仍不退。照「启动即持锁」，这些空转进程会**永久占住会话**，
于是 TUI 里 `/resume` 直接报「不能 resume：另一个活进程正在用这个会话」。

三条改动（识别方式：`PASEO_AGENT_ID` 存在**且**父进程命令行含 paseo，避免 agent 内部
`bash` 起的 pi 继承同一变量被误判）：

1. **按轮持锁**：paseo 托管的进程 `session_start` 不认领，`input`/`agent_start` 认领，
   `agent_settled` 立刻释放。锁只覆盖真正写盘的窗口 ⇒ 空闲的 paseo agent 一条锁都不留，
   TUI 随时可以进入那个会话。
2. **让锁协议**（反方向：TUI 空转挡着 paseo）：要锁的一方在冲突时写
   `<lock>/yield-request.json`；持有者（任何进程）每 5 s 看一眼，**空闲**且请求活着
   （TTL 2 分钟、发起者未死）就让出并提示「已让给 X」，下次真正输入时重新认领。
3. **重放**：paseo 侧被拦下的那条消息不丢——每 3 s 重试认领，拿到锁后 `sendUserMessage`
   重放，60 s 内拿不到才提示重发。手机上发一句，桌面上那个空闲窗口会自动让位。

**paseo 侧不自动 fork**：daemon 按会话 id 管理 agent，换文件会破坏它的映射，
所以 paseo 托管的 pi 在冲突时仍是「请求让锁 + 60s 内重放」。

边界与排障：

- 改动前就已经在跑的 paseo 子进程仍按老逻辑持锁，要等它重启（`paseo restart` / agent 重开）
  才生效；急用时确认那个 agent 空闲后删掉对应 `<lock>` 目录即可（`/session-lock` 能看路径）。
- 只在**轮次之间**放锁，所以「一个 TUI 正在跑 + paseo 同时发消息」仍是冲突并被拦（正确行为）。
- `PI_SESSION_LOCK_DEBUG=1`（可选 `PI_SESSION_LOCK_DEBUG_LOG`，默认
  `/tmp/pi-session-lock-debug.log`）落事件流水：session_start / input / claim / retry / poll / yield / wait_start / wait_timeout / auto_fork / fork。

## 给 pi-hub / 其他进程外调用方的接入建议

`core.mjs` 和扩展判定口径完全一致，hub 想把「409」也换成削弱语义，不必复制算法：

```js
const probe = peek(sessionFile);
if (probe.state === "live") {
  const result = await waitForRelease(sessionFile, { source: "pi-hub", timeoutMs: 6000 });
  if (!result.ok) {
    // 对方仍在活动：用 pi --fork <sessionFile> 起一个新的 pi 子进程继续，
    // 或者 SessionManager.forkFrom(sessionFile, cwd) 之后再 attach。
  }
}
```

`describeActivity(probe.owner)` 可以判断对方是「在线且正在跑」还是「在线但空闲」，
用来决定提示文案或是否值得多等一会儿。

## 测试

```bash
node test/core.test.mjs        # 20 项：认领/自认/冲突/死锁回收/PID 复用/跨主机/禁用/paseo 识别/让锁请求/活动判定/waitForRelease
node test/follow.test.mjs      # 9 项：增量解析（半截行/截断重扫）/分支还原/渲染/mailbox 投递（过期、僵尸 pid）
node test/two-process.test.mjs # 真起两个 pi（PI_SESSION_LOCK_CONFLICT=block）：A 占住 → B 的输入被拦
node test/paseo.test.mjs       # 假冒 paseo daemon：空闲不持锁 / 认领标记 / settle 释放
node test/yield.test.mjs       # 端到端让锁：TUI 空转持锁 → paseo 请求 → TUI 让出 → paseo 重放消息
node test/takeover.test.mjs    # 端到端「对方让步」分支（policy=fork）：A 空闲让锁 → B 接管原会话（不 fork）
node test/ask.test.mjs         # 端到端询问弹窗：RPC 回答 select → 选 fork 落新文件 / 选只读跟随留在原会话且不持锁
node test/fork.test.mjs        # 端到端默认策略：B 进入 A 的会话 → 请求让锁 → 超时 → 自动 fork（新文件 + parentSession + 历史完整）

npm test                       # 上面全部（需要 PATH 里有 pi；真起多个 pi，约 1 分钟）

```

## 边界

这是**建议锁**：pi 核心不读它，所以工具执行、RPC 元数据、自动续跑仍可能写盘；
fork 读取原文件时若对方正好在 compaction 重写，可能读到旧的/不完整的一条（pi 自己的
加载器会跳过坏行）。要真正做「一写多读」得改上游：`_rewriteFile` 的原地截断换成
temp+rename，读者每轮 reopen 并按 `(ino,size)` 判重扫、只吃完整行。

只读跟随的转录是**自己的简化渲染**（不是对方窗口的滚动缓冲）：不展开工具输出、
不还原 compaction 投影、不渲染旁支。要完整回放用 `/export` 或看对方窗口。

## 安装

```bash
ln -s ~/pi-plugins/pi-session-lock/extensions/session-lock.ts ~/.pi/agent/extensions/session-lock.ts
ln -s ~/pi-plugins/pi-session-lock/bin/session-follow ~/.local/bin/pi-session-follow   # 可选
```

（或把本目录加进 `settings.json` 的 `packages`；`bin/session-follow` 依赖 PATH 里有 `pi`。）
