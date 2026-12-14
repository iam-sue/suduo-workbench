export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type EventSource = string;

export interface ThreadRef {
  runtimeId: string;
  runtimeKind: "codex" | "orchestrator" | string;
  threadId: string;
}

export interface TurnRef {
  threadId: string;
  turnId: string;
}

export type KnownEventType =
  | "thread.attached"
  | "thread.started"
  | "thread.status-changed"
  | "message.submitted"
  | "message.delta"
  | "item.started"
  | "item.completed"
  | "command.output-delta"
  | "file.patch-updated"
  | "turn.started"
  | "turn.completed"
  | "turn.interrupted"
  | "turn.start-failed"
  /** 这条消息的回合在排队（这个会话上一轮还没开起来或还排着，多 Agent 协作 S8）。 */
  | "turn.queued"
  /** 排队中的回合被取消（没有开始）。 */
  | "turn.dequeued"
  /** 这个会话发起的委派有了变化（载荷是 DelegationDto，委派卡片取同一委派最新的一条）。 */
  | "delegation.updated"
  | "review.updated"
  /** 共享对象草稿有了变化（载荷是 SharedDraftDto，多 Agent 协作 S11）。 */
  | "shared_draft.updated"
  /** 会话自动改了名（第一条消息占位或 Agent 起的名，需求「会话自动命名」）：载荷 { title, source }，界面重取会话。 */
  | "session.title-updated"
  | "approval.requested"
  | "approval.resolved"
  | "approval.orphaned"
  | "approval.delivery-failed"
  | "workspace.changed"
  | "runtime.warning"
  | "runtime.error"
  | "runtime.recovery-required"
  | "runtime.unknown"
  /** turn/plan/updated：本回合计划的完整快照（取最新即可）。 */
  | "plan.updated"
  /** item/plan/delta（Codex 标注实验性）：计划条目的流式增量，拼接结果不保证等于最终条目。 */
  | "plan.delta"
  /** item/reasoning/summaryTextDelta：推理摘要的流式增量。 */
  | "reasoning.summary-delta"
  /** item/reasoning/summaryPartAdded：推理摘要开始新的一段。 */
  | "reasoning.summary-part-added"
  /** item/reasoning/textDelta：原始推理正文增量（仅部分模型提供）。 */
  | "reasoning.text-delta"
  /** thread/tokenUsage/updated：线程累计与最近一次请求的 token 用量。 */
  | "usage.updated"
  /** item/mcpToolCall/progress：MCP 工具调用的过程进度。 */
  | "tool.progress"
  /** thread/settings/updated：线程当前生效的模型、推理强度、审批与沙箱设置。 */
  | "thread.settings-updated"
  /** model/rerouted：本回合被服务端改派到另一个模型。 */
  | "model.rerouted"
  /** 会话后台任务（后台子 Agent、后台命令等）的完整活跃快照。 */
  | "background.tasks-updated"
  /** 运行时派生了归属本会话的子 Agent 线程（Codex CollabAgent 等），供账本入库前绑定子线程。 */
  | "thread.subagent-attached";

/**
 * 历史接口（`/events/history`）默认不返回的过程性事件。它们照常入账，SSE 实时照常逐条交付；
 * 但取历史时最终状态由对应条目的 `item.completed` 完整内容重建
 * （agentMessage.text、commandExecution 输出、reasoning.summary、plan.text、mcpToolCall 结果），
 * 逐字增量只会把历史页撑满。例外：所属条目还没有 `item.completed`（正在输出，或回合被中断时没写完）
 * 的增量照常返回——那时它们是内容的唯一来源。
 */
export const BACKFILL_OMITTED_EVENT_TYPES = [
  "message.delta",
  "command.output-delta",
  "plan.delta",
  "reasoning.summary-delta",
  "reasoning.summary-part-added",
  "reasoning.text-delta",
  "tool.progress",
] as const satisfies readonly KnownEventType[];

/**
 * 只关心最新值的快照事件：每条都是完整快照，历史接口只返回请求区间内的最后一条，
 * 仍能重建出最终值。
 */
export const BACKFILL_LATEST_ONLY_EVENT_TYPES = [
  "usage.updated",
  "background.tasks-updated",
] as const satisfies readonly KnownEventType[];

/**
 * 界面只看「最后一条」的状态事件（上下文用量、后台任务、线程当前设置）。取最新一页历史时，
 * 它们的最后一条若比这一页更早，放在 `SessionEventsHistoryPage.sticky` 里一并返回，
 * 第一屏的状态不必等更早的历史补齐。
 */
export const HISTORY_STICKY_EVENT_TYPES = [
  ...BACKFILL_LATEST_ONLY_EVENT_TYPES,
  "thread.settings-updated",
] as const satisfies readonly KnownEventType[];

/**
 * `GET /api/v1/sessions/:sessionId/events/history` 的一页：请求区间里**最新**的一页，按序号升序。
 * 打开会话先取最新一页接上实时，更早的由前端从新到旧一页页补。
 */
export interface SessionEventsHistoryPage {
  events: EventEnvelope<string, JsonValue>[];
  /** 查询时账本最后一条的序号；不给 before 时前端从这里接 SSE。 */
  through: number;
  /** 区间里这一页之前还有没有事件：true 时（after，events[0].seq）还没取。 */
  more: boolean;
  /** 只在不给 before 时有：比这一页更早的 `HISTORY_STICKY_EVENT_TYPES` 最后一条。 */
  sticky?: EventEnvelope<string, JsonValue>[];
}

export type BackgroundTaskKind = "agent" | "command" | "other";

export interface BackgroundTaskItem {
  taskId: string;
  kind: BackgroundTaskKind;
  title: string;
  detail?: string;
  startedAt?: number;
}

/** `background.tasks-updated` 的 payload：当前仍在跑的后台任务完整快照。 */
export interface BackgroundTasksUpdatedPayload {
  tasks: BackgroundTaskItem[];
  /** 最后一个后台任务刚结束、Agent 正在准备开启汇总回合首字时的短暂衔接标记。 */
  awaitingFollowup?: boolean;
}

/** Codex `TurnPlanStepStatus`，原样透传。 */
export type PlanStepStatus = "pending" | "inProgress" | "completed";

/** `plan.updated` 的 payload（另带原生 threadId / turnId 与 extensions.codex）。 */
export interface PlanUpdatedPayload {
  explanation: string | null;
  plan: Array<{ step: string; status: PlanStepStatus }>;
}

/** `plan.delta` 的 payload。 */
export interface PlanDeltaPayload {
  itemId: string | null;
  delta: string;
}

/** `reasoning.summary-delta` 的 payload。 */
export interface ReasoningSummaryDeltaPayload {
  itemId: string | null;
  delta: string;
  summaryIndex: number | null;
}

/** `reasoning.summary-part-added` 的 payload。 */
export interface ReasoningSummaryPartAddedPayload {
  itemId: string | null;
  summaryIndex: number | null;
}

/** `reasoning.text-delta` 的 payload。 */
export interface ReasoningTextDeltaPayload {
  itemId: string | null;
  delta: string;
  contentIndex: number | null;
}

/** Codex `TokenUsageBreakdown`。 */
export interface TokenUsageBreakdown {
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

/** Codex `ThreadTokenUsage`：total 为线程累计，last 为最近一次模型请求。 */
export interface ThreadTokenUsage {
  total: TokenUsageBreakdown;
  last: TokenUsageBreakdown;
  modelContextWindow: number | null;
}

/** `usage.updated` 的 payload；tokenUsage 原样透传 Codex 结构，缺失时为 null。 */
export interface UsageUpdatedPayload {
  tokenUsage: ThreadTokenUsage | null;
}

/** `tool.progress` 的 payload。 */
export interface ToolProgressPayload {
  itemId: string | null;
  message: string;
}

/**
 * SuDuo 写进账本的会话提示（`runtime.warning`，及 `runtime.recovery-required` 里断线重建那条）的种类，
 * 前端按它用看的人的语言渲染（中英双语技术设计 §4.3）：
 * - `thread-rebuilt`：会话的历史线程续不上，已自动重建线程。
 * - `unsupported-request`：Codex 发来 SuDuo 还不支持的请求，已跳过或替你拒绝；`params.method` 是请求方法名。
 * - `connection-rebuilt`：与 Codex 的连接断开并已重建（`runtime.recovery-required`）。
 * - `room-run-events-truncated`：共享 Agent 任务的执行过程太长，中间省略了 `params.omitted` 条记录。
 */
export type RuntimeNoticeCode =
  | "thread-rebuilt"
  | "unsupported-request"
  | "connection-rebuilt"
  | "room-run-events-truncated"
  /** Agent 自己的会话记录找不到了（被清理或项目目录变了），只能新开；params.agent 为 Agent 名。 */
  | "agent-history-missing"
  /** 接入（A2）改了，但还有这家 Agent 的回合在跑，这一回合仍用之前的接入；都结束后下一条消息起用新的。params.agent 为 Agent 名。 */
  | "access-change-pending"
  /** 回合开始前没能把 Agent 切到所选的模型 / 推理强度（它没列出这个值或切换失败），这一回合用它当前的。params.agent、params.value。 */
  | "model-switch-failed"
  /** Agent 的进程重启或退出了（换权限档、换 Skill、改接入、后台任务等太久，或它自己退出），它正在跑的后台任务一起结束了。params.agent、params.count。 */
  | "agent-background-tasks-ended"
  /** SuDuo 上次退出时会话里最后一轮还没结束：Agent（连同它的后台任务）随之停了，启动时把那一轮记为已停止。无 params。 */
  | "turn-ended-by-restart";

/**
 * 带 code 的会话提示 payload：`message` 是英文兜底，给认不出 code 的旧客户端看。
 * 旧事件没有 code（文字是当时写下的中文），前端照原文显示。
 */
export interface RuntimeNoticePayload {
  code: RuntimeNoticeCode;
  message: string;
  params?: Record<string, string | number>;
}

export interface EventEnvelope<
  TType extends string = KnownEventType,
  TPayload extends JsonValue = JsonValue,
> {
  schemaVersion: 1;
  seq: number;
  eventId: string;
  sessionId: string;
  source: EventSource;
  type: TType;
  payload: TPayload;
  threadRef: ThreadRef | null;
  turnRef: TurnRef | null;
  ts: number;
}

export interface RuntimeEvent<
  TType extends string = string,
  TPayload extends JsonValue = JsonValue,
> {
  source: EventSource;
  type: TType;
  payload: TPayload;
  threadRef: ThreadRef | null;
  turnRef: TurnRef | null;
  ts: number;
  dedupeKey?: string;
  sessionHint?: string;
}

export type RuntimeEventDraft<
  TType extends string = string,
  TPayload extends JsonValue = JsonValue,
> = RuntimeEvent<TType, TPayload>;
