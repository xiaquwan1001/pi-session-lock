# pi-session-lock

> **本仓已归档（2026-12-06）**：源码与 git 历史曾并入 monorepo `xiaquwan1001/pi-plugins`（路径 `pi-session-lock/`），**该目录已于 2026-12-07 删除**（monorepo commit `d02eb62`），功能由 **`pi-session-integrity`** 取代（`npm i pi-session-integrity`，会话「一个写者」守卫 + 主人指针 + 只读跟随）。本仓只读保留为历史快照，**不再对应任何在维护的源码**；`pi-session-lock@0.7.2`（2026-12-08 起全部版本已 `deprecated`），新项目请勿再依赖。


单会话单写者（advisory）。pi 的 `SessionManager` 没有并发保护：两个进程共写同一个
`~/.pi/agent/sessions/**/*.jsonl` 会各按内存里的旧 leafId 追加，长出一棵两叉树；
compaction 的整文件重写还会抹掉对方条目（上游 `#8300`）。

本包**只做锁**：认领 / 只读探测 / 释放 / 让锁 / 孤儿回收。冲突时怎么继续（fork 新会话、
只读跟随）：只读跟随在 `pi-session-follow`，fork + 重放在本包的 `lib/fork.mjs`（从已退役的
`pi-session-fork` 0.1.0 并入；独立 `/fork-session` 命令由 pi 原生 `/clone` 覆盖）。

| 能力 | 包 | 说明 |
|---|---|---|
| **单写者锁**（本包） | `pi-session-lock` | `core.mjs` 唯一实现（pi 扩展 + pi-hub 等进程外消费者共用） |
| **只读跟随** | `pi-session-follow` | 增量读会话、渲染浮层、经 pi-mailbox 发言；`pi-sub-view` 也复用它的读取面 |
| **fork 新会话** | 本包 `lib/fork.mjs` | `ctx.fork` + 被拦消息重放的共用实现（`forkSessionWithReplay`）；独立 `/fork-session` 已退役，改用原生 `/clone` |

`pi-session-lock` 的扩展保留两个兼容命令：`/session-lock-follow`（调 `pi-session-follow`）、
`/session-lock-fork`（调本包 `lib/fork.mjs` + 重放被拦消息）。

## 锁位置与文件格式

`<agentDir>/session-locks/<sha256(realpath(session))>.lock/owner.json`

认领是**原子发布**：先在 `<dir>.tmp.<pid>.<rand>` 里写好 `owner.json`，再 `rename` 成 `<dir>`。
并发 claimer 因此只会看到「没有锁」或「一把完整的锁」，不会看到「目录在、owner 缺失」的中间态
（那个中间态会让认领方返回 unknown，而 unknown 是 fail-open ⇒ 双写）。`.tmp.*` 目录不以 `.lock`
结尾，`peek`/`pruneLocks` 都不会当成锁；发布成功/失败都会被清理。

```json
{
  "v": 1, "pid": 1234, "host": "…", "bootId": "…", "startTicks": "…",
  "instanceId": "…", "source": "pi-hub", "sessionFile": "…/s.jsonl",
  "ownerPid": 1200, "acquiredAt": "…"
}
```

- `pid` = **实际写盘进程**。pi 进程自己就是写者；代管子进程的服务（hub）要传 `writerPid`，
  否则服务被 SIGKILL 后锁会被判死回收，而孤儿子进程还在写。
- `source` = 持有者种类，便于排查（`pi-session-lock` / `paseo:<agentId>` / `pi-hub` / 自定义）。
- `idleYield: true` = 持有者是长驻进程（paseo / hub / 桌面空闲窗口），空闲时会让锁。
- `sessionFile` 从 0.7.0 起存**绝对路径**（相对路径按 claim 时的 cwd 规范化；旧锁里的相对路径仍能读）。

## 策略（宁可少管，不可锁死自己）

1. 只在 `session_start` 之后认领，**不阻止启动**（启动前 pi 仍会写 model/thinking 元数据）。
2. 只拦/缓「人的动作」：`input`（TUI 打字 / RPC / 手机端 / steer）与 `user_bash`；不拦工具、不拦退出。
3. 只有**能证明**另一个活进程持锁才判冲突（host + boot_id + pid + starttime），
   跨主机 / owner.json 残缺 / 读不到 `/proc` 一律 fail-open。
4. 已证死（pid 消失、boot_id 变化、starttime 不匹配=PID 复用）自动回收；回收是**rename 抢占**
   （`<dir>.reclaim.<pid>.<rand>` 只有一个进程能赢），不会删掉别人刚建好的活锁；抢到的若是
   活锁要放回，而目标位已经回来（哪怕只是个空目录）就放弃还原并报 unknown（fail-open）。
   `owner.json` 缺失且目录已存在 >60s 的历史残骸按已死回收，新鲜的仍报 unknown（可能是别人进行中的认领）。
5. 策略开关：`PI_SESSION_LOCK_CONFLICT=ask`（默认，弹窗二选一）`| fork`（不问，等让锁后 fork）
   `| follow`（不问，直接只读跟随）`| block`（老语义：冲突直接拦）。`PI_SESSION_LOCK=off` 全关。

## 孤儿锁回收（0.7.0）

「孤儿死锁」有两类来源，本版都处理：

1. **锁目录越积越多**：旧 boot 的锁、pid 已消失的锁，过去只有再次 claim 同一个会话才会被回收。
   现在 `session_start` 会限频跑一次 `pruneLocks()`（进程内 5 分钟一次），只回收
   **能证明已死**的：boot 变化 / pid 消失 / starttime 对不上 / `owner.json` 残缺且 >60s /
   会话文件已不存在且锁 >10 分钟。跨主机和活进程一律保留（fail-open）。
2. **同一个进程换会话后旧锁没人收**：`release` 从「按 instanceId 认」升级为
   **本 module instance claim 过的目录集合**（`CLAIMED`）：`/new`、`/resume`、fork、
   异常 reload 之后 `session_start` 会 `releaseClaimed({keep: 当前})`，退出时 `releaseClaimed()`。
   这不会误伤进程内子会话（pi-subagents 的 in-process child 各自有独立的模块实例）。

手动入口：

```text
/session-lock                 查看当前状态（持有者 / policy / 等待中 / 跟随态）
/session-lock-gc              立即扫描并回收孤儿锁（不会碰活进程）
/session-lock-release         回收**本会话**已证死的锁并重新认领
```

`core.mjs` 新增导出（只增不改，`CORE_API_VERSION` 仍为 1）：

```js
import { pruneLocks, maybePruneLocks, releaseClaimed, canonicalSessionPath } from "pi-session-lock/core";
```

## 冻结面（外部消费者的 API 契约，`CORE_API_VERSION = 1`）

`core.mjs` 不只是一个实现细节：pi-hub 之类**进程外消费者直接 import 它**（不是通过扩展）。

```js
import { CORE_API_VERSION, claim, peek, release, waitForRelease, describeActivity } from "…/pi-session-lock/core.mjs";
```

| 导出 | 契约 |
|---|---|
| `CORE_API_VERSION` | `number`，当前 **1**。不匹配就自己降级（不要猜算法） |
| `claim(sessionFile, opts)` | `{ ok, state: "owned"\|"conflict"\|"unknown"\|"off", dir, reason, owner? }`；冲突时额外 `warning`；`unknown` 一律 fail-open |
| `peek(sessionFile, opts)` | 只读：`{ state: "off"\|"none"\|"unknown"\|"self"\|"live"\|"dead", dir, owner, reason }` |
| `release(dir)` | 只释放自己的锁（module 实例 claim 过的或 instanceId 相同）；返回 void |
| `waitForRelease(sessionFile, opts)` | `await` 到释放或超时，返回最后一次 `claim` 的结果（超时不是异常） |
| `describeActivity(owner)` | `{ mailbox, fresh, busy, label }` —— **只增字段、不改名** |
| `pruneLocks(opts)` / `maybePruneLocks(opts)` | 只回收已证死的锁；`maybe` 进程内限频（默认 5 分钟） |
| `releaseClaimed({keepDir})` | 批量释放本 module instance claim 的锁 |

**语义：只增不改。** 加新导出、加可选参数、加返回对象字段 —— 不升版本；
删/改名/改签名/改已有字段含义 —— 必须先 `CORE_API_VERSION += 1`，并在 CHANGELOG 写明迁移。

## 消费方接入

```js
const probe = peek(sessionFile);
if (probe.state === "live") {
  const result = await waitForRelease(sessionFile, { source: "pi-hub", timeoutMs: 6000 });
  if (!result.ok) {
    // 对方仍在活动：用 pi --fork <sessionFile> 起一个新的 pi 子进程继续，
    // 或者 SessionManager.forkFrom(sessionFile, cwd) 之后再 attach。
    // 也可以直接用 pi-session-lock/lib/fork.mjs 的 forkSessionWithReplay()。
  }
}
```

**持有者不要在空闲 attach 时占锁**：只读命令（get_state / get_messages / …）用 `peek`，
写命令前再 `claim`（hub 0.7.0 起就是这样；启动窗口 claim 在 `start()` 结束/`rekey()` 后释放）。

## paseo 兼容

paseo daemon 给每个 agent 常驻一个 pi 子进程（空闲也活着）。照「启动即持锁」会永久占住会话，所以：

1. **按轮持锁**：托管进程 `session_start` 不认领，`input`/`agent_start` 认领，`agent_settled` 释放。
2. **让锁协议**：要锁的一方在冲突时写 `<lock>/yield-request.json`；持有者每 5s 看一眼，
   空闲且请求活着（TTL 2 分钟）就让出，下次真正输入时重新认领。
3. **重放**：paseo 侧被拦的消息每 3s 重试认领，拿到锁后 `sendUserMessage` 重放，60s 超时才提示重发。

**paseo 侧不自动 fork**：daemon 按会话 id 管理 agent，换文件会破坏映射。

**pi-hub 也按轮持锁**：`agent_settled` 释放，写会话前重新 `claim`，只读命令不抢锁；
启动窗口（spawn→get_state）短暂的 claim 在启动完成后释放（0.7.0 起）。

边界与排障：

- 改动前就在跑的 paseo/hub 进程仍按老逻辑持锁，要重启才生效；急用时确认那方空闲后
  删掉对应 `<lock>` 目录（`/session-lock` 能看路径）或跑 `/session-lock-gc`。
- 只在**轮次之间**放锁，所以「一个 TUI 正在跑 + paseo 同时发消息」仍是冲突并被拦（正确行为）。
- `PI_SESSION_LOCK_DEBUG=1`（可选 `PI_SESSION_LOCK_DEBUG_LOG`）落事件流水：
  session_start / input / claim / retry / poll / yield / wait_start / wait_timeout / auto_fork / fork / sweep。

## 冲突处理（默认 `ask`：把选择权交给发起方）

```
B 进入 A 正在用的会话
  → 警告；有 UI 且不是自动化会话 → 弹窗（默认 ask）
      ├─ 选「Fork 新会话」→ 派发 /session-lock-fork --auto
      │     新会话 = 原分支的完整副本（header 带 parentSession），被拦的消息重放到新会话
      ├─ 选「只读跟随」→ 不持锁、不写盘；TUI 里打开跟随窗口，输入经 pi-mailbox 转给 A
      └─ 取消/超时（PI_SESSION_LOCK_ASK_TIMEOUT_MS，默认 120s）→ 本窗口不写，再输入会重新询问
  → 没人能回答（自动化托管会话 / print / json）→ 退回 fork 流程：
      写 <lock>/yield-request.json → 等 PI_SESSION_LOCK_GRACE_MS → 接管原会话或自动 fork
  → PI_SESSION_LOCK_CONFLICT=fork 可跳过询问，直接走这条 fork 流程
```

- fork 由 `/session-lock-fork` 执行：事件回调拿不到 `ctx.fork`，所以插件用
  `sendUserMessage("/session-lock-fork --auto", {expandPromptTemplates:true})` 派发。
- 被拦下的消息不丢：最多等 `GRACE + 30s`，fork 后在 `withSession` 里逐条重放。
- 只读跟随态下本窗口不跑 agent：输入（人打的字/RPC）转发，扩展消息直接丢弃并提示一次，
  `user_bash` 与任何本地运行都会被拦。
- `/session-lock` 会显示 policy、grace、是否在等待/询问、是否处于只读跟随态。

## 测试

```bash
node test/core.test.mjs        # 28 项：认领/自认/冲突/死锁回收/PID 复用/跨主机/禁用/paseo/让锁/活动判定/
                               #        owner 绝对路径/releaseClaimed/pruneLocks 分类/maybePrune 限频
node test/reclaim-race.test.mjs # 并发回收：20 轮 × 两个子进程同时 claim 一把死锁 ⇒ 每轮恰好一个 owned（含活锁阴性对照）
node test/paseo.test.mjs       # 假冒 paseo daemon：空闲不持锁 / 认领标记 / settle 释放
node test/yield.test.mjs       # 端到端让锁：TUI 空转持锁 → paseo 请求 → TUI 让出 → paseo 重放消息
node test/takeover.test.mjs    # 端到端「对方让步」分支（policy=fork）：A 空闲让锁 → B 接管原会话（不 fork）
node test/ask.test.mjs         # 端到端询问弹窗：RPC 回答 select → 选 fork 落新文件 / 选只读跟随留在原会话且不持锁
node test/fork.test.mjs        # 单测 forkSessionWithReplay（注入假 ctx.fork）：正常/重放/单条失败/cancel/异常
node test/auto-fork.test.mjs   # 端到端默认策略：B 进入 A 的会话 → 请求让锁 → 超时 → 自动 fork
node test/two-process.test.mjs # 真起两个 pi（PI_SESSION_LOCK_CONFLICT=block）：A 占住 → B 的输入被拦

npm test                       # 上面全部（需要 PATH 里有 pi；真起多个 pi，约 1–2 分钟）
```

只读跟随的单测在 `pi-session-follow/test/*`；fork + 重放的单测在本包 `test/fork.test.mjs`。

## 边界

这是**建议锁**：pi 核心不读它，所以工具执行、RPC 元数据、自动续跑仍可能写盘；
prune 只回收「能证明已死」的锁，活进程里遗留的过期锁（例如忘了 release 的常驻服务）
仍然需要那方重启或人工确认后删除。

要真正做「一写多读」得改上游：`_rewriteFile` 的原地截断换成 temp+rename，
读者每轮 reopen 并按 `(ino,size)` 判重扫、只吃完整行。

## 安装

```bash
# 扩展（本机现状：~/.pi/agent/extensions/session-lock.ts 软链到本仓）
ln -s ~/pi-plugins/pi-session-lock/extensions/session-lock.ts ~/.pi/agent/extensions/session-lock.ts
# 依赖的库包（本地开发；发布后 npm 会自动装）
ln -s ../../pi-session-follow ~/pi-plugins/pi-session-lock/node_modules/pi-session-follow
# fork + 重放已在 lib/fork.mjs（不再需要 pi-session-fork 软链）
```

（`packages` 里加入本目录也可以；`pi-session-follow` 是依赖，不需要单独装进 `packages`
—— 单独安装它则额外得到 `/follow` 命令。fork 请用 pi 原生 `/clone`。）
