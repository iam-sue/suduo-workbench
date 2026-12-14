import type { ProjectPlaybook } from "@suduo/cloud-contracts";
import type { ApprovalDecision } from "./runtime.js";
import type {
  EventEnvelope,
  JsonValue,
  ThreadRef,
  TurnRef,
} from "./events.js";
import type { ApprovalMode, ReasoningEffort, RuntimeApprovalMode } from "./config.js";
import type { CheckpointKind, Locale } from "./i18n.js";
import type { AgentCapability } from "./agents.js";
import type { SessionCapabilitiesDto } from "./capabilities.js";
import type { RemoteAccessErrorCode } from "./remote-access.js";
import type { AttentionItemKind, PushErrorCode } from "./attention.js";

export type ErrorCode =
  | "VALIDATION_ERROR"
  | "NOT_FOUND"
  | "ORIGIN_REJECTED"
  | "IDEMPOTENCY_CONFLICT"
  | "IDEMPOTENCY_INDETERMINATE"
  | "VERSION_CONFLICT"
  | "PROJECT_HAS_ACTIVE_SESSIONS"
  | "SESSION_NOT_ACTIVE"
  | "SESSION_PROJECT_MISMATCH"
  | "SESSION_HAS_NO_PRIMARY_THREAD"
  | "SESSION_PRIMARY_THREAD_AMBIGUOUS"
  | "APPROVAL_NOT_PENDING"
  | "APPROVAL_ALREADY_DECIDED"
  | "RUNTIME_UNAVAILABLE"
  | "RUNTIME_REQUEST_FAILED"
  /** 这家 Agent 没装或没登录（多 Agent，ADR-0014 / ADR-0016）；details 带 agentId 与 reason。 */
  | "AGENT_NOT_READY"
  /** 语音输入不可用（本机没装 agy 或 agy 不可用）；details 带 reason。 */
  | "VOICE_UNAVAILABLE"
  /** 语音转写失败（agy 报错、超时或没给出文字）；录音不丢，可以重试。 */
  | "VOICE_TRANSCRIBE_FAILED"
  | "SHUTDOWN_UNAVAILABLE"
  /** 本机接口要口令（ADR-0026）：没带会话 Cookie 或脚本口令。页面据此显示「请从 SuDuo 启动入口打开」。 */
  | "LOCAL_AUTH_REQUIRED"
  | RemoteAccessErrorCode
  /** 远程访问需要已配对设备凭据（Cookie `suduo_device` 无效或缺失）。 */
  | "REMOTE_DEVICE_REQUIRED"
  /** 远程访问未连接，无法生成配对码。 */
  | "REMOTE_ACCESS_NOT_CONNECTED"
  | PushErrorCode;

export interface ErrorResponse {
  error: {
    code: ErrorCode;
    message: string;
    requestId: string;
    details?: Record<string, unknown>;
  };
}

export interface CursorPage<T> {
  items: T[];
  nextCursor: string | null;
}

export interface CursorQuery {
  cursor?: string;
  limit?: number;
}

export interface CreateProjectRequest {
  rootPath: string;
  name?: string;
}

export interface ProjectDto {
  id: string;
  name: string;
  rootPath: string;
  state: "active" | "removed";
  createdAt: number;
  updatedAt: number;
  lastOpenedAt: number | null;
  version: number;
}

export interface ListProjectsQuery extends CursorQuery {
  state?: "active" | "removed" | "all";
}

export type ListProjectsResponse = CursorPage<ProjectDto>;

export interface UpdateProjectRequest {
  name?: string;
  state?: "active";
}

export interface ThreadBindingDto {
  bindingId: string;
  threadRef: ThreadRef;
  role: string;
  ordinal: number;
  primary: boolean;
  state: "attached" | "detached" | "error";
}

export interface SessionDto {
  id: string;
  projectId: string;
  title: string;
  state: "starting" | "active" | "error" | "archived" | "deleted";
  /** 会话用途只用于展示和快捷入口，不形成业务任务或独立状态。 */
  purpose: SessionPurpose;
  /** 会话级审批模式（含只读，多 Agent S5），切换后下个回合生效。 */
  approvalMode: RuntimeApprovalMode;
  /**
   * 会话级模型，切换后下个回合生效；null = 跟随全局默认
   * （Codex config.toml 的 model，未配置时为 model/list 的默认模型）。
   */
  model: string | null;
  /**
   * 会话级推理强度，切换后下个回合生效；null = 跟随全局默认
   * （config.toml 的 model_reasoning_effort，未配置时为模型自身默认）。
   */
  reasoningEffort: ReasoningEffort | null;
  /**
   * normal = 普通会话；room_task = 共享 Agent 在所有者本机执行房间 @ 任务的隐藏会话（ADR-0009），
   * 由房间触发、回答发回房间，会话页只读。
   */
  kind: SessionKind;
  /** 会话用的 Agent（ADR-0014）；老会话为 codex。 */
  agentId: string;
  /** 这家 Agent 的名字与能力（配置表里的静态信息，界面据此显示名字、隐藏做不到的入口）；旧服务端不返回。 */
  agent?: SessionAgentDto;
  createdAt: number;
  updatedAt: number;
  lastActivityAt: number | null;
  version: number;
  threads: ThreadBindingDto[];
  /**
   * 会话图（多 Agent 协作 S7，ADR-0017）：父会话、根会话（null = 自己就是根）与和父会话的关系；
   * 没有关系时都为 null。旧服务端不返回。
   */
  parentSessionId?: string | null;
  rootSessionId?: string | null;
  relation?: SessionRelation | null;
  /**
   * 会话在独立工作目录里干活（并行试做的 worktree，多 Agent 协作 S10）时的目录；在项目目录里干活时不带。
   * 界面据此不给「回到开始前」（检查点是原目录的）。
   */
  workspacePath?: string;
  /** 开场说明里注入的项目 AI 规范版本（多 Agent 协作 S11）；没注入不带。界面据此提示有新版本。 */
  rulesVersion?: number;
  /**
   * 只有单个会话的详情带：这个会话的开场说明里带了哪些项目知识（需求「项目记忆、知识库与工作方式」4.5，KV1）。
   * 没有记录（这个功能之前建的会话、旧服务端）时不带——那是「不知道」，不是「没带」。
   */
  opening?: SessionOpeningDto;
  /** 只有单个会话的详情带：接续自哪个会话、被哪些会话接着做（需求 4.2「两个会话互相显示」）。 */
  links?: SessionLinksDto;
  /** 只有单个会话的详情带：本会话挂了哪些能力（能力层一期，需求 4.4）。旧服务端不返回。 */
  capabilities?: SessionCapabilitiesDto;
  /** 分工（主理与执行 4.12）：lead = 主理 + 执行；单独做不带。 */
  workMode?: "lead";
  /** 执行 Agent（workMode = lead 时带）。 */
  workerAgentIds?: string[];
}

/** 与父会话的关系：委派、接着做、评审、试做。 */
export type SessionRelation = "delegate" | "continue" | "review" | "trial";

/** 关系另一头的会话（标题、Agent 名、状态，界面显示「接续自 Claude Code · 导出接口」）。 */
export interface SessionLinkDto {
  id: string;
  title: string;
  agentId: string;
  agentName: string;
  state: SessionDto["state"];
}

export interface SessionLinksDto {
  continuedFrom: SessionLinkDto | null;
  continuedBy: SessionLinkDto[];
  /** 往下的会话（委派、接着做……含孙辈，不含已删除）有几个；删除时据此询问是否连带。旧服务端不返回。 */
  descendantCount?: number;
  /**
   * 派出去的委派子会话有几个（不含已删除）：大于 0 时会话页一打开就按组内会话默认显示「成员」，
   * 不必等成员数据回来再切（成员栏二期）。旧服务端不返回。
   */
  delegateCount?: number;
}

export interface SessionAgentDto {
  displayName: string;
  readOnlyCapable: boolean;
  capabilities: AgentCapability[];
}

export type SessionPurpose =
  | "general"
  | "pm_requirement"
  | "backend"
  | "fe_ui"
  | "fe_connect"
  | "test";

/**
 * 开会话时的选择（需求 4.2）：用哪家 Agent、审批档、模型与推理强度。都可不传：Agent 为 codex，
 * 审批档为设置里的默认档，模型与推理强度跟随默认。也是 POST /api/v2/requirements/:id/sessions、
 * /api/v2/projects/:id/sessions 的请求体。
 */
export interface SessionStartOptions {
  /** 用哪家 Agent 开工（ADR-0014）；不传为 codex。 */
  agentId?: string;
  /** 只读要这家 Agent 做得到（配置表 readOnlyCapable）；受部署上限约束。 */
  approvalMode?: RuntimeApprovalMode;
  model?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  /** 分工（主理与执行 4.12）：lead 且至少一个执行 Agent 才算数，否则按单独做。 */
  workMode?: "solo" | "lead";
  workerAgentIds?: string[];
}

export interface CreateSessionRequest extends SessionStartOptions {
  title?: string;
  /** 旧字段：只接受 codex-local；新调用方用 agentId。 */
  runtimeId?: string;
  purpose?: SessionPurpose;
}

export interface ListSessionsQuery extends CursorQuery {
  state?: "active" | "archived" | "deleted" | "all";
}

export type ListSessionsResponse = CursorPage<SessionDto>;

/**
 * PATCH /api/v1/sessions/:sessionId。后写生效（ADR-0004）：If-Match 即使带了也不比对。
 */
export interface UpdateSessionRequest {
  title?: string;
  state?: "active" | "archived";
  /** 含只读（这家 Agent 做得到时）。 */
  approvalMode?: RuntimeApprovalMode;
  purpose?: SessionPurpose;
  /** 显式模型（1–128 位，字母数字与 . _ : / -）；null = 恢复跟随全局默认。 */
  model?: string | null;
  /** 显式推理强度（REASONING_EFFORTS 之一）；null = 恢复跟随全局默认。 */
  reasoningEffort?: ReasoningEffort | null;
}

/** PUT /api/v1/sessions/:sessionId/work-mode：中途改分工（主理与执行 R26），从下一轮生效，进行中的委派照常跑完。 */
export interface SetSessionWorkModeRequest {
  workMode: "solo" | "lead";
  workerAgentIds?: string[];
}

/**
 * 会话运行态摘要：供左栏全列表徽标准确显示，服务端由账本与审批表推导，
 * 避免为每个会话单开 SSE。与 SessionDto.state（生命周期）是两个维度。
 */
export interface SessionRunStatusDto {
  sessionId: string;
  /** 有进行中的回合或后台子 Agent / 后台任务。 */
  running: boolean;
  /** 当前活跃的后台任务数（0 或缺省表示无后台任务）。 */
  backgroundTaskCount?: number;
  pendingApprovals: number;
  /** 最近一个回合的结局；从未跑过回合为 null。 */
  lastTurnOutcome: "completed" | "failed" | "interrupted" | null;
  lastActivityAt: number | null;
}

export interface SessionRunStatusResponse {
  items: SessionRunStatusDto[];
}

/** GET /api/v1/sessions 的查询参数（默认跨本机所有项目，可按远程项目过滤）。 */
export interface ListAllSessionsQuery extends CursorQuery {
  /** active = 启动中 / 活动 / 出错；archived = 已归档；all = 二者合并（不含已删除）。默认 active。 */
  state?: "active" | "archived" | "all";
  /**
   * normal = 普通会话（默认）；room_task = 房间共享 Agent 在本机执行任务的隐藏会话
   * （需求「项目聊天房间与共享 Agent」4.5 所有者视角）。
   */
  kind?: SessionKind;
  /**
   * 只列这个远程项目的会话：需求会话按需求所属项目、房间任务按房间所属项目、其余按代码目录映射；
   * 不属于任何远程项目的会话不出现。缺省不按项目过滤。
   */
  remoteProjectId?: string;
}

/** 会话种类：普通会话 / 房间任务会话。 */
export type SessionKind = "normal" | "room_task";

/** 房间任务会话对应的房间话题（kind=room_task 时给出）。 */
export interface SessionRoomTaskDto {
  remoteProjectId: string;
  roomId: string;
  roomName: string;
  threadRootId: string;
  /** 最近一次被 @ 的任务。 */
  lastRunId: string | null;
}

/** 会话所属本机项目；remoteProjectId 取需求会话引用，否则取项目映射，无关联为 null。 */
export interface SessionListProjectDto {
  id: string;
  name: string;
  rootPath: string;
  state: "active" | "removed";
  remoteProjectId: string | null;
}

/** 会话关联的远程需求（创建需求会话时的快照）；旧数据没有快照时 number / title 为 null。 */
export interface SessionListRequirementDto {
  remoteRequirementId: string;
  number: number | null;
  title: string | null;
}

/** 会话挂在外部看板（Lark）的哪一行（开会话时的快照；需求看板接入 Lark X4）。 */
export interface SessionListExternalItemDto {
  externalItemId: string;
  /** 短代号的数字（LK-12 的 12）。 */
  number: number | null;
  title: string | null;
  recordId: string;
  /** 这一行所在的表（换表后旧表的行带着它去详情页）。 */
  baseToken: string;
  tableId: string;
}

/** 最后一句话：空白已折叠，最长约 120 字（超出以 … 结尾）。 */
export interface SessionMessagePreviewDto {
  role: "user" | "assistant";
  text: string;
}

/** 上下文用量：最近一次请求占了多少 token、模型窗口多大（拿不到窗口为 null）。 */
export interface SessionContextUsageDto {
  usedTokens: number;
  contextWindow: number | null;
}

/** 会话列表行上的委派摘要（主理会话成员栏 R2）：只有派过工的会话带。 */
export interface SessionDelegationSummaryDto {
  /** 参与过的执行 Agent，按第一次委派的先后，去重。 */
  agentIds: string[];
  /** 排队或运行中的委派数。 */
  running: number;
  /** 已完成、没有结论、记了模型（新委派）的委派数。 */
  awaiting: number;
}

/** 跨项目会话列表项：在 SessionDto 之上加项目、需求、预览与运行态。 */
export interface SessionListItemDto extends SessionDto {
  project: SessionListProjectDto;
  /** 非需求会话为 null（只表示 SuDuo 的需求）。 */
  requirement: SessionListRequirementDto | null;
  /** 从外部看板（Lark）的一行开的会话；其余为 null。 */
  externalItem: SessionListExternalItemDto | null;
  kind: SessionKind;
  /** 非房间任务会话为 null。 */
  roomTask: SessionRoomTaskDto | null;
  /** 还没有任何文字消息时为 null。 */
  preview: SessionMessagePreviewDto | null;
  /** 语义同 SessionRunStatusDto；另带在跑时的开始时间与当前步骤（会话卡片用）。 */
  runStatus: Pick<SessionRunStatusDto, "running" | "backgroundTaskCount" | "pendingApprovals" | "lastTurnOutcome"> & {
    /** 这一轮什么时候开始的（毫秒）；没在跑为 null。 */
    runningSince?: number | null;
    /** 这一轮最近的一步，说成一句话（如「运行命令：npm test」「修改 cart.js」）；没在跑或取不到为 null。 */
    activity?: string | null;
  };
  /** 列表行上的委派摘要（主理会话成员栏 R2）：只有派过工的会话带。 */
  delegationSummary?: SessionDelegationSummaryDto;
  /** 未读（进行中看板与会话完成提醒）：一轮结束后还没看过；委派 / 评审子会话不带（结束记在上级上）。 */
  readState?: SessionReadStateDto;
  /**
   * 上级会话的标题（成员栏二期 R7.3）：只有接着做 / 委派 / 评审出来的会话带；上级已归档或删除也照样带，
   * 子会话单独显示时行上据此写「委派自 / 评审 / 接续自」。上级一条记录都没有时不带。
   */
  parentTitle?: string;
}

/** 一轮结束的结果（用户自己停止的不算结束）。 */
export type SessionFinishOutcome = "completed" | "failed";

export interface SessionReadStateDto {
  /** 一轮结束后还没在前台打开看过，或被手动标为未读。 */
  unread: boolean;
  /** 最近一次一轮结束（整棵树都停下）的时刻（毫秒）；从没有过为 null。 */
  finishedAt: number | null;
  outcome: SessionFinishOutcome | null;
}

/** 看板卡片上的一条「需要我」（取自 GET /api/v1/attention 的同一份，归到看板会话）。 */
export interface DeskNeedDto {
  id: string;
  kind: AttentionItemKind;
  summary: string;
  createdAt: number;
  /** 这一条所在的会话（可能是子会话）。 */
  sessionId: string;
}

/** 「进行中」看板卡片的当前状态（进行中看板状态手动管理 §3）：上面四列 + 下方折叠区两项。 */
export type DeskState = "needs_me" | "running" | "unread" | "active" | "parked" | "done";

/** 可手动设置的状态（「需要我」「在跑」是系统事实，不能手动设）。 */
export type DeskManualState = SessionMarkValue | "unread";

export const DESK_MANUAL_STATES: readonly DeskManualState[] = ["active", "parked", "done", "unread"];

/** 「进行中」看板的一项：一个看板会话（委派 / 评审子会话收进上级）。 */
export interface DeskItemDto {
  /** 复用会话列表项（含 runStatus、delegationSummary、readState）。 */
  session: SessionListItemDto;
  /** 整棵树（自己 + 委派 / 评审子会话）有没有在跑的（含后台任务）。 */
  treeRunning: boolean;
  /** 整棵树里最早开始在跑的时刻（毫秒）；没在跑为 null。 */
  treeRunningSince: number | null;
  /** 整棵树的「需要我」，最早的在前。 */
  needs: DeskNeedDto[];
  /** 会话列表的标记与备注（只存本机）：备注只给第一行。 */
  mark: { mark: SessionMarkValue | null; noteFirstLine: string | null; noteHasMore: boolean };
  /** 卡片当前状态（本机服务按规则算好下发，前端只按它分组）。 */
  state: DeskState;
  /** 状态来源：manual = 人的手动标记；system = 会话 / 需求 / 时间算出来的（只用于测试和排查）。 */
  stateSource: "manual" | "system";
}

/** POST /api/v1/desk/state：批量改看板卡片的状态（不做全成全败，返回实际改了的 id）。 */
export interface BatchSetDeskStateRequest {
  sessionIds: string[];
  state: DeskManualState;
}

export interface BatchSetDeskStateResponse {
  sessionIds: string[];
}

/** GET /api/v1/desk：看板四列（needs_me / running / unread / active）+ 折叠区（parked / done，30 天内最多 100 张）。 */
export interface ListDeskResponse {
  items: DeskItemDto[];
}

/** 提醒的原因：一轮完成 / 失败，或者等你确认。 */
export type DeskAlertKind = SessionFinishOutcome | "approval";

/**
 * GET /api/v1/desk/events（SSE，event 名即 type）：连上先发 snapshot，之后发单项更新、移除、「该提醒了」，
 * 以及「需要我」有变化（前端据此刷新 GET /api/v1/attention，不必再等轮询）。
 * 不做 Last-Event-ID 回放：重连靠快照对齐，断线期间的提醒不补（未读照样在快照里）。
 */
export type DeskStreamEvent =
  | { type: "desk.snapshot"; items: DeskItemDto[] }
  | { type: "desk.item"; item: DeskItemDto }
  | { type: "desk.removed"; sessionId: string }
  | {
      type: "desk.alert";
      /** 看板会话（子会话的提醒归到上级）。 */
      sessionId: string;
      kind: DeskAlertKind;
      /** 事件实际发生在哪个会话（子会话时与 sessionId 不同）：正看着它的也算「看着」。 */
      sourceSessionId: string;
      /** 去重用：同一个 key 只提醒一次。 */
      key: string;
      at: number;
    }
  | { type: "attention.changed" };

/** PUT /api/v1/sessions/:sessionId/unread */
export interface UpdateSessionUnreadRequest {
  unread: boolean;
}

/**
 * 按最后活动时间倒序（无活动按创建时间），同刻按 id 升序；nextCursor 为键集游标
 * （排序键 + id）。翻页期间有会话变活跃不会造成重复，但它会移到最前面、本轮后续页不再出现，
 * 需要重新拉第一页才能看到（前端收到会话事件后重取第一页即可）。
 */
export type ListAllSessionsResponse = CursorPage<SessionListItemDto>;

/**
 * 会话列表的置顶（会话列表按来源分组与置顶，本机迁移 030）：普通会话按会话置顶（session）；
 * 需求会话置顶的是整条需求——requirement = SuDuo 需求（远程需求 id），external_item = Lark 行（外部条目 id）。
 * 个人偏好，只存本机；会话归档、删除时本机服务清掉它的置顶，需求下的会话都归档或删除了也清掉这条需求的置顶。
 */
export type SessionPinKind = "session" | "requirement" | "external_item";

export const SESSION_PIN_KINDS: readonly SessionPinKind[] = ["session", "requirement", "external_item"];

export interface SessionPinDto {
  kind: SessionPinKind;
  targetId: string;
  pinnedAt: number;
}

/**
 * GET /api/v1/session-pins：全部置顶（不分项目，前端按列表里有的会话与需求对上）；按置顶时间倒序。
 * PUT /api/v1/session-pins/:kind/:targetId：置顶（已置顶的保持原来的时间，不跳动），返回这一条。
 * DELETE /api/v1/session-pins/:kind/:targetId：取消置顶（本来就没置顶也算成功），204。
 */
export interface ListSessionPinsResponse {
  items: SessionPinDto[];
}

/**
 * 会话列表的标记与备注（会话列表标记与备注卡片，本机迁移 032 / 041）：对象同置顶——会话（session，普通会话与需求下的会话都行）、
 * 需求组（requirement = SuDuo 需求，external_item = Lark 行）。标记：active 推进中 / parked 搁置 / done 已结束，同时只有一种（R1）。
 * 个人的，只存本机；会话删除时本机服务清掉它的，需求的一直留着（R12）。
 */
export type SessionMarkKind = SessionPinKind;

export type SessionMarkValue = "active" | "parked" | "done";

export const SESSION_MARK_VALUES: readonly SessionMarkValue[] = ["active", "parked", "done"];

/** 备注最多这么多字（R8，按 UTF-16 码元算，与输入框的 maxLength 一致）。 */
export const SESSION_NOTE_MAX_LENGTH = 2000;

export interface SessionMarkDto {
  kind: SessionMarkKind;
  targetId: string;
  /** 没标为 null。 */
  mark: SessionMarkValue | null;
  /** 标上现在这种标记的时间；没标为 null。 */
  markedAt: number | null;
  /** 纯文字、保留换行；没有为 null。 */
  note: string | null;
  /** 备注最后一次改的时间；没有备注为 null。 */
  noteUpdatedAt: number | null;
  /**
   * 「已完成」因为你又在这里干活（发消息、在这条需求下开新会话）被自动取消的时间（需求 4.7）；前端据此提示一次、可撤销。
   * 人再改标记时清掉；没有为 null。
   */
  doneClearedAt: number | null;
}

export interface ListSessionMarksResponse {
  items: SessionMarkDto[];
}

/**
 * GET /api/v1/session-marks：全部标记与备注。
 * PUT /api/v1/session-marks/:kind/:targetId：字段不传 = 不改；标记与备注都没了就删掉这一条。
 * 以最后一次保存为准，不比对版本、不拒绝（ADR-0004，R11）。
 */
export interface UpdateSessionMarkRequest {
  mark?: SessionMarkValue | null;
  /** 只有空白或 null = 删掉备注；最多 SESSION_NOTE_MAX_LENGTH 字。 */
  note?: string | null;
  /** 改备注时：开始编辑时看到的备注时间（当时没有备注为 null）。只用来告知被覆盖（R11），不拒绝。 */
  noteBasis?: number | null;
}

export interface UpdateSessionMarkResponse {
  /** 改完之后的这一条；标记与备注都没了为 null。 */
  item: SessionMarkDto | null;
  /** 这次保存盖掉了别处在你开始编辑之后写的备注（R11）：那一版，界面给「恢复成那一版」；没有为 null。 */
  overwrittenNote: { note: string; updatedAt: number } | null;
}

/**
 * 会话列表的拖动排序（会话列表拖动排序，本机迁移 031）：按项目记每一「处」里人排的顺序。
 * container（处）：`pinned` 置顶区；`groups` 组这一层（需求组 + 普通会话组，不含置顶的组）；
 * `group:<组键>` 这个组里的会话（组键 `general` / `requirement:<id>` / `external_item:<id>`）。
 * items（项，从上到下）：置顶区里是 `session:<id>` / `requirement:<id>` / `external_item:<id>`；组这一层是组键；
 * 组里是 `session:<id>`（只记顶层行，缩进的子会话跟着父会话）。
 * 没记过的处按默认顺序；记过的处里不在 items 里的项（之后新出现的）排最上面。个人偏好，以最后一次写为准（ADR-0004）。
 */
export interface SessionListOrderDto {
  container: string;
  items: string[];
}

/** 一处最多记多少项、处与项的键最长多少字、项目 id 最长多少字（超出回 400）。 */
export const SESSION_LIST_ORDER_LIMITS = { items: 5000, keyLength: 300, projectIdLength: 200 } as const;

/**
 * GET /api/v1/session-list-order?projectId=：这个项目记下的所有处（没记过的处不出现）。
 * PUT /api/v1/session-list-order：body `{ projectId, container, items }`，整处重写（一个事务里先删再按顺序插），返回写后的这一处；
 * items 为空等于清掉这一处。不比对版本、不加锁，以最后一次写为准（ADR-0004：个人偏好，人随时可再拖）。
 * DELETE /api/v1/session-list-order?projectId=[&container=]：清掉这一处；不带 container 清掉整个项目，204。
 */
export interface ListSessionListOrderResponse {
  items: SessionListOrderDto[];
}

export interface PutSessionListOrderRequest {
  projectId: string;
  container: string;
  items: string[];
}

export type MessageContent =
  | { type: "text"; text: string }
  | {
      type: "local-image";
      attachmentId: string;
      fileName?: string;
      detail?: "low" | "high";
    }
  | {
      type: "local-file";
      attachmentId: string;
      fileName?: string;
      mediaType?: string;
      size?: number;
    }
  | { type: "image-url"; url: string; detail?: "low" | "high" }
  | { type: "skill"; name: string; path: string };

export interface SendMessageRequest {
  content: MessageContent[];
  targetThreadRef?: ThreadRef;
}

export interface SendMessageAccepted {
  sessionId: string;
  messageEventSeq: number;
  threadRef: ThreadRef;
  /**
   * 运行中发送时这里可能是一个永不出现在事件流里的幽灵 id，仅供诊断，不参与任何归属判定。
   * 消息在排队（这个会话上一轮还没开起来或还排着，多 Agent 协作 S8）时为 null，回合轮到时才开。
   */
  turnRef: TurnRef | null;
  acceptedAt: number;
  /** 排队中（本机同时运行的回合到上限，需求 4.11「排队不拒绝」）：在本机队列里的项与位置。 */
  queued?: { itemId: string; position: number };
  /**
   * 发送时生成的关联键（与 message.submitted.payload.clientTurnId 相同）。
   * Codex 会在 userMessage item 里把它连同真正收下这条消息的回合一起报回来，
   * 前端据此解析归属。可选：加法式字段。
   */
  clientTurnId?: string;
}

export type ApprovalKind =
  | "command"
  | "file-change"
  | "permissions"
  | "other";

export type ApprovalStatus =
  | "pending"
  | "deciding"
  | "resolved"
  | "orphaned"
  | "delivery_failed";

/** 审批记录上的决策；与运行时决策同一组取值（多 Agent 后多了 acceptAlways / declineAlways）。 */
export type ApprovalRecordDecision = ApprovalDecision;

export interface ApprovalDto {
  id: string;
  sessionId: string;
  threadRef: ThreadRef;
  turnRef: TurnRef | null;
  kind: ApprovalKind;
  status: ApprovalStatus;
  decision: ApprovalRecordDecision | null;
  request: JsonValue;
  requestedAt: number;
  decidedAt: number | null;
  version: number;
  /**
   * 来自委派出来的子会话（多 Agent 协作 S8，R6「审批不越过人、标明来源」）：发起会话的审批坞里
   * 一并列出子会话等确认的卡片，并写明是哪个委派。自己会话的卡片没有这一项。
   */
  origin?: ApprovalOriginDto;
}

export interface ApprovalOriginDto {
  sessionId: string;
  sessionTitle: string;
  agentName: string;
  delegationId: string;
  task: string;
}

export interface ListApprovalsQuery extends CursorQuery {
  status?: "pending" | "history" | "all";
}

export type ListApprovalsResponse = CursorPage<ApprovalDto>;

export interface DecideApprovalRequest {
  decision: ApprovalDecision;
  /** 选项 id（审批载荷里 options[].id）；不传时按 decision 找第一个匹配的选项。 */
  optionId?: string;
}

/** 接口接受的全部决策值。 */
export const APPROVAL_DECISIONS = [
  "accept",
  "acceptForSession",
  "acceptAlways",
  "decline",
  "declineAlways",
  "cancel",
] as const satisfies readonly ApprovalDecision[];

export interface InterruptRequest {
  threadRef?: ThreadRef;
  turnId?: string;
}

export interface InterruptAccepted {
  sessionId: string;
  threadRef: ThreadRef;
  turnId: string;
  acceptedAt: number;
}

export interface EventStreamQuery {
  after?: number;
}

export interface SseEventFrame<
  TEvent extends EventEnvelope<string, JsonValue> = EventEnvelope<
    string,
    JsonValue
  >,
> {
  retry?: number;
  id: string;
  event: TEvent["type"];
  data: TEvent;
}

export interface SseHeartbeatFrame {
  comment: string;
}

export type SseFrame<TEvent extends EventEnvelope<string, JsonValue>> =
  | SseEventFrame<TEvent>
  | SseHeartbeatFrame;

export interface ListFilesQuery {
  path?: string;
}

export interface FileEntryDto {
  name: string;
  path: string;
  type: "file" | "directory";
  size: number | null;
  modifiedAt: number | null;
}

export interface ListFilesResponse {
  path: string;
  entries: FileEntryDto[];
}

export interface ReadFileContentQuery {
  path: string;
}

export type FileContentDto =
  | {
      type: "text";
      path: string;
      mediaType: string;
      text: string;
      size: number;
      /** 超大文件仅返回头部预览时为 true。 */
      truncated?: boolean;
    }
  | {
      type: "image";
      path: string;
      mediaType: string;
      url: string;
      size: number;
    }
  | {
      /** 二进制/不可预览文件：不回传内容，前端引导用系统应用打开。 */
      type: "binary";
      path: string;
      mediaType: string;
      size: number;
    };

/** 项目内文件递归索引（供 @ 引用面板），忽略 .git/.suduo/node_modules 等目录。 */
export interface FileIndexResponse {
  items: string[];
  truncated: boolean;
}

/** 「打开位置」目标：系统默认应用 / 文件管理器 / VS Code / 终端。 */
export type SystemOpenTarget = "open" | "reveal" | "vscode" | "terminal";

export interface OpenFileRequest {
  path: string;
  mode: SystemOpenTarget;
  /** 只对 vscode 生效：打开后跳到这一行（从 1 开始）。 */
  line?: number;
  /** 会话页带上：会话在独立工作目录（并行试做的 worktree）里干活时按那个目录找文件。 */
  sessionId?: string;
}

/** 批量确认项目内文件是否存在（会话回答里的路径要不要变成链接）。最多 200 条。 */
export interface ExistingFilesRequest {
  /** 项目内相对路径。 */
  paths: string[];
  /** 同 OpenFileRequest.sessionId。 */
  sessionId?: string;
}

export interface ExistingFilesResponse {
  /** 请求里确实存在、且是普通文件的那些路径（原样返回）。 */
  files: string[];
  /** 请求里确实存在、且是目录的那些路径（原样返回；会话回答里生成文件与项目外路径可点击）。 */
  directories: string[];
}

/**
 * 项目外的路径（会话回答里生成文件与项目外路径可点击）：绝对路径（`/a/b`、`C:\a\b`）或 `~/` 开头。
 * 存在确认一次最多 200 条，回 ExistingFilesResponse。
 */
export interface LocalPathsRequest {
  paths: string[];
}

/** 在文件管理器里显示项目外的路径：目录直接打开，文件与程序包（名字带扩展名的目录）只定位、不打开。 */
export interface RevealLocalPathRequest {
  path: string;
}

/** 本机可用的打开目标（探测结果）。 */
export interface OpenTargetsResponse {
  targets: SystemOpenTarget[];
}

/** 项目版本管理（git）状态。 */
export interface GitStatusDto {
  /** 本机检测到可用的 git。 */
  available: boolean;
  /** 项目根目录本身是 git 仓库（顶层一致）。 */
  repo: boolean;
  branch: string | null;
  /** 未提交改动的文件数（含未跟踪）。 */
  dirty: number;
  /** 由 SuDuo 一键初始化托管。 */
  managed: boolean;
  /** 回合开始前自动存档开关。 */
  autoCheckpoint: boolean;
  hasRemote: boolean;
  /** 最近一次自动存档失败原因（无则 null）。 */
  lastError: string | null;
}

export interface GitCheckpointDto {
  hash: string;
  subject: string;
  ts: number;
  auto: boolean;
  /** SuDuo 写下的检查点类型（看提交里的标记行，旧提交看标题前缀）；不是 SuDuo 的提交为 null。 */
  kind: CheckpointKind | null;
  /** 手动检查点的说明（标题去掉前缀后的部分）；自动存档与非 SuDuo 提交为 null。 */
  note: string | null;
}

export interface ListGitCheckpointsResponse {
  items: GitCheckpointDto[];
}

export interface GitCheckpointRequest {
  message?: string;
}

export interface GitRestoreRequest {
  hash: string;
}

export interface GitSettingsRequest {
  autoCheckpoint: boolean;
}

export interface AttachmentDto {
  id: string;
  projectId: string;
  relativePath: string;
  mediaType: string;
  size: number;
  fileName?: string;
  kind?: "image" | "file";
}

export interface SkillDto {
  name: string;
  path: string;
  description?: string;
  /** SKILL.md frontmatter 的 version 字段（团队约定的版本源）。 */
  version?: string;
}

export interface ListSkillsResponse {
  items: SkillDto[];
}

/** 工作台运行时设置（data/settings.json；同名环境变量优先）。 */
export interface SettingsDto {
  /** 加载全局 skills 目录（用户目录 .codex/skills 与自带 CODEX_HOME/skills）。 */
  globalSkills: boolean;
  /** 一键初始化版本管理时，「回合前自动存档」的默认值。 */
  gitAutoCheckpointDefault: boolean;
  /** globalSkills 被环境变量强制锁定时为 true（界面应禁用开关）。 */
  globalSkillsLocked: boolean;
  /** 新会话的默认审批模式。 */
  defaultApprovalMode: ApprovalMode;
  /** 部署侧审批上限；未配置时不返回。 */
  maxApprovalMode?: ApprovalMode;
  /** 审批模式被部署环境变量限制时为 true（界面应禁用超限选项）。 */
  approvalModeLocked: boolean;
  /** HTTP 出网代理；空字符串表示不覆盖服务进程的继承环境。 */
  httpProxy: string;
  /** HTTPS 出网代理；空字符串表示不覆盖服务进程的继承环境。 */
  httpsProxy: string;
  /** 其它协议的出网代理；空字符串表示不覆盖服务进程的继承环境。 */
  allProxy: string;
  /** 不走代理的主机规则（NO_PROXY 格式）；空字符串表示不覆盖继承环境。 */
  noProxy: string;
  /**
   * 前端最近一次使用的界面语言（本机服务从请求头 X-SuDuo-Locale 记下，只读）；
   * 后台任务（如共享 Agent）按它出文字。还没收到过带语言的请求时为 null。
   */
  locale: Locale | null;
}

/** 连不上模型服务时的原因：界面按它用自己的语言说明，不解析服务端写的文字。 */
export type ProxyConnectivityFailure =
  | { reason: "invalid-base-url" }
  | { reason: "invalid-proxy" }
  | { reason: "unreachable"; networkCode: string | null };

/** 用当前或草稿代理试连模型服务（不保存设置、不发模型回合）。 */
export interface ProxyConnectivityDto {
  reachable: boolean;
  targetOrigin: string;
  statusCode?: number;
  usingProxy: boolean;
  /** 本机服务写的说明，供日志与旧界面；界面按 failure 渲染。 */
  message: string;
  /** reachable 为 false 时给出。 */
  failure?: ProxyConnectivityFailure;
}

export interface UpdateSettingsRequest {
  globalSkills?: boolean;
  gitAutoCheckpointDefault?: boolean;
  defaultApprovalMode?: ApprovalMode;
  httpProxy?: string;
  httpsProxy?: string;
  allProxy?: string;
  noProxy?: string;
}

export type InstallSkillRequest =
  | {
      source: "zip";
      fileName: string;
      dataBase64: string;
      overwrite?: boolean;
    }
  | {
      source: "folder";
      path: string;
      overwrite?: boolean;
    };

export interface RemoveSkillRequest {
  path: string;
}

/** Codex 注册表里对该项目可见的全部 skills（含各作用域与启用态）。 */
export interface SkillCatalogEntry {
  name: string;
  description: string;
  path: string;
  /** user=个人目录 / repo=项目内 / system=内置 / admin=管控 */
  scope: string;
  enabled: boolean;
}

export interface SkillCatalogResponse {
  items: SkillCatalogEntry[];
}

export interface SetSkillEnabledRequest {
  name: string;
  enabled: boolean;
}

/**
 * GET /api/v1/settings/model-provider（Agent 接入整合 A2 起改用途）：0.11.0 的「模型服务」写进 Codex 配置（config.toml）的项，
 * 供迁移提示与「还原」用。只经 Codex 的 config/read 读，不读 auth.json。
 */
export interface CodexLegacyProviderDto {
  /** 用户自己的 config.toml 里有 SuDuo 0.11.0 写的 `model_provider = "suduo"` 或 `[model_providers.suduo]`。 */
  legacyProviderPresent: boolean;
  /** `[model_providers.suduo]` 的 base_url；没有为 null。 */
  baseUrl: string | null;
  /** 当前生效的顶层 model；null = 跟随 Codex 内置默认（会话模型菜单也用它显示 Codex 的全局默认）。 */
  model: string | null;
  /** 当前生效的顶层 model_reasoning_effort；null = 跟随默认。 */
  reasoningEffort: string | null;
  /** 当前生效的顶层 model_context_window（tokens）；null = 未声明。 */
  contextWindow: number | null;
  /** 用户层（config.toml）里这几项的原值：还原时据此列出将删除的项；没写为 null。 */
  userLayer: {
    modelProvider: string | null;
    model: string | null;
    reasoningEffort: string | null;
    contextWindow: number | null;
  };
  /** 用户层 `[model_providers.suduo]` 整张表的内容（看起来像凭据的值以「••••」代替）；没有这张表为 null。 */
  legacyProviderTable: Record<string, JsonValue> | null;
}

/** POST /api/v1/settings/model-provider/restore：撤销 0.11.0 写进用户 config.toml 的服务商项。 */
export interface RestoreCodexLegacyProviderRequest {
  /** 一并删掉同期写入的 model、model_reasoning_effort、model_context_window（由成员决定）。 */
  removeModelKeys: boolean;
}

export interface RestoreCodexLegacyProviderResult {
  /** 实际删掉的配置键（如 model_provider、model_providers.suduo、model）；没有可删的为空。 */
  removed: string[];
  settings: CodexLegacyProviderDto;
}

/** 基于 Codex app-server model/list 的官方模型清单。 */
export interface CodexModelsResponse {
  models: string[];
  /** 每个模型的展示名、是否默认与支持的推理强度（会话级参数选择器用）；旧服务端不返回。 */
  items?: CodexModelOptionDto[];
}

/**
 * 某家 Agent 的模型列表从哪来（Agent 接入整合 A4，需求 D5）：
 * - agent：这次运行里 Agent 自己刚报的（Codex 的 model/list；Claude 的 supportedModels；ACP 会话的配置项）；
 * - cached：Agent 上一次报的（存在本机，本机服务重启后开工对话框也有）；
 * - fallback：还没报过，先给兜底（Claude 的模型别名），界面标「兜底」；
 * - none：还不知道（ACP 要开过一次会话才知道），界面显示「开工后可选」。
 */
export type AgentModelsSource = "agent" | "cached" | "fallback" | "none";

/** GET /api/v1/agents/:id/models：与 Codex 的模型清单同形，另带来源。 */
export interface AgentModelsResponse extends CodexModelsResponse {
  /** 旧服务端不返回来源（按 agent 处理）。 */
  source?: AgentModelsSource;
  /** 列表是什么时候报的（毫秒）；兜底、none 与 Codex 为 null。 */
  updatedAt?: number | null;
}

/** Codex model/list 单项的产品化投影（其他 Agent 的模型列表也用这个形状）。 */
export interface CodexModelOptionDto {
  /** model/list 的 id（与 models 数组同源）。 */
  id: string;
  /** 下发给 turn/start 的模型名（通常与 id 相同）。 */
  model: string;
  displayName: string;
  /** Codex 目录里的默认模型（config.toml 未指定 model 时生效）。 */
  isDefault: boolean;
  /** 该模型声明支持的推理强度。 */
  supportedReasoningEfforts: string[];
  /** 该模型自身的默认推理强度。 */
  defaultReasoningEffort: string | null;
}

/** Codex MCP 服务器的非敏感配置投影；密钥值永远不经此 DTO 返回。 */
export interface McpServerDto {
  name: string;
  transport: "stdio" | "http";
  enabled: boolean;
  /** stdio 服务器的启动命令；HTTP 服务器为 null。 */
  command: string | null;
  /** stdio 启动参数；不得用于传递敏感值。 */
  args: string[];
  /** HTTP 服务器地址；stdio 服务器为 null。 */
  url: string | null;
  /** 仅保存环境变量名，绝不保存或返回变量值。 */
  envVars: string[];
  /** HTTP bearer token 的环境变量名；绝不保存或返回 token。 */
  bearerTokenEnvVar: string | null;
  startupTimeoutSeconds: number | null;
  toolTimeoutSeconds: number | null;
  status: McpServerStatusDto;
}

/** Codex app-server 返回的 MCP 运行态投影。 */
export interface McpServerStatusDto {
  name: string;
  startupState: "unknown" | "starting" | "ready" | "failed" | "cancelled";
  /** 官方原文（Codex 状态列表的 toolsError）；Codex 没给时为 null，绝不由 SuDuo 编造。 */
  startupFailureReason: string | null;
  authenticationStatus:
    | "unsupported"
    | "notLoggedIn"
    | "bearerToken"
    | "oAuth"
    | "unknown";
  toolCount: number;
}

/**
 * 这个会话的开场说明里带了哪些项目知识（KV1）：建线程（或重建线程）那一刻的清单，只有路径与名字，没有正文。
 * 之后文档改了、记忆删了，这里不变——它回答的是「Agent 开工时手里有什么」。
 */
export interface SessionOpeningDto {
  /** 知识库段；没带（开关关着、没有知识库、读不出来）为 null。 */
  knowledge: {
    /** 知识库位置（相对项目的本机目录）。 */
    docsPath: string;
    /** 入口文档的路径；没有为 null。 */
    entry: string | null;
    /** 列进目录的常青文档、当前需求的文档（路径）。 */
    evergreen: string[];
    requirement: string[];
    /** 没列出的各还有几篇。 */
    evergreenMore: number;
    requirementMore: number;
    /** 当时知识库里一共多少篇（不含模板与归档）。 */
    total: number;
  } | null;
  /** 记忆索引；没带（记忆关着、读不出来）为 null。`names` 是列进索引的名字，`total` 是当时一共多少条。 */
  memory: { names: string[]; total: number } | null;
  /**
   * 这个会话按项目的哪一档工作方式开的（K3）：docs 时开场带了工作规则、挂了内置 Skill。null = 当时没读到项目的设置
   *（没连上团队服务器），按轻量走。这个功能之前的记录里没有这一项。
   */
  playbook?: ProjectPlaybook | null;
  /**
   * 档位不是这一次读到的，是沿用会话上一次记下的：线程重建时没读到项目的设置（没连上团队服务器）。项目的档位这期间可能已经改了，
   * 界面要照实写，不显示成读到的。
   */
  playbookCarried?: boolean;
  /** 记下的时间（毫秒）。 */
  recordedAt: number;
}
