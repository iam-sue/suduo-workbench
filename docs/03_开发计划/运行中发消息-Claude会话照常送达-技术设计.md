---
id: suduo-tech-mid-turn-message-001
title: 运行中发的消息：Claude Code 会话照常交给 Agent 技术设计
doc_type: tech_design
created: 2026-12-12
requirement: ../02_需求设计/运行中发消息-Claude会话照常送达-需求.md
---

# 运行中发的消息：Claude Code 会话照常交给 Agent 技术设计

> 需求：[运行中发消息-Claude会话照常送达](../02_需求设计/运行中发消息-Claude会话照常送达-需求.md) ｜ 最后更新: 2026-12-13（已实施，实施记录见第十节）
>
> 只动客户端（`client/`）：本机服务的 Claude 运行时、契约里一个入参和一个能力声明、前端的归属判断、输入框提示与排队面板。云端不动，没有迁移。

## 一、思路

让 Claude Code 在 SuDuo 眼里和 Codex 长成同一个形状。

Codex 今天已经是这样：运行中再发的消息立刻交给运行时，回执里的回合 ID 可能永远不出现（并入了别人的回合），真正的归属靠事后的证据——一条 `userMessage` 条目，带着发送时的 `clientTurnId`，报在真正收下它的回合里。前端的归属三态（`web/src/event-projection/reducer.ts`）、本机服务的回合整理（`application/context/session-projection.ts`）、委派跟踪（`application/collab/delegation-service.ts`）都只认这条证据，与 Agent 无关。

Claude 运行时今天不产生这种证据，也不把消息提前交出去。本设计做两件事：

1. 运行中收到的消息直接推进 Claude 的输入流（满足条件时）。
2. 按 Claude 实时报告的消息状态，产生和 Codex 同形的 `userMessage` 证据，并在需要时把这条消息开成下一轮。

下游几乎不用改。

## 二、实测事实

探针（2026-12-12，本机 Claude Code 2.1.337，`@anthropic-ai/claude-agent-sdk` 0.3.293，配置同 `claude-runtime.ts` 的 `startQuery`：流式输入、`includePartialMessages`、`CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1`）。A 是开回合的消息，B 是回合进行中推入的消息，消息的 `uuid` 由我们指定。

| 编号 | 事实 | 证据 |
|---|---|---|
| P1 | 每条消息有状态帧 `{ type: "command_lifecycle", command_uuid, state }`，`state` 依次为 `queued` → `started` → `completed`，或 `cancelled` | 四次探针均有；`system/init` 的 `capabilities` 含 `msg_lifecycle_v1` |
| P2 | A 还有工具要跑时，B 在下一个工具轮的结果回来后被取走：`lifecycle B started` 出现在 A 仍在跑的时候 | 推入 13.9s，下一轮工具结果 19.6s，`started` 19.7s |
| P3 | 并入后只有一个 `result`：`user_message_uuid = A`，`user_message_uuids = [A, B]`；B 的 `completed` 紧挨着这个 `result` | 同上；最终回答同时满足了 B |
| P4 | A 不再调工具时 B 不并入：次序是 `result(A)` → `lifecycle A completed` → `lifecycle B started` → 带 `user_message_uuid = B` 的帧 → `result(B)`；中间没有 `session_state_changed idle` | nofold 探针 |
| P5 | B 排队时调 `interrupt()`：回执 `still_queued: [B]`，A 以 `error_during_execution` 收口，B 随即 `started` 并作为下一轮跑完 | interrupt 探针 |
| P6 | `interrupt({ cancelQueued: true })`：B 立刻 `cancelled`，回执 `cancelled: [B]`，会话直接空闲 | cancel 探针 |
| P7 | 有排队消息时 `result.queued_turn_count` 仍是 0 | P4、P5 的 `result(A)` |
| P8 | SDK 的 Query 对象上有 `cancelAsyncMessage(uuid)`（按 uuid 撤掉一条还在排队的消息，已被取走则不生效），公开类型里没有声明 | `sdk.mjs`；`sdk.d.ts` 只有请求体 `SDKControlCancelAsyncMessageRequest` |

设计时没有实测的两种情形，实施后（2026-12-13）经 SuDuo 自己的运行时对真实 claude 补测：

| 编号 | 事实 | 证据 |
|---|---|---|
| P9 | A 不再调工具时连推 B、C：A 收口后 B、C 被合成一轮（C 的 `started` 出现在 B 那一轮里，只有一个结果） | `claude-midturn.real.ts` 的 `batch`：C 的证据落在 B 的回合上，回答同时满足两条 |
| P10 | Claude 自己接着干的回合（后台任务结束后自动继续）进行中推 B：同样在工具轮之间被取走并进那一轮 | 同上 `agent`：B 的证据落在 `trigger = agent` 的回合上 |
| P11 | `cancelAsyncMessage(uuid)` 对还排着的消息生效：它不再执行，当前回合不受影响 | 同上 `withdraw` |

探针已整理成 `client/server/test/claude-midturn.real.ts`（和 `room-deny-claude.real.ts` 同一类，手动跑、不进常规测试；`pnpm verify:claude-midturn [情形...]`），走的是 `ClaudeRuntime` 本身，断言的是 SuDuo 报出的事件。

## 三、现状

`infrastructure/runtime/claude/claude-runtime.ts`：

- `startTurn`：有回合在跑就 `session.queued.push(turn)`，否则 `dispatch`（第 340 行）。
- `dispatch`：记下 `activeTurnId`、发 `turn.started`、套用这一回合的档位与模型（可能重启查询）、把消息推进输入流。
- `finishTurn`：发收口事件，`session.queued.shift()` 取下一条 `dispatch`。
- `pump`：靠帧上的 `user_message_uuid(s)` 判断 `result` 是不是当前回合的；没有回合在跑而 Claude 自己开始干活时占住一个回合（`reserveAgentTurn`）。
- 消息的 `uuid` 就是 SuDuo 的回合 ID。

`application/message-service.ts`：会话里有回合在跑、没有排队项、来源是人、不要求单独成轮时（`canSteer`），不经调度器直接调运行时的 `startTurn`。

## 四、设计

### 4.1 契约

- `contracts/src/runtime.ts` 的 `StartTurnInput` 加 `mayJoinRunningTurn?: boolean`：调用方声明「这条消息可以并进正在跑的回合」。`message-service.ts` 只在 `canSteer` 分支置为 true。Codex、ACP 运行时不读它。
- `application/agents/catalog.ts`：Codex 与 Claude Code 的 `capabilities` 加上已有但一直没用的 `active_turn_guidance`。

### 4.2 Claude 运行时的状态

`ClaudeSession` 新增：

| 字段 | 含义 |
|---|---|
| `capabilities: Set<string>` | 当前查询 `system/init` 报的能力；新开查询时清空 |
| `handed: QueuedTurn[]` | 已经推给 Claude、还没着落的消息，按交出的先后 |
| `joined: Set<string>` | 并进当前回合的消息 uuid；回合收口时清空 |
| `awaitingStart: QueuedTurn \| null` | 当前回合是从 `handed` 接过来的、Claude 还没报 `started`（4.4） |
| `sending: boolean` | 当前回合自己的消息还没推出去（`dispatch` 里套设置、等查询起来的那一段）；这期间不直接交，免得后来的消息抢在它前面 |
| `withdrawing: Set<string>` | 我们正在撤回的消息 uuid：随后到的 `cancelled` 据此记成「人停的」而不是「Claude 丢的」 |
| `stopOnStart: Set<string>` | 没法按条撤回时记下的「开始就停」（4.6） |
| `reclaiming: Set<string>` | 换档后正在收回的消息 uuid：随后到的 `cancelled` 不是终态（4.3） |
| `unhandledTimer` | Claude 报空闲后等「接过来的那一轮开始」的计时（4.4） |

`QueuedTurn` 加 `clientTurnId`、`mayJoin`、`resent`、`acknowledged`（Claude 报过 `queued`，即确认收到）、`freshQuery`（从 Claude 手里收回来的，发出时换一条新查询）。

不变式：`activeTurnId === null` 时 `handed` 一定为空（4.4 保证）。

### 4.3 收到消息时走哪条路

```
startTurn(input)
 ├─ 没有回合在跑                         → dispatch（同今天）
 ├─ 可以直接交（下表全部满足）           → handed.push(turn)；input.push(turn.message)
 └─ 否则                                 → queued.push(turn)（同今天）
```

可以直接交的条件（对应需求 R3）：

| 条件 | 不满足时的原因 |
|---|---|
| `input.mayJoinRunningTurn === true` | 不是人直接发的，或要求单独成轮 |
| 查询活着：`session.query !== null && session.input !== null && session.starting === null` | 正在启动 |
| `capabilities` 含 `msg_lifecycle_v1` | 老版本 claude，认不出结果 |
| 当前回合不是「占住还没报出」的那种（`!(agentTurn && !agentAnnounced)`） | 保持现有的占住逻辑 |
| `session.queued.length === 0 && !session.sending` | 前面有在等的，或当前回合自己的消息还没推出去，保持先后 |
| 这一条的档位和会话当前的一致，不需要重启查询也不换模型：`turn.approvalMode === session.approvalMode`、`sameQueryShape(queryMode, turn.approvalMode)`、接入指纹与 Skill 指纹没变、`turn.model` / `turn.effort` 没变 | 这些只能在回合开始时套用 |

四个审批档的查询启动方式各不相同（`claude-permissions.ts` 的 `sameQueryShape`：只读、完全访问、自动、询问各一种），所以运行中换档之后 `queryMode` 与新档位对不上，直到当前回合结束，后面发的消息都落回 `queued`。`setApprovalMode` 对当前回合的实时效果（`canUseTool` 读最新的 `session.approvalMode`）不变。

**交出之后才换档**（评审发现的回归，已修）：消息在 `handed` 里时换档，原实现在回合收口时照样把它接成下一轮，它会整轮跑在旧档位的查询里（比如换成只读后仍按完全访问跑）。现在两道：

- `setApprovalMode` 里先 `reclaimHanded`：对 `handed` 逐条 `cancelAsyncMessage`，撤回来的放回 `queued` 队首并标 `freshQuery`；期间到的 `cancelled` 帧因为在 `reclaiming` 里而不给终态。撤不回的（正被并入）归当前回合。
- `finishTurn` 接下一轮之前核对 `fitsQuery`（档位、接入指纹、Skill 指纹与活着的查询一致）：对不上就不接，关掉查询（`handed` 经 `recoverHanded` 回到 `queued`），照常 `dispatch`——和原来排在 `queued` 里时「开回合前重启查询」是同一个结果。这一道不依赖 `cancelAsyncMessage`，也覆盖交出之后接入、Skill 变了的情况。

### 4.4 认结果

`pump` 在翻译之前先处理状态帧（`type === "command_lifecycle"`，不交给翻译器）：

| 帧 | 条件 | 动作 |
|---|---|---|
| `started` | uuid 在 `handed` 里 | **并入**：从 `handed` 拿掉，加入 `joined`，在当前回合上发一条 `userMessage` 证据（4.5） |
| `started` | uuid 是 `awaitingStart` | 清掉 `awaitingStart`（它已经真的开始了） |
| `queued` | uuid 在 `handed` 里或是 `awaitingStart` | 记 `acknowledged`（下面的空闲兜底用） |
| `cancelled` | uuid 在 `handed` 里，是我们撤回的（在 `withdrawing` 里） | 从 `handed` 拿掉，发 `turn.interrupted`（和今天「排队中的回合被拿掉」同一种事件） |
| `cancelled` | uuid 在 `handed` 里，Claude 自己取消的 | 从 `handed` 拿掉；在它自己的回合 ID 上发一条 `userMessage` 证据（让失败和这条消息对得上、界面的重试找得到它），再发 `turn.completed`（failed，带说明，R6）。不经翻译器，它正记着当前回合 |
| `cancelled` | uuid 是 `awaitingStart` | 这一轮收口：我们撤回的记中断，否则记失败并带说明（R6） |
| 其他 | | 忽略 |

回合收口（`finishTurn`）改成：

```
发收口事件；清 joined
 ├─ handed 不为空  → 取第一条接成当前回合：记 activeTurnId、发 turn.started 与它的 userMessage 证据、
 │                    记 awaitingStart；不套用设置、不再推消息（Claude 手里已经有了）
 └─ 否则           → queued.shift() → dispatch（同今天）
```

为什么在 A 收口的同一刻就把 B 接成下一轮，而不是等 `lifecycle B started`：

- 账本里的事件次序和今天完全一样（A 的终态紧跟 B 的 `turn.started`），调度器补登记、前端排队的「没有回合在跑才出队」都不会看到一个空档。
- 不依赖 P4 观察到的帧次序。
- 依据是 P4、P5：A 收口时还在 Claude 队列里的消息，接着就会被它当作下一轮。

两处兜底，都落在「说不出来而不是说错」：

- **以 `result` 的名单为准**：A 的 `result.user_message_uuids` 里出现了还在 `handed` 里的 uuid（状态帧漏了或晚了），在发 A 的终态之前按并入处理。
- **Claude 空闲了却没处理**：`session_state_changed idle` 到来时 `awaitingStart` 还在，就开始计时（默认 10 秒，`unhandledGraceMs`）；到点它仍没开始、而且 Claude 确认收到过它（`acknowledged`），这一轮以失败收口并说明「Claude Code 没有处理这条消息」（R6）。期间它开始了（`started` 或带它 ID 的帧）或 Claude 又报在跑，计时作废。不当场下结论，是因为这次空闲可能是它取走消息之前报的，也可能正是让上一轮「没给 result 就空闲」收口的那一次（原实现会在同一帧里把刚接过来的消息判成没处理，评审发现）。P4、P5、F10 表明正常流程里 A 与 B 之间不会出现空闲。

帧归属的两处判断改为认 `joined`：`replyStamps(message)` 里出现当前回合 ID **或 `joined` 里的 uuid**，都算当前回合的帧（影响 `turnSeen` 与 `answersTurn`）。多条排队消息被 Claude 合成一轮时，帧上带的是最后一条的 uuid，靠这一条才对得上。

### 4.5 证据条目

和 Codex 同形，供三处下游使用：

```
{ type: "item.completed",
  payload: { threadId, turnId: <真正收下它的回合>,
             item: { type: "userMessage", id: "user:" + <消息 uuid>, clientId: <clientTurnId>, content: [] } } }
```

- 开回合的消息：`dispatch` 与「从 `handed` 接成下一轮」时，在 `turn.started` 之后发一条。
- 并入的消息：`lifecycle started` 时发在当前回合上。

开回合的消息也要发，是因为前端的规则是「回合内最早的 `userMessage` 条目 = 已作为新一轮，其余 = 已并入」。只给并入的发，它会被当成最早的一条而判错。

### 4.6 停止与撤回

`interrupt(input)`：

| 目标 | 动作 |
|---|---|
| 当前回合，且已经开始 | `query.interrupt()`，不带 `cancelQueued`（R4，P5）：`handed` 里的消息留在 Claude 手里，A 收口时接成下一轮 |
| 当前回合，但还是 `awaitingStart` | `cancelAsyncMessage(uuid)`；撤掉了就以中断收口；没撤掉（已被取走）再 `query.interrupt()` |
| 在 `handed` 里 | `cancelAsyncMessage(uuid)`；撤掉了就从 `handed` 拿掉并发 `turn.interrupted`；没撤掉说明正在被并入，按今天「不认识的回合」报 `no active turn`（中断服务当作已停，随后的并入证据会把这条消息归到真正的回合） |
| 在 `queued` 里 | 同今天 |

`cancelAsyncMessage` 不在公开类型里（P8）：用和 `stopTask` 一样的写法探测；探测不到、或调用本身出错时，对目标记一个「开始就停」的标记，它被接成下一轮、真的开始时立刻中断；它还没开始查询就没了，按停止给终态、不再重发。

`await` 撤回的工夫状态可能变：目标在等待期间被接成了当前回合时，转到「当前回合」那几行处理，不按「不认识的回合」报。

`stopBackgroundTasks` 不改语义。

### 4.7 进程退出与重启（R5）

查询结束有两条路：我们关的（`closeQuery`）和进程自己退出（`pump` 结束）。两处都调同一个收回步骤：

- `handed` 里的消息按原顺序放回 `queued` 队首。之后照今天的流程在新查询里发出。
- `awaitingStart` 的那一轮（账本里已经开始，Claude 还没碰它）：在新查询里把它的消息重推一次，不重复发 `turn.started`。每条只重推一次（`resent`），再失败按今天的「启动失败」收口。
- 已经并入的（`joined`）随当前回合一起收口，不重发。

### 4.8 本机服务其余部分

- `message-service.ts`：`startNow` 多一个参数，把 `mayJoinRunningTurn` 传下去。
- 委派：不改。实施时核对到，主理发给子会话的消息来源是 `delegate`，而 `canSteer` 自 2026-12-02（讨论与会话互通，18478baf）起要求来源是 `user`，所以委派的消息一律经调度器、等子会话当前回合结束后单独成一轮，对哪家 Agent 都一样，走不到「直接交」这条路。`server-application.ts` 里的 `mergesIntoRunningTurn` 保持只对 Codex 为 true。人在 Claude 子会话里自己发的消息现在可能并进委派的那一轮；委派跟踪只认主理那条消息的 `clientTurnId` 证据，不受影响。
- 调度器：不改。并入的消息不占名额（和 Codex 一样）；接成下一轮的由现有的 `turnStarted` 补登记。

### 4.9 前端

- `event-projection/reducer.ts`：记下回合的触发来源（`turn.started` 的 `turn.trigger`）。归属规则加一条：所属回合是 Agent 自己接着干的（`trigger = agent`），这条消息一律算「已并入当前工作」。其余规则不动。
- `components/Composer.tsx`：运行中的提示按 `session.agent.capabilities` 是否含 `active_turn_guidance` 取两套文案（桌面与触屏各一句）；`i18n/messages/{zh-CN,en}/workbench.ts` 同步。
- `session/queue.ts`（R9）：
  - `pause(state, reason)`：只有 `user_stop`，且队列里没有待发项也没有在途项时，不进入暂停。`turn_failed`、`turn_interrupted` 照常进入：「本机队列里轮到了却开不起来」也用这两个理由，那时队列是空的，但暂停带着这条消息的去向，要留给人看。
  - 「只为拦下一条而设」的理由（`user_stop`、`turn_failed`、`turn_interrupted`、`restored`、`locale_switched`）在两处解除，条件都是待发项为空且没有在途项：`settled()`（待发项被删光或取回）；`reconcile()` 里在途项所属回合了结的分支。
  - 其余理由（`queue_dropped`、`send_rejected`、`send_uncertain`、`attribution_unconfirmed`）不动。
- `app/SessionRuntime.tsx`：
  - 出队之前先按当前投影对一次账（`reconcile`）再判断能不能出队。原来出队用的是对账之前的队列状态：回合以失败 / 中断收口的那一次渲染里，对账要暂停、出队却已经把下一条发了出去（原有问题，会话级用例复现）。
  - 点了停止、回合还没停下时入队的消息，入队后按 `user_stop` 暂停：点停止那一刻队列是空的、没有进入暂停，这样仍和「先排再停」一样留给人决定。
- `event-projection/shared.ts`：运行时的两句失败说明（「没有处理」「被取消」）认成一种失败原因 `notRun`，两种语言各有一句（`i18n/messages/{zh-CN,en}/timeline.ts`），不把英文原文留在中文界面上。
- 不新增、不改 `data-testid`。

## 五、关键决策与取舍

| 决策 | 选择 | 没选的 | 理由 |
|---|---|---|---|
| 怎么知道并入了 | 状态帧 `started` 实时认，`result` 的名单兜底 | 只看 `result` 名单 | 只看名单要等这一轮结束才知道，消息会一直显示「已提交」，人不知道补充有没有被收下 |
| 老版本 claude | 保持今天的做法 | 推过去、靠帧上的 uuid 猜 | 没有状态帧就分不清并入与排队，宁可晚发也不标错 |
| 停止时排队的消息 | 留着，接成下一轮 | `cancelQueued` 一并取消 | 用户口径「不做强制动作」；和今天的表现一致；人可以再停一次 |
| 需要重启查询的消息 | 等当前回合结束 | 立刻重启 | 重启会打断正在跑的回合 |
| 委派的并入兜底 | Claude 不启用 | 和 Codex 一样启用 | 见 4.8，启用反而会提前收口 |
| 提示怎么区分 Agent | 用已有的能力名 `active_turn_guidance` | 新增字段 | 这个能力名本来就是为此留的，一直没人用 |

## 六、一致性边界（ADR-0004）

没有新增拒绝式守卫。4.3 的条件不满足时是延后，不是拒绝。4.7 的重推只针对 Claude 还没碰过的消息，已并入的不重发，不会让同一条消息被执行两次；重推以一次为限，之后如实报失败。4.4 的两处兜底都是告知。

## 七、分片

改动集中，一次交付，按下面的顺序做：

1. 契约与能力声明（4.1）、`message-service` 传参（4.8）。
2. Claude 运行时（4.2–4.7）与单元测试。
3. 前端：归属规则、输入框提示、排队面板（4.9）。
4. 真实 CLI 验证（第八节）与文档收尾（`claude-runtime.ts` 里「后来的排在 queued 里」的注释、`session-projection.ts` 头注释、`多Agent接入与协作-技术设计.md` 里「Claude / ACP 排队」的描述）。

## 八、测试策略

单元（`server/test/claude-runtime.test.ts`，用现有的假 SDK 补发状态帧）：

- 并入：运行中发 B → 推进输入流 → `started` → 当前回合上出现 B 的证据；`result` 名单含 A、B → 只收口一次。
- 成为下一轮：`result(A)` → A 的终态之后紧跟 B 的 `turn.started` 与证据；`started` 之后的帧归 B。
- 多条合成一轮：B、C 都在 `handed`，A 收口后 B 接成当前回合，`started(C)` 记为并入 B；带 C 的 uuid 的帧与 `result` 归 B。
- 4.3 每个条件各一例回退到 `queued`；现有「占住期间发的消息排在后面」用例保持通过。
- 停止：三种目标各一例；`cancelAsyncMessage` 探测不到时的「开始就停」。
- 进程退出：`handed` 放回并在新查询里发出；`awaitingStart` 重推一次；第二次失败收口。
- 兜底：名单里有而状态帧没来；空闲时 `awaitingStart` 还在。

其余：

- `message-service` 测试：只有 `canSteer` 分支带 `mayJoinRunningTurn`。
- 委派测试：Claude 子会话的补充并入时委派在那一轮结束时收口；成为下一轮时不被提前收口。
- 前端：`reducer` 归属（含 `trigger = agent`）、`queue` 的暂停规则、`composer-queue` 的面板显示、输入框提示。
- 真实 CLI（手动，`server/test/claude-midturn.real.ts`）：需求验收 1–3，加上第二节里没测到的两种情形。
- 质量门：`client/` 下 `pnpm typecheck`、`pnpm lint`、`VITEST_MAX_WORKERS=3 pnpm test`；改了前端后跑 `pnpm testid:check`。

## 九、风险

| 风险 | 影响 | 应对 |
|---|---|---|
| 状态帧不在 SDK 的公开类型里，将来可能变 | 认不出并入 | 以能力名 `msg_lifecycle_v1` 为开关；`result` 名单兜底；没有能力名就走今天的路 |
| 「A 收口时还排着的消息一定是下一轮」不成立（比如 Claude 先插进一段自己的后台续做） | 那段输出记到了 B 的回合里 | 现有的「不是这个回合的 result 不收口」逻辑继续生效，B 等到自己的 `result` 才收口；真实 CLI 补测这种情形 |
| 并入只发生在工具轮之间，长思考期间消息一直是「已提交」 | 人以为没发出去 | 这是 Claude 自己的行为；提示文案写「来得及就并入」，不承诺立刻 |
| Claude Code 会话的普通消息从「已提交」变成「已作为新一轮」 | 界面观感变化 | 和 Codex 一致，需求 R2 已写明 |

## 十、实施记录（2026-12-13）

按第七节的顺序一次做完。和设计相比的出入都已写回上面各节，汇总如下：

| 出入 | 原因 |
|---|---|
| 多了 `sending`、`withdrawing`、`acknowledged` 三个状态（4.2） | 自查时发现的三个次序问题：当前回合的消息还没推出去时后来的消息会抢先；撤回后 Claude 报的 `cancelled` 分不清是谁取消的；Claude 收到消息之前报的空闲会被误当成「没处理」 |
| 档位与会话当前不一致的消息不直接交（4.3） | 档位只在回合开始时套用；运行中切档走 `setApprovalMode`，不受影响 |
| Claude 自己取消的消息：先发证据再报失败（4.4） | 否则失败的回合和消息对不上，界面的重试找不到这条消息 |
| 委派的消息走不到「直接交」（4.8、需求 R7） | `canSteer` 只认来源是人的消息，设计时看漏了；没有为此改 `message-service` |
| 排队面板的解除规则比设计细（4.9） | 原设计会把「轮到了却开不起来」的说明一起解除，既有用例拦住了 |
| 失败说明加了两种语言的文案（4.9） | 运行时的说明是英文原文，中文界面上不该直接露出 |

验证：

- 真实 CLI（Claude Code 2.1.337，haiku）：`pnpm verify:claude-midturn` 十种情形全部通过——并入、成为下一轮、停止只停当前轮、只撤回排着的一条、还有工具要跑时连发两条、不再调工具时连发两条（合成一轮）、并入 Claude 自己接着干的回合、它自己接着干的回合不再调工具时发的成为下一轮、交出之后换档被收回、进程被结束后重发。
- 单元：`server/test/claude-runtime.test.ts` 新增 15 例，`message-scheduling.test.ts` 新增 1 例；前端 `queue`、`reducer`、会话级排队、输入框提示、失败说明各有新增。三处守卫（`sending`、接下一轮前核对设置、空闲后等待）做过变异检查，去掉后对应用例失败。
- 质量门：`client/` 下 `pnpm typecheck`、`pnpm lint`、`VITEST_MAX_WORKERS=3 pnpm test`、`pnpm testid:check` 通过。
- gate-c（本机虚拟机，Codex 会话）：`v2-user-path`、`queue-auto-dispatch`、`stop-pauses-queue` 通过；`stop-pauses-queue` 的断言按 R9 改过（排队项删光后暂停自己解除，不再点「恢复」）。

独立评审（只读 subagent）之后的修改：

| 评审发现 | 处理 |
|---|---|
| 交出之后再换档，接成下一轮时不再按新档位重启查询（权限回归，确认） | 已修，见 4.3；单元 + 真实 CLI |
| 让上一轮以空闲收口的那一帧，会把刚接过来的消息当场判成「没有执行」（存疑 → 代码上确认） | 改成空闲后等 10 秒，见 4.4；评审点名的「它自己接着干的回合不再调工具时发消息」用真实 CLI 测过 |
| 点停止时队列为空，停下之前排进来的消息会被自动发出（很可能 → 用例复现） | 已修，连同原有的出队竞态，见 4.9 |
| `interrupt` 对交出去的消息：等撤回的工夫状态变了没有复查；撤回调用出错被当成已取走；「开始就停」在查询没了之后失效 | 已修，见 4.6 |
| 文档说 ask ↔ auto 换档不挡后面的消息，实现会挡 | 文档写错，已按实现改（4.3、需求 R3） |

没做的：

- 第八节列的委派测试没有另写（委派的消息走不到这条路，见 4.8）。
- 没有在运行着的应用里逐项走查 Claude 会话的界面（归属标签、输入框提示只有前端测试；排队面板另有 gate-c 步骤）。
- 老版本 claude（不报消息状态）的回退只有单元测试，没有找一个老版本实测。
- 评审提到、没有验证的一种次序：当前回合里有后台子 Agent 在跑时，Claude 的 `result` 可能被扣住、空闲的时机不同。空闲兜底已改成等待，不会当场误判，但这种情形没有实测。
- 记了「开始就停」的消息随后被并进当前回合：停止请求不再生效（它已经归那一轮），调用方此前已得到成功的答复。只在没法按条撤回时出现，现在的 claude 能撤回，没有处理。
