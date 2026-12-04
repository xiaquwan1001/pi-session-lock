# pi-session-lock

单会话单写者（advisory）。pi 的 `SessionManager` 没有并发保护：两个进程共写同一个
`~/.pi/agent/sessions/**/*.jsonl` 会各按内存里的旧 leafId 追加，长出一棵两叉树；
compaction 的整文件重写还会抹掉对方条目（上游 `#8300`）。

本插件提供**一份**实现（`core.mjs`），两个消费者共用：

| 消费者 | 怎么用 |
|---|---|
| pi 扩展 `extensions/session-lock.ts` | `session_start` 认领；`input`/`user_bash` 在有冲突时拦下；`/session-lock`、`/session-lock-release` |
| 进程外服务（如 `~/src/pi-hub`） | `import { claim, peek, release } from "…/pi-session-lock/core.mjs"`，attach 前 `peek` 判冲突，占住时 `claim({writerPid})` |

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
- `source` = 持有者种类，便于排查（`pi-session-lock` / `pi-hub` / 自定义）。

## 策略（宁可少管，不可锁死自己）

1. 只在 `session_start` 之后认领，**不阻止启动**（启动前 pi 仍会写 model/thinking 元数据）。
2. 只拦「人的动作」：`input`（TUI 打字 / RPC / 手机端 / steer）与 `user_bash`；不拦工具、不拦退出。
3. 只有**能证明**另一个活进程持锁才判冲突（host + boot_id + pid + starttime），
   跨主机 / owner.json 残缺 / 读不到 `/proc` 一律 fail-open。
4. 已证死（pid 消失、boot_id 变化、starttime 不匹配=PID 复用）自动回收。
5. 逃生阀：`PI_SESSION_LOCK=off`（hub 侧同效于 `PI_HUB_NO_SESSION_LOCK=1`）。

## 测试

```bash
node test/core.test.mjs        # 10 项：认领/自认/冲突/死锁回收/PID 复用/跨主机/禁用
node test/two-process.test.mjs # 真起两个 pi：A 占住 → B 的输入被拦（handled + 🔒 提示）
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
