# pi-session-lock

单会话单写者（advisory）。pi 的 `SessionManager` 没有并发保护：两个进程共写同一个
`~/.pi/agent/sessions/**/*.jsonl` 会各按内存里的旧 leafId 追加，长出一棵两叉树；
compaction 的整文件重写还会抹掉对方条目（上游 `#8300`）。

![session-lock](docs/demo.png)

*实机截图：`/session-lock` —— 当前持有者（pid）与锁文件路径。*

本插件提供**一份**实现（`core.mjs`），两个消费者共用：

| 消费者 | 怎么用 |
|---|---|
| pi 扩展 `extensions/session-lock.ts` | `session_start` 认领（paseo 托管则推迟到 `input`）；`input`/`user_bash` 在有冲突时拦下；空闲时响应让锁请求；`/session-lock`、`/session-lock-release` |
| 进程外服务（如 `~/pi-hub-suite/pi-hub`） | `import { claim, peek, release } from "…/pi-session-lock/core.mjs"`，attach 前 `peek` 判冲突，占住时 `claim({writerPid})` |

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
2. 只拦「人的动作」：`input`（TUI 打字 / RPC / 手机端 / steer）与 `user_bash`；不拦工具、不拦退出。
3. 只有**能证明**另一个活进程持锁才判冲突（host + boot_id + pid + starttime），
   跨主机 / owner.json 残缺 / 读不到 `/proc` 一律 fail-open。
4. 已证死（pid 消失、boot_id 变化、starttime 不匹配=PID 复用）自动回收。
5. 逃生阀：`PI_SESSION_LOCK=off`（hub 侧同效于 `PI_HUB_NO_SESSION_LOCK=1`）。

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
   `<lock>/yield-request.json`；持有者（任何进程）每 15 s 看一眼，**空闲**且请求活着
   （TTL 2 分钟、发起者未死）就让出并提示「已让给 X」，下次真正输入时重新认领。
3. **重放**：paseo 侧被拦下的那条消息不丢——每 3 s 重试认领，拿到锁后 `sendUserMessage`
   重放，60 s 内拿不到才提示重发。手机上发一句，桌面上那个空闲窗口会自动让位。

边界与排障：

- 改动前就已经在跑的 paseo 子进程仍按老逻辑持锁，要等它重启（`paseo restart` / agent 重开）
  才生效；急用时确认那个 agent 空闲后删掉对应 `<lock>` 目录即可（`/session-lock` 能看路径）。
- 只在**轮次之间**放锁，所以「一个 TUI 正在跑 + paseo 同时发消息」仍是冲突并被拦（正确行为）。
- `PI_SESSION_LOCK_DEBUG=1`（可选 `PI_SESSION_LOCK_DEBUG_LOG`，默认
  `/tmp/pi-session-lock-debug.log`）落事件流水：session_start / input / claim / retry / poll / yield。

## 测试

```bash
node test/core.test.mjs        # 16 项：认领/自认/冲突/死锁回收/PID 复用/跨主机/禁用/paseo 识别/让锁请求
node test/two-process.test.mjs # 真起两个 pi：A 占住 → B 的输入被拦（handled + 🔒 提示）
node test/paseo.test.mjs       # 假冒 paseo daemon（进程标题 + PASEO_AGENT_ID）：空闲不持锁 / 认领标记 / settle 释放
node test/yield.test.mjs       # 端到端让锁：TUI 空转持锁 → paseo 请求 → TUI 让出 → paseo 重放消息
```

## 边界

这是**建议锁**：pi 核心不读它，所以工具执行、RPC 元数据、自动续跑仍可能写盘。
要真正做到「一写多读」得改上游：`_rewriteFile` 的原地截断换成 temp+rename，
读者每轮 reopen 并按 `(ino,size)` 判重扫、只吃完整行。在那之前，本插件的价值是
**拦住人**，把「两个窗口各敲一句话」这种最常见的串台挡掉。

## 安装

```bash
ln -s ~/pi-plugins/pi-session-lock/extensions/session-lock.ts ~/.pi/agent/extensions/session-lock.ts
```

（或把本目录加进 `settings.json` 的 `packages`。）
