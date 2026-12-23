import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type {
  CanUseTool,
  HookCallbackMatcher,
  HookEvent,
  McpServerConfig,
  ModelInfo,
  Options,
  PermissionResult,
  PermissionUpdate,
  Query,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  SUDUO_MCP_SERVER_NAME,
  toolCallArguments,
  type AgentRuntime,
  type ApprovalOption,
  type ApproveInput,
  type ApproveResult,
  type BackgroundTaskItem,
  type BackgroundTasksUpdatedPayload,
  type InterruptInput,
  type JsonValue,
  type RuntimeApprovalMode,
  type RuntimeEventDraft,
  type RuntimeInput,
  type RuntimeManagedSkill,
  type RuntimeNoticePayload,
  type RuntimeSkillMount,
  type RuntimeSubscribeOptions,
  type RuntimeToolServer,
  type SessionTitleInput,
  type StartThreadInput,
  type StartThreadResult,
  type StartTurnInput,
  type StartTurnResult,
  type ThreadRef,
} from "@suduo/client-contracts";
import { withLoopbackNoProxy } from "../../mcp/loopback-no-proxy.js";
import { staticToolEntry, toolCardExtras, toolCardPreviews, toolGateLabel, toolVerdictAsync, type SuDuoToolGate } from "../../mcp/tool-gate.js";
import { AgentNotReadyError } from "../agent-not-ready.js";
import {
  MAX_CLAUDE_INLINE_PDF_BYTES,
  formatAttachedPathHint,
  formatAttachedTextBlock,
  tryReadInlineUtf8,
} from "../file-input-helper.js";
import { EventChannel } from "../event-channel.js";
import { denyPathForms } from "../../platform/real-path.js";
import { CLAUDE_READ_ONLY_TOOLS, SUDUO_TOOL_HOOK_MATCHER, claudePermissionOptions, claudeWriteProtectRules, sameQueryShape, suDuoHookDecision } from "./claude-permissions.js";
import { skillReadAllowed, skillReadRoots } from "./claude-skill-access.js";
import { ClaudeTurnTranslator, type TranslatedEvent } from "./claude-translator.js";

export const CLAUDE_RUNTIME_ID = "claude-local";
export const CLAUDE_RUNTIME_KIND = "claude-sdk";
export const CLAUDE_AGENT_ID = "claude-code";

/** Claude 实时报告每条消息着落（排队、取走、完成、取消）的能力名：有它才把回合进行中的消息提前交出去。 */
const MESSAGE_LIFECYCLE_CAPABILITY = "msg_lifecycle_v1";
const UNHANDLED_MESSAGE = "Claude Code went idle without handling this message. It wasn't run; send it again if it's still needed.";
const DROPPED_MESSAGE = "Claude Code dropped this message before starting it. It wasn't run; send it again if it's still needed.";

/** 线程元数据里记 SuDuo 说明的键（续接时监督器带回来）。 */
export const THREAD_INSTRUCTIONS_KEY = "suDuoInstructions";

/** SDK 里用到的两个函数（测试换成假的）。 */
export interface ClaudeSdk {
  query(params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }): Query;
  /** 这个 Claude 会话的记录是否已存在（决定续接还是用指定 ID 新开）。 */
  sessionExists(sessionId: string, cwd: string): Promise<boolean>;
  /** 会话记录里的标题信息（SDK getSessionInfo，会话自动命名用）；没有记录为 undefined。 */
  sessionInfo?(sessionId: string, cwd: string): Promise<ClaudeSessionTitleInfo | undefined>;
  /** Claude Code 合并后的设置（SDK resolveSettings，与 CLI 同一套合并规则，不起进程）；只用到 model 与 env。 */
  resolveSettings?(options: { settingSources: Array<"user" | "project" | "local"> }): Promise<{
    effective: { model?: string; env?: Record<string, string>; autoUpdatesChannel?: string };
  }>;
}

/** SDK getSessionInfo 里与标题有关的字段：customTitle = 人在 Claude 里改的名，否则 Claude 起的名（ai-title）。 */
export interface ClaudeSessionTitleInfo {
  customTitle?: string;
}

export interface ClaudeRuntimeOptions {
  /** 本机安装的官方 claude（ADR-0016：只驱动用户自己装的、未修改的 CLI）；找不到为 null。 */
  resolveExecutable(): string | null;
  /** 交给 claude 的环境（已去掉父会话标识、带上出网代理设置）；每次启动查询时取。 */
  env(): Record<string, string>;
  /**
   * 接入（Agent 接入整合 A2）：用 SuDuo 保管的 Key 时，这一档（只读 / 其他）的 flag 层设置文件路径（`settings: <路径>`，
   * 压过用户自己的 Claude 设置）；用 Claude 自己的登录或配置时为 null。每次启动查询时取；开回合时发现变了就重启查询（续接不丢历史）。
   */
  launch?(readonly: boolean, sandbox?: JsonValue): ClaudeLaunch | null;
  /**
   * 所有档位都拒读的目录（SuDuo 的密钥目录 `secrets/` 与云端登录令牌所在的 `requirements-v2/`，ADR-0026）：
   * Read 规则 Claude 也套到 Grep、Glob 上（2026-10-12 实测）。原路径与真实路径都拒。
   */
  protectedDirs?: readonly string[];
  /**
   * 房间任务另外拒读的目录与文件（ADR-0026 第 1 条：本机所有 SuDuo 数据目录、Agent 的登录文件与会话记录，见 room-deny-list.ts）。
   * 房间任务不挂能力库与 Skills（R7），不需要读 `capabilities/`；Claude 自己读写会话记录不经 Read 工具，不受影响。每次启动查询时取。
   */
  roomDenyList?: () => { dirs: readonly string[]; files: readonly string[] };
  sdk?: ClaudeSdk;
  /** Claude 报登录失效时回调（把这家 Agent 标成需要登录）。 */
  onAuthRequired?(): void;
  /** 查询起来后 Claude 报的可用模型（supportedModels，A4）：记成「这家 Agent 上一次的列表」。 */
  onSupportedModels?(models: ModelInfo[]): void;
  /**
   * 真正闲着多久后关掉查询（下个回合续接）；默认 10 分钟。「闲着」= 没有回合在跑、没有排队、没有后台任务在跑，期间每来一条消息重新计时
   * （关掉进程会把 Claude 起的后台任务一起结束，2026-10-23 用户反馈的「莫名其妙中断」）。
   */
  idleMs?: number;
  /** 还有后台任务在跑时最多等多久再关（防止漏了任务结束的通知、进程一直不退）；默认 6 小时。 */
  backgroundIdleMaxMs?: number;
  /** Claude 说开始干活后等模型回话多久，过了就不再占住回合（默认 20 秒；测试缩短）。 */
  agentReserveMs?: number;
  /** Claude 说空闲之后，它确认收到的消息多久还没开始就算没被处理（默认 10 秒；测试缩短）。 */
  unhandledGraceMs?: number;
  /** 回合刚结束时 Claude 可能还没把起好的名字写进会话记录：隔多久再读一次（默认 2.5 秒，最多读 4 次）。 */
  titlePollMs?: number;
  /**
   * 工具调用前确认的闸门（能力层一期 C1-2，ADR-0020）：SuDuo 工具的只读 / 写、来源与本会话是否已完全同意。
   * 不传时按令牌授予的 SuDuo 工具当只读放行。
   */
  toolGate?: SuDuoToolGate;
  /** SuDuo 托管的 Skills 生成的本地插件目录（能力层 C1-3）；不传时不挂 Skill。 */
  skillPlugins?: ClaudeSkillPluginHost;
  /**
   * 所有档位都拒写的目录（C1-3，用户 2026-10-12 定：能力库的 Skill 根与 Claude 插件目录）：Edit / Write / MultiEdit / NotebookEdit
   * 各一条拒绝规则，原路径与真实路径都拒；读照常。
   */
  writeProtectedDirs?: readonly string[];
  log?(line: Record<string, unknown>): void;
}

/**
 * SuDuo 托管 Skills 的本地插件目录（能力层 C1-3，见 application/capabilities/claude-skill-plugins.ts）：
 * 按启用集合给出插件目录，查询结束时释放。
 */
export interface ClaudeSkillPluginHost {
  acquire(skills: readonly RuntimeManagedSkill[]): ClaudeSkillPluginLease | null;
}

export interface ClaudeSkillPluginLease {
  /** 交给 query 的 plugins。 */
  path: string;
  /** 插件目录与本会话启用的各 Skill 目录：里面的只读工具在 canUseTool 里直接放行（C1-3 复核，不放进 additionalDirectories）。 */
  directories: string[];
  release(): void;
}

/** Claude 查询的接入（见 application/agents/launch-access.ts 的 claudeLaunch）。 */
export interface ClaudeLaunch {
  /** flag 层设置文件（600），里面的 env 带 Key。 */
  settingsPath: string;
  /** 接入的内容（只在内存里比较，不进日志）：变了就重启查询。 */
  fingerprint: string;
}

interface PendingApproval {
  resolve(result: PermissionResult): void;
  toolUseId: string;
  input: Record<string, unknown>;
  suggestions: PermissionUpdate[];
  connectionId: string;
  /** SuDuo 工具的调用前确认卡（C1-2）：同意只回 allow，不回 updatedPermissions（会写进项目的 .claude/settings.local.json）。 */
  toolCall?: true;
}

interface ClaudeSession {
  sessionId: string;
  threadId: string;
  cwd: string;
  approvalMode: RuntimeApprovalMode;
  /** 房间任务（ADR-0026）：拒读整个 SuDuo 数据目录。 */
  roomTask: boolean;
  developerInstructions: string | undefined;
  toolServer: RuntimeToolServer | null;
  /** undefined = 不管（用 Claude 自己的默认）；null = 跟随默认；字符串 = 指定。 */
  model: string | null | undefined;
  /** 推理强度，语义同 model。 */
  effort: string | null | undefined;
  query: Query | null;
  input: InputQueue | null;
  connectionId: string;
  translator: ClaudeTurnTranslator;
  /** 活着的查询启动时用的档位（只读、完全访问要按启动参数重启）。 */
  queryMode: RuntimeApprovalMode | null;
  /** 活着的查询启动时用的接入（ClaudeLaunch.fingerprint，用 Claude 自己的为空串）；接入变了要重启查询（A2）。 */
  queryAccess: string;
  /** 本会话挂的 SuDuo 托管 Skills（建线程、续接时组装，C1-3）；null = 不挂。 */
  skills: RuntimeSkillMount | null;
  /** 活着的查询启动时用的 Skill 集合（skillSetFingerprint）；集合变了要重启查询。 */
  querySkills: string;
  /** 活着的查询占着的插件目录；查询结束时释放。 */
  skillLease: ClaudeSkillPluginLease | null;
  /** 活着的查询里只读直接放行的目录（插件目录与各 Skill 目录的真实路径）。 */
  skillReadRoots: string[];
  /** 查询正在启动（同一会话只启动一条，并发的回合等它）。 */
  starting: Promise<InputQueue> | null;
  /**
   * 正在跑的回合。回合进行中又来的消息有两条路（见 startTurn）：能直接交的立刻推给 Claude、记在 handed 里，
   * 由它决定并进当前回合还是接着作为下一轮；不能直接交的排在 queued 里，等当前回合结束再发。
   */
  activeTurnId: string | null;
  queued: QueuedTurn[];
  /** 当前查询报的能力（system/init 的 capabilities）；查询没了就清空。 */
  capabilities: Set<string>;
  /** 已经推给 Claude、还没着落的消息，按交出的先后。没有回合在跑时一定为空（回合收口时第一条接成下一轮）。 */
  handed: QueuedTurn[];
  /** 并进当前回合的消息 uuid：带着它们的帧、result 也算当前回合的。回合收口时清空。 */
  joined: Set<string>;
  /** 当前回合是从 handed 接过来的，Claude 还没开始它（消息在它手里排着）。 */
  awaitingStart: QueuedTurn | null;
  /** 当前回合的消息还没推出去（在套用档位、等查询启动）：这时不往前插别的消息。 */
  sending: boolean;
  /** 我们正在撤回的消息：Claude 报它取消时按「被停掉」记，不按「没被处理」记。 */
  withdrawing: Set<string>;
  /** 要停、却没法按条撤回的消息（SDK 没有这个方法）：它真的开始时立刻中断。 */
  stopOnStart: Set<string>;
  /** 正在收回的消息（换档后要等当前回合结束再发）：Claude 报它取消时不给终态，它回到 queued 里照常发。 */
  reclaiming: Set<string>;
  /** Claude 说空闲了、接过来的那一轮却还没开始：到点还没动静就按「没被处理」收口（watchUnhandled）。 */
  unhandledTimer: NodeJS.Timeout | null;
  approvals: Map<string, PendingApproval>;
  /** 最近一次 claude 的错误输出（启动失败时给出原因）。 */
  stderr: string[];
  idleTimer: NodeJS.Timeout | null;
  /** 正在跑的回合是 Claude 自己接着做的（后台任务结束后自动继续，不是 SuDuo 发的消息）。 */
  agentTurn: boolean;
  /**
   * 它自己接着做的这一轮已经报出去了（turn.started）。Claude 说开始干活（session_state_changed running）时先占住，
   * 模型真开始回话才报；占住期间发来的消息排在它后面，免得它的过程算到你的消息上。没真干活就结束的不报。
   */
  agentAnnounced: boolean;
  /** 占住后迟迟没有模型回话：到点放开，排着的消息照常发（不让消息一直等）。 */
  reserveTimer: NodeJS.Timeout | null;
  /** Claude 已经回过这个回合的消息（收到过带它 ID 的帧）：这之后它说闲下来了、这个回合却没有 result，就以闲下来收口。 */
  turnSeen: boolean;
  /**
   * 这个进程里还活着的后台任务（后台 Bash、后台子 Agent 等，不含 ambient 的）：有它们时不关进程。
   * 优先用 Claude 报的 background_tasks_changed（整份替换）；没收到过时按 task_started / task_notification
   * （CLI 对每个登记的任务成对发）自己记。进程（重）启动时清空。
   */
  liveTasks: Set<string>;
  taskMeta: Map<string, BackgroundTaskItem>;
  lastBackgroundJson: string;
  tasksLevelSeen: boolean;
  /**
   * Claude 自己的会话记录应当已经存在：续接来的线程，或本进程里跑完过回合。这时还找不到记录
   * （被清理、项目目录变了），只能用同一 ID 新开，要告诉用户之前的上下文 Agent 看不到了。
   */
  historyExpected: boolean;
}

/** 档位与模型在回合真正开始时才生效（不改正在跑的回合，与 Codex 按回合下发一致）。 */
interface QueuedTurn {
  turnId: string;
  /** 发送时的 clientTurnId：归属证据（userMessage 条目）里带回去。 */
  clientTurnId: string;
  message: SDKUserMessage;
  approvalMode: RuntimeApprovalMode;
  model: string | null | undefined;
  effort: string | null | undefined;
  /** 可以并进正在跑的回合（StartTurnInput.mayJoinRunningTurn）。 */
  mayJoin: boolean;
  /** Claude 确认收到了（消息状态 queued）：之后它空闲了却没开始这条，才算没被处理。 */
  acknowledged?: true;
  /** 查询没了之后已经在新查询里重推过一次（只重推一次）。 */
  resent?: true;
  /** 从 Claude 手里收回来的（它在那条查询里已经作废）：发出时换一条新的查询，不在同一条查询里把同一个 ID 再推一次。 */
  freshQuery?: true;
}

/**
 * Claude Code 运行时（ADR-0014，技术设计 4.1、4.2；S0 实测）：经官方 Agent SDK 驱动用户本机的 claude，
 * 每个会话一条长寿命流式查询（同一查询连续多回合，中断一回合后照常），审批走 canUseTool，
 * SuDuo 工具走本机 MCP（ADR-0015）。一个会话的查询出错只影响这个会话（ADR-0017 故障隔离），
 * 事件流本身不结束。
 */
export class ClaudeRuntime implements AgentRuntime {
  readonly runtimeId = CLAUDE_RUNTIME_ID;
  readonly runtimeKind = CLAUDE_RUNTIME_KIND;
  readonly agentId = CLAUDE_AGENT_ID;
  readonly supportsToolServer = true;

  private readonly sessions = new Map<string, ClaudeSession>();
  private readonly channel = new EventChannel<RuntimeEventDraft>();
  private readonly instanceId = randomUUID().slice(0, 8);
  private ordinal = 0;
  private sdkPromise: Promise<ClaudeSdk> | null = null;
  /** 本机服务在退出：关查询时不再把没着落的消息重推到新查询里。 */
  private closing = false;

  constructor(private readonly options: ClaudeRuntimeOptions) {}

  async startThread(input: StartThreadInput): Promise<StartThreadResult> {
    if (this.options.resolveExecutable() === null) {
      throw new AgentNotReadyError(CLAUDE_AGENT_ID, "Claude Code", "not_installed", "claude is not on PATH");
    }
    const threadId = input.mode === "resume" ? input.threadRef.threadId : randomUUID();
    const existing = this.sessions.get(threadId);
    const session: ClaudeSession = existing ?? {
      sessionId: input.sessionId,
      threadId,
      cwd: input.projectRoot,
      approvalMode: input.approvalMode,
      roomTask: input.roomTask === true,
      developerInstructions: input.developerInstructions,
      toolServer: input.toolServer ?? null,
      model: undefined,
      effort: undefined,
      query: null,
      input: null,
      connectionId: "",
      translator: new ClaudeTurnTranslator({ threadId, cwd: input.projectRoot }),
      queryMode: null,
      queryAccess: "",
      skills: input.skills ?? null,
      querySkills: "",
      skillLease: null,
      skillReadRoots: [],
      starting: null,
      activeTurnId: null,
      queued: [],
      capabilities: new Set(),
      handed: [],
      joined: new Set(),
      awaitingStart: null,
      sending: false,
      withdrawing: new Set(),
      stopOnStart: new Set(),
      reclaiming: new Set(),
      unhandledTimer: null,
      approvals: new Map(),
      stderr: [],
      idleTimer: null,
      agentTurn: false,
      agentAnnounced: false,
      reserveTimer: null,
      turnSeen: false,
      liveTasks: new Set(),
      taskMeta: new Map(),
      lastBackgroundJson: '{"tasks":[]}',
      tasksLevelSeen: false,
      historyExpected: input.mode === "resume" && input.hasHistory === true,
    };
    if (existing !== undefined) {
      // 续接时重新组装过的 Skill 集合（C1-3）：下个回合开始时集合变了就重启查询。
      if (input.skills !== undefined) existing.skills = input.skills;
      if (input.toolServer !== undefined) {
        existing.toolServer = input.toolServer;
        // 续接时令牌重签了：活着的查询换上新令牌（旧的已作废）。
        await existing.query?.setMcpServers(this.mcpServers(existing)).catch((error: unknown) => this.log({ event: "claude.mcp_update_failed", message: messageOf(error) }));
      }
    }
    this.sessions.set(threadId, session);
    const threadRef = this.threadRef(threadId);
    if (input.mode === "create") {
      this.emit(session, [{ type: "thread.started", payload: { thread: { id: threadId } } }]);
    }
    // Claude 的系统提示追加不进会话记录：记在线程元数据里，本机服务重启后续接时由监督器带回来。
    const metadata = {
      agentId: CLAUDE_AGENT_ID,
      cwd: input.projectRoot,
      ...(session.developerInstructions === undefined ? {} : { [THREAD_INSTRUCTIONS_KEY]: session.developerInstructions }),
    };
    const thread = { threadRef, role: "primary", metadata };
    return { primaryThread: thread, threads: [thread] };
  }

  async startTurn(input: StartTurnInput): Promise<StartTurnResult> {
    const session = this.sessionOf(input.threadRef);
    const turnId = randomUUID();
    const turn: QueuedTurn = {
      turnId,
      clientTurnId: input.clientTurnId,
      // 消息带上回合 ID：Claude 回这条消息的帧和 result 会带回它（user_message_uuid），据此认 result 是不是这个回合的。
      message: { type: "user", message: { role: "user", content: await contentBlocks(input.input) }, parent_tool_use_id: null, uuid: turnId },
      approvalMode: input.approvalMode,
      model: input.model,
      effort: input.reasoningEffort,
      mayJoin: input.mayJoinRunningTurn === true,
    };
    if (session.activeTurnId === null) {
      this.dispatch(session, turn);
    } else if (this.canHandOver(session, turn)) {
      // 回合进行中直接发来的消息：立刻交给 Claude。它在工具轮之间取走就并进当前回合，来不及就接着作为下一轮
      // （2026-12-12 实测，Claude Code 2.1.337）；着落按它报的消息状态认（onLifecycle），这里不替它决定。
      // 回执里的回合 ID 和 Codex 一样可能不会出现（并入时），归属以 userMessage 证据为准。
      session.handed.push(turn);
      session.input?.push(turn.message);
      this.log({ event: "claude.message_handed", sessionId: session.sessionId, turnId, activeTurnId: session.activeTurnId });
    } else {
      session.queued.push(turn);
    }
    return { turnRef: { threadId: session.threadId, turnId: turn.turnId }, acceptedAt: Date.now() };
  }

  /**
   * 回合进行中来的这条消息能不能直接交给 Claude。不能的照旧排在 queued 里、等当前回合结束再发：
   * 不是人直接发的或要单独成轮；查询不在或正在启动；这个版本的 claude 不报消息状态（认不出着落）；
   * Claude 刚说要自己接着干、还没报出回合；前面已经有在等的（保持先后）；当前回合自己的消息还没推出去；
   * 或这条带着只能在回合开始时套用的变化（档位、接入、Skill 集合、模型、推理强度）。
   */
  private canHandOver(session: ClaudeSession, turn: QueuedTurn): boolean {
    if (!turn.mayJoin) return false;
    if (session.query === null || session.input === null || session.starting !== null) return false;
    if (!session.capabilities.has(MESSAGE_LIFECYCLE_CAPABILITY)) return false;
    if (session.agentTurn && !session.agentAnnounced) return false;
    if (session.queued.length > 0 || session.sending) return false;
    if (turn.approvalMode !== session.approvalMode || !this.fitsQuery(session, turn)) return false;
    if (turn.model !== undefined && turn.model !== session.model) return false;
    if (turn.effort !== undefined && turn.effort !== session.effort) return false;
    return true;
  }

  /** 活着的查询就是这条消息该用的那一条：档位、接入、Skill 集合都对得上，不用重启（这些只能在查询启动时定）。 */
  private fitsQuery(session: ClaudeSession, turn: QueuedTurn): boolean {
    if (session.queryMode === null || !sameQueryShape(session.queryMode, turn.approvalMode)) return false;
    if (session.querySkills !== skillSetFingerprint(session.skills)) return false;
    return session.queryAccess === (this.options.launch?.(turn.approvalMode === "readonly")?.fingerprint ?? "");
  }

  async setApprovalMode(input: { threadRef: ThreadRef; approvalMode: RuntimeApprovalMode }): Promise<void> {
    const session = this.sessions.get(input.threadRef.threadId);
    if (session === undefined || session.approvalMode === input.approvalMode) return;
    session.approvalMode = input.approvalMode;
    for (const queued of session.queued) queued.approvalMode = input.approvalMode;
    for (const handed of session.handed) handed.approvalMode = input.approvalMode;
    // 接成了当前回合、Claude 还没开始的那条：万一查询没了要重发，也按新档位来。
    if (session.awaitingStart !== null) session.awaitingStart.approvalMode = input.approvalMode;
    // 换档只在回合开始时生效（每一档的查询启动方式都不同）：已经交给 Claude、还没被取走的消息先收回来，等当前回合
    // 结束后在新档位的查询里发（原来排在 queued 里就是这样）；不收回的话，它可能被并进还按旧档位跑着的这一轮。
    await this.reclaimHanded(session);
    // 不提前改写 session.queryMode（下一回合 applyTurnSettings 据此判断是否要按新沙箱/bypass 形态重启查询），
    // 也不调失败会强关查询的 this.control；当前回合内的实时放行/拒写由 canUseTool 读取最新 session.approvalMode 裁决。
    if (
      session.query !== null &&
      (session.queryMode === "ask" || session.queryMode === "auto") &&
      (input.approvalMode === "ask" || input.approvalMode === "auto")
    ) {
      await session.query
        .setPermissionMode(input.approvalMode === "auto" ? "acceptEdits" : "default")
        .catch((error: unknown) => this.log({ event: "claude.set_permission_mode_failed", message: messageOf(error) }));
    }
  }

  async approve(input: ApproveInput): Promise<ApproveResult> {
    const session = this.sessionOf(input.threadRef);
    const pending = session.approvals.get(input.approvalRef);
    if (pending === undefined) {
      throw new Error("Claude approvalRef is not pending: " + input.approvalRef);
    }
    session.approvals.delete(input.approvalRef);
    if (pending.toolCall === true && (input.decision === "accept" || input.decision === "acceptForSession" || input.decision === "acceptAlways")) {
      // 「完全同意」由 SuDuo 记住（ADR-0020 第 3 条），这里只放行这一次。
      pending.resolve({ behavior: "allow", updatedInput: pending.input });
      return { acknowledged: true };
    }
    switch (input.decision) {
      case "accept":
        pending.resolve({ behavior: "allow", updatedInput: pending.input });
        break;
      case "acceptForSession":
        // 只在本会话里不再问：只收 Claude 建议里的规则与目录，一律改记到 session（不写用户的设置文件）。
        pending.resolve({ behavior: "allow", updatedInput: pending.input, updatedPermissions: sessionRules(pending.suggestions) });
        break;
      case "acceptAlways":
        pending.resolve({ behavior: "allow", updatedInput: pending.input, updatedPermissions: pending.suggestions.filter((suggestion) => suggestion.type !== "setMode") });
        break;
      case "decline":
      case "declineAlways":
        session.translator.markDeclined(pending.toolUseId);
        pending.resolve({ behavior: "deny", message: "The user declined this action." });
        break;
      case "cancel":
        session.translator.markDeclined(pending.toolUseId);
        session.translator.markInterruptRequested();
        pending.resolve({ behavior: "deny", message: "The user declined this action and stopped the turn.", interrupt: true });
        break;
    }
    return { acknowledged: true };
  }

  async interrupt(input: InterruptInput): Promise<void> {
    const session = this.sessionOf(input.threadRef);
    if (session.activeTurnId !== input.turnId) {
      const queued = session.queued.find((entry) => entry.turnId === input.turnId);
      if (queued !== undefined) {
        // 排队中的回合：拿掉，并给它一个终态（账本里已有这条消息）。
        session.queued = session.queued.filter((entry) => entry !== queued);
        this.emitRaw(session, { type: "turn.interrupted", payload: { threadId: session.threadId, turn: { id: queued.turnId, status: "interrupted", error: null } } });
        return;
      }
      if (!session.handed.some((entry) => entry.turnId === input.turnId)) {
        // 不认识的回合（已结束，或本机服务重启前的回合）：按「已经停了」报，中断服务据此补终态。
        throw new Error("no active turn " + input.turnId);
      }
      // 已经交给 Claude、还在它那儿排着：只撤回这一条，不动正在跑的回合。
      const outcome = await this.withdraw(session, input.turnId);
      if (outcome === "withdrawn") {
        this.dropHanded(session, input.turnId, true);
        return;
      }
      if (session.activeTurnId !== input.turnId) {
        if (outcome === "unsupported" && session.handed.some((entry) => entry.turnId === input.turnId)) {
          session.stopOnStart.add(input.turnId);
          return;
        }
        // 没撤回来、也没接成当前回合：它被并进了正在跑的那一轮，归那一轮了；按不认识的回合报，
        // 随后的归属证据会把这条消息对到真正的回合上。
        throw new Error("no active turn " + input.turnId);
      }
      // 等撤回的工夫它被接成了当前回合：按正在跑的回合停（下面）。
    }
    session.translator.markInterruptRequested();
    if (session.query === null) {
      // 查询还在启动：直接收口；启动完成后这一回合的消息不再发出。
      this.finishTurn(session, session.translator.abortTurn("interrupted before the query started"));
      return;
    }
    if (session.awaitingStart?.turnId === input.turnId) {
      // 接成了当前回合、Claude 还没开始它：撤回这条消息就停住了；撤不回（刚被取走）再按正在跑的回合中断。
      const outcome = await this.withdraw(session, input.turnId);
      if (outcome === "withdrawn") {
        this.dropHanded(session, input.turnId, true);
        return;
      }
      if (session.activeTurnId !== input.turnId) return;
      if (outcome === "unsupported" && session.awaitingStart?.turnId === input.turnId) {
        // 没法按条撤回、它又还没开始：这时中断打不到它，记下来，它真的开始时立刻中断。
        session.stopOnStart.add(input.turnId);
        return;
      }
    }
    // 只停当前这一轮：交给 Claude、还没被取走的消息不一并取消，它接着作为下一轮（需求 R4，与原来排在 queued 里的表现一致）。
    await session.query?.interrupt();
  }

  /** 按 uuid 撤回一条还在 Claude 那儿排着的消息（SDK 的 cancelAsyncMessage，公开类型里没有声明）。 */
  private async withdraw(session: ClaudeSession, uuid: string): Promise<"withdrawn" | "taken" | "unsupported"> {
    const query = session.query as (Query & { cancelAsyncMessage?: (messageUuid: string) => Promise<boolean> }) | null;
    if (query === null || typeof query.cancelAsyncMessage !== "function") return "unsupported";
    session.withdrawing.add(uuid);
    try {
      return (await query.cancelAsyncMessage(uuid)) === true ? "withdrawn" : "taken";
    } catch (error) {
      // 调用本身出错（这个版本不认这条请求，或查询正在关）：说不清撤没撤掉，按「没法按条撤回」走——
      // 调用方记「开始就停」，而不是当成已被取走、去中断一条还没开始的消息（中断打不到它）。
      this.log({ event: "claude.withdraw_failed", sessionId: session.sessionId, message: messageOf(error) });
      return "unsupported";
    } finally {
      session.withdrawing.delete(uuid);
    }
  }

  /**
   * 把已经交给 Claude、还没被取走的消息收回来，放回 queued 队首（保持先后），等当前回合结束后照常发出。
   * 撤不回的（正被并进当前回合，或没法按条撤回）留在 handed：回合收口时 finishTurn 发现设置对不上，会关掉查询把它们收回。
   */
  private async reclaimHanded(session: ClaudeSession): Promise<void> {
    const reclaimed: QueuedTurn[] = [];
    for (const turn of [...session.handed]) {
      session.reclaiming.add(turn.turnId);
      let outcome: "withdrawn" | "taken" | "unsupported";
      try {
        outcome = await this.withdraw(session, turn.turnId);
      } finally {
        session.reclaiming.delete(turn.turnId);
      }
      if (outcome === "unsupported") break;
      if (outcome !== "withdrawn") continue;
      turn.freshQuery = true;
      const index = session.handed.indexOf(turn);
      if (index >= 0) {
        session.handed.splice(index, 1);
        reclaimed.push(turn);
      } else if (session.awaitingStart === turn && session.activeTurnId === turn.turnId) {
        // 等撤回的工夫它被接成了当前回合，而 Claude 那边已经撤掉：重发一次（不重复报开始）。
        this.dispatch(session, turn, true);
      }
    }
    if (reclaimed.length > 0) {
      session.queued.unshift(...reclaimed);
      this.log({ event: "claude.handed_reclaimed", sessionId: session.sessionId, reason: "approval_mode", count: reclaimed.length });
    }
  }

  /**
   * 交给 Claude 的一条消息不会被处理了（我们撤回的，或它自己取消的）：给它一个终态。已经不在它手里排着的
   * （并入了、开始了、之前处理过）不动，返回 false。
   */
  private dropHanded(session: ClaudeSession, uuid: string, requested: boolean): boolean {
    if (session.awaitingStart?.turnId === uuid && session.activeTurnId === uuid) {
      if (requested) session.translator.markInterruptRequested();
      this.finishTurn(session, session.translator.abortTurn(DROPPED_MESSAGE));
      return true;
    }
    const index = session.handed.findIndex((entry) => entry.turnId === uuid);
    if (index < 0) return false;
    const [turn] = session.handed.splice(index, 1);
    session.stopOnStart.delete(uuid);
    if (requested || turn === undefined) {
      // 人撤回的：和「排在 queued 里被拿掉」同一种终态。
      this.emitRaw(session, { type: "turn.interrupted", payload: { threadId: session.threadId, turn: { id: uuid, status: "interrupted", error: null } } });
      return true;
    }
    // Claude 自己取消的：先把这条消息对到它自己的回合上（界面据此把失败说明挂在这条消息上、「重试」找得到它），再报失败。
    // 不经翻译器：它正记着当前回合。
    this.emitRaw(session, { type: "item.completed", payload: { threadId: session.threadId, turnId: uuid, item: { type: "userMessage", id: "user:" + uuid, clientId: turn.clientTurnId, content: [] } } });
    this.emitRaw(session, { type: "turn.completed", payload: { threadId: session.threadId, turn: { id: uuid, status: "failed", error: { message: DROPPED_MESSAGE } } } });
    return true;
  }

  async stopBackgroundTasks(input: { sessionId: string; threadRef: ThreadRef }): Promise<void> {
    const session = this.sessions.get(input.threadRef.threadId);
    if (session === undefined) return;
    if (session.activeTurnId !== null && (!session.agentTurn || session.agentAnnounced)) {
      session.translator.markInterruptRequested();
      this.finishTurn(session, session.translator.abortTurn("interrupted"));
    }
    const stoppable = session.query as (Query & { stopTask?: (taskId: string) => Promise<void> }) | null;
    if (stoppable !== null && typeof stoppable.stopTask === "function") {
      await Promise.all(
        [...session.liveTasks].map((taskId) => stoppable.stopTask!(taskId).catch(() => undefined)),
      );
    }
    this.closeQuery(session);
  }

  subscribe(options: RuntimeSubscribeOptions): AsyncIterable<RuntimeEventDraft> {
    return this.channel.iterate(options.signal);
  }

  /** 关掉所有查询（本机服务退出时）。 */
  close(): void {
    this.closing = true;
    for (const session of this.sessions.values()) {
      this.closeQuery(session);
    }
  }

  /** resend：这一轮已经报过开始（从 handed 接过来的），查询没了，在新查询里把它的消息重推一次。 */
  private dispatch(session: ClaudeSession, turn: QueuedTurn, resend = false): void {
    if (session.idleTimer !== null) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    const turnId = turn.turnId;
    session.activeTurnId = turnId;
    session.turnSeen = false;
    session.awaitingStart = null;
    session.sending = true;
    if (!resend) this.emit(session, [...session.translator.beginTurn(turnId), session.translator.userMessage(turnId, turn.clientTurnId)]);
    void (async () => {
      await this.applyTurnSettings(session, turn);
      const input = await this.ensureQuery(session);
      if (session.activeTurnId !== turnId) return;
      input.push(turn.message);
      session.sending = false;
    })().catch((error: unknown) => {
      if (session.activeTurnId !== turnId) return;
      this.finishTurn(session, session.translator.abortTurn(this.startFailure(session, error)));
    });
  }

  /**
   * 上一回合收口时还在 Claude 手里排着的消息：它接着就会被当作下一轮（实测），所以这一刻就接成当前回合、报开始，
   * 账本里的次序和原来「排在 queued 里、收口后立刻发出」一样。消息已经在 Claude 手里，不再推、也不套用设置。
   */
  private adopt(session: ClaudeSession, turn: QueuedTurn): void {
    if (session.idleTimer !== null) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    session.activeTurnId = turn.turnId;
    session.turnSeen = false;
    session.awaitingStart = turn;
    this.emit(session, [...session.translator.beginTurn(turn.turnId), session.translator.userMessage(turn.turnId, turn.clientTurnId)]);
  }

  /** 接过来的这一轮真的开始了（Claude 报了取走，或已经见到带它 ID 的帧）。 */
  private pickedUp(session: ClaudeSession): void {
    const turn = session.awaitingStart;
    if (turn === null) return;
    session.awaitingStart = null;
    this.clearUnhandled(session);
    if (!session.stopOnStart.delete(turn.turnId)) return;
    session.translator.markInterruptRequested();
    void session.query?.interrupt().catch((error: unknown) => this.log({ event: "claude.interrupt_failed", message: messageOf(error) }));
  }

  /**
   * 交出去的一条消息被 Claude 取走、并进了当前回合：在当前回合上报一条归属证据（界面据此标「已并入当前工作」，
   * 委派、回合整理据此认它属于哪一轮）。不在 handed 里的（别的消息、已经处理过的）不动。
   */
  private joinHanded(session: ClaudeSession, uuid: string): void {
    const index = session.handed.findIndex((entry) => entry.turnId === uuid);
    if (index < 0 || session.activeTurnId === null) return;
    const [turn] = session.handed.splice(index, 1);
    if (turn === undefined) return;
    session.joined.add(uuid);
    session.stopOnStart.delete(uuid);
    this.log({ event: "claude.message_joined", sessionId: session.sessionId, turnId: uuid, activeTurnId: session.activeTurnId });
    this.emit(session, [session.translator.userMessage(uuid, turn.clientTurnId)]);
  }

  /** Claude 报的消息状态（command_lifecycle：queued → started → completed，或 cancelled）；只管我们交出去的那些。 */
  private onLifecycle(session: ClaudeSession, message: unknown): void {
    if (message === null || typeof message !== "object") return;
    const m = message as Record<string, unknown>;
    const uuid = m["command_uuid"];
    if (m["type"] !== "command_lifecycle" || typeof uuid !== "string") return;
    if (m["state"] === "queued") {
      const turn = session.awaitingStart?.turnId === uuid ? session.awaitingStart : session.handed.find((entry) => entry.turnId === uuid);
      if (turn !== undefined) turn.acknowledged = true;
    } else if (m["state"] === "started") {
      // 取走时还有回合在跑 = 并进了那一轮；它自己就是接过来的当前回合 = 真的开始了。
      if (session.awaitingStart?.turnId === uuid) this.pickedUp(session);
      else this.joinHanded(session, uuid);
    } else if (m["state"] === "cancelled") {
      // 我们自己收回的（换档后等当前回合结束再发）：不是终态，reclaimHanded 把它放回 queued。
      if (session.reclaiming.has(uuid)) return;
      this.dropHanded(session, uuid, session.withdrawing.has(uuid));
    }
  }

  /**
   * Claude 说空闲了，接过来的这一轮却还没开始：等一小会儿，还没动静就是它没有处理这条——如实收口，不自动重发（需求 R6）。
   * 不当场下结论：这次空闲可能是它取走消息之前报的（或正是它让上一轮收口的那一次），随后就会开始。
   * 还没确认收到的（没报过 queued）不算：说不清它拿没拿到。
   */
  private watchUnhandled(session: ClaudeSession): void {
    this.clearUnhandled(session);
    if (session.awaitingStart === null) return;
    session.unhandledTimer = setTimeout(() => {
      session.unhandledTimer = null;
      while (session.awaitingStart?.acknowledged === true) {
        this.log({ event: "claude.message_unhandled", sessionId: session.sessionId, turnId: session.awaitingStart.turnId });
        this.finishTurn(session, session.translator.abortTurn(UNHANDLED_MESSAGE));
      }
    }, this.options.unhandledGraceMs ?? 10_000);
    session.unhandledTimer.unref?.();
  }

  private clearUnhandled(session: ClaudeSession): void {
    if (session.unhandledTimer !== null) clearTimeout(session.unhandledTimer);
    session.unhandledTimer = null;
  }

  /**
   * 查询没了（我们关的，或进程自己退出）：交给它、还没着落的消息收回来，之后在新查询里按原顺序发出（需求 R5）。
   * 返回要立刻重推的那一轮：从 handed 接成了当前回合、Claude 还没碰它的（只重推一次）。已经并入的随当前回合一起收口。
   */
  private recoverHanded(session: ClaudeSession): QueuedTurn | null {
    session.capabilities = new Set();
    this.clearUnhandled(session);
    if (session.handed.length > 0) {
      const back = session.handed;
      session.handed = [];
      const keep: QueuedTurn[] = [];
      for (const turn of back) {
        if (session.stopOnStart.delete(turn.turnId)) {
          // 人已经点了停止、它还没开始：不再发，按停止给终态。
          this.emitRaw(session, { type: "turn.interrupted", payload: { threadId: session.threadId, turn: { id: turn.turnId, status: "interrupted", error: null } } });
        } else {
          keep.push(turn);
        }
      }
      session.queued.unshift(...keep);
    }
    const waiting = session.awaitingStart;
    session.awaitingStart = null;
    if (waiting === null || session.activeTurnId !== waiting.turnId || waiting.resent === true || this.closing) return null;
    waiting.resent = true;
    return waiting;
  }

  /**
   * 查询没了之后给交出去的消息一个交代（recoverHanded），并处理接过来还没开始的那一轮：人已经点了停止的按停止收口，
   * 否则在新查询里重发一次。返回 true = 当前回合已经有了交代（重发了，或收口了）。
   */
  private afterQueryGone(session: ClaudeSession): boolean {
    const waiting = this.recoverHanded(session);
    if (waiting === null) return false;
    if (session.stopOnStart.delete(waiting.turnId)) {
      session.translator.markInterruptRequested();
      this.finishTurn(session, session.translator.abortTurn("interrupted before it started"));
    } else {
      this.dispatch(session, waiting, true);
    }
    return true;
  }

  /** 回合开始时让查询用上这个回合的档位与模型（跨只读、完全访问要重启查询，续接不丢历史）。 */
  private async applyTurnSettings(session: ClaudeSession, turn: QueuedTurn): Promise<void> {
    session.approvalMode = turn.approvalMode;
    const modelChanged = turn.model !== undefined && turn.model !== session.model;
    if (modelChanged) session.model = turn.model;
    const effortChanged = turn.effort !== undefined && turn.effort !== session.effort;
    if (effortChanged) session.effort = turn.effort;
    const fresh = turn.freshQuery === true;
    delete turn.freshQuery;
    const live = session.query;
    if (live === null || session.queryMode === null) return;
    // 从 Claude 手里收回来的消息：它在这条查询里已经作废，换一条新的再发（续接不丢历史）。
    if (fresh) {
      this.closeQuery(session);
      return;
    }
    // 本会话启用的 Skill 集合变了（续接时重新组装过，C1-3）：重启查询（续接不丢历史），用上新的插件目录。
    if (session.querySkills !== skillSetFingerprint(session.skills)) {
      this.closeQuery(session);
      return;
    }
    // 跨只读 / 完全访问，或接入改了（A2：换了接入方式、Key 或地址）：重启查询，下面续接时用上新的。
    if (!sameQueryShape(session.queryMode, turn.approvalMode) || session.queryAccess !== (this.options.launch?.(turn.approvalMode === "readonly")?.fingerprint ?? "")) {
      this.closeQuery(session);
      return;
    }
    if (session.queryMode !== turn.approvalMode) {
      await this.control(session, (query) => query.setPermissionMode(claudePermissionOptions(turn.approvalMode, this.protectedPathsFor(session)).permissionMode));
      session.queryMode = turn.approvalMode;
    }
    if (modelChanged) {
      await this.control(session, (query) => query.setModel(turn.model ?? undefined));
    }
    if (effortChanged) {
      await this.control(session, (query) => query.applyFlagSettings({ effortLevel: claudeEffort(session.effort) }));
    }
  }

  /**
   * 这个会话拒读的目录与文件：所有档位的（密钥与登录令牌），房间任务再加拒读清单（ADR-0026）；原路径与真实路径都拒。
   */
  private protectedPathsFor(session: Pick<ClaudeSession, "roomTask">): { dirs: string[]; files: string[] } {
    const room = session.roomTask ? (this.options.roomDenyList?.() ?? { dirs: [], files: [] }) : { dirs: [], files: [] };
    return denyPathForms({ dirs: [...(this.options.protectedDirs ?? []), ...room.dirs], files: room.files });
  }

  /** 回合收口：发出事件，接着跑排队的下一个；都跑完了开始计闲置。 */
  private finishTurn(session: ClaudeSession, events: TranslatedEvent[]): void {
    this.emit(session, events);
    // 占住却没报出的那段不算一个回合：登录失效的记号是上一回合留下的，不再回调。
    if (session.translator.authFailed && !(session.agentTurn && !session.agentAnnounced)) {
      this.options.onAuthRequired?.();
    }
    session.activeTurnId = null;
    session.agentTurn = false;
    session.agentAnnounced = false;
    session.joined.clear();
    session.awaitingStart = null;
    session.sending = false;
    this.clearUnhandled(session);
    if (session.reserveTimer !== null) clearTimeout(session.reserveTimer);
    session.reserveTimer = null;
    this.emitBackgroundState(session);
    // 先接 Claude 手里排着的（它会先跑这些），都没有了再发 SuDuo 这边排着的。
    const handed = session.handed[0];
    if (handed !== undefined) {
      if (this.fitsQuery(session, handed)) {
        session.handed.shift();
        this.adopt(session, handed);
        return;
      }
      // 交出之后档位、接入或 Skill 变了（只能在查询启动时定）：不能让它在旧的查询里跑。关掉这条查询，
      // Claude 手里排着的随之作废、收回到 queued（recoverHanded），下面照常按新设置在新查询里发。
      this.log({ event: "claude.handed_reclaimed", sessionId: session.sessionId, reason: "settings_changed", count: session.handed.length });
      this.closeQuery(session);
    }
    const next = session.queued.shift();
    if (next !== undefined) {
      this.dispatch(session, next);
    } else {
      this.scheduleIdle(session);
    }
  }

  /**
   * 闲着就开始倒计时，到点关掉查询（claude 进程常驻占内存；下个回合续接）。还有后台任务在跑时不按闲置算，只按上限
   * （backgroundIdleMaxMs，从后台任务最近一次增减算起）兜底；后台任务有变化时重新计时。
   */
  private scheduleIdle(session: ClaudeSession): void {
    if (session.idleTimer !== null) clearTimeout(session.idleTimer);
    session.idleTimer = null;
    // 查询还在启动（启动期间点了停止）也计时：启动完成后没有消息再来重新计时。
    if (session.query === null && session.starting === null) return;
    const background = session.liveTasks.size > 0;
    session.idleTimer = setTimeout(
      () => {
        session.idleTimer = null;
        if (session.activeTurnId !== null || session.queued.length > 0) return;
        if (session.starting !== null) {
          this.scheduleIdle(session);
          return;
        }
        if (session.liveTasks.size > 0) this.log({ event: "claude.idle_close_with_background", sessionId: session.sessionId, tasks: session.liveTasks.size });
        this.closeQuery(session);
      },
      background ? (this.options.backgroundIdleMaxMs ?? 6 * 60 * 60_000) : (this.options.idleMs ?? 10 * 60_000),
    );
    session.idleTimer.unref?.();
  }

  /**
   * 没有回合在跑时 Claude 又开始干活了（后台任务结束后收到通知自动继续）：先占住一个回合（trigger = agent），
   * 模型真开始回话时报出去（announceAgentTurn）；运行中、停止、等你确认、收尾都和普通回合一样，它的 result 到了照常收口。
   */
  private reserveAgentTurn(session: ClaudeSession): void {
    if (session.idleTimer !== null) clearTimeout(session.idleTimer);
    session.idleTimer = null;
    const turnId = randomUUID();
    session.activeTurnId = turnId;
    session.agentTurn = true;
    session.agentAnnounced = false;
    session.turnSeen = true;
    this.emitBackgroundState(session);
    this.log({ event: "claude.agent_turn_reserved", sessionId: session.sessionId, turnId });
    session.reserveTimer = setTimeout(() => {
      session.reserveTimer = null;
      if (session.activeTurnId !== turnId || session.agentAnnounced) return;
      // 说了开始却一直没回话：放开，排着的消息照常发；之后真回话了照旧补回合（或算在那条消息上）。
      this.log({ event: "claude.agent_reserve_released", sessionId: session.sessionId, turnId });
      this.finishTurn(session, []);
    }, this.options.agentReserveMs ?? 20_000);
    session.reserveTimer.unref?.();
  }

  private extendReserve(session: ClaudeSession): void {
    if (session.reserveTimer === null) return;
    session.reserveTimer.refresh();
  }

  private announceAgentTurn(session: ClaudeSession): void {
    if (session.activeTurnId === null) return;
    if (session.reserveTimer !== null) clearTimeout(session.reserveTimer);
    session.reserveTimer = null;
    session.agentAnnounced = true;
    this.log({ event: "claude.agent_turn_started", sessionId: session.sessionId, turnId: session.activeTurnId });
    this.emit(session, session.translator.beginTurn(session.activeTurnId, "agent"));
    this.emitBackgroundState(session);
  }

  /** 记后台任务的增减与摘要变化（见 ClaudeSession.liveTasks）；集合或详情有变化返回 true。 */
  private trackBackground(session: ClaudeSession, message: unknown): boolean {
    const m = message !== null && typeof message === "object" ? (message as Record<string, unknown>) : {};
    const before = session.liveTasks.size;
    if (m["type"] === "system") {
      const subtype = m["subtype"];
      if (subtype === "background_tasks_changed" && Array.isArray(m["tasks"])) {
        session.tasksLevelSeen = true;
        const next = new Set<string>();
        let metaChanged = false;
        for (const raw of m["tasks"] as Array<Record<string, unknown>>) {
          if (raw["ambient"] === true || typeof raw["task_id"] !== "string") continue;
          const id = raw["task_id"];
          next.add(id);
          const prev = session.taskMeta.get(id);
          const item = describeClaudeTask(id, raw, prev);
          if (prev === undefined || prev.title !== item.title || prev.detail !== item.detail || prev.kind !== item.kind) {
            session.taskMeta.set(id, item);
            metaChanged = true;
          }
        }
        for (const id of [...session.taskMeta.keys()]) {
          if (!next.has(id)) session.taskMeta.delete(id);
        }
        const changed = next.size !== before || [...next].some((id) => !session.liveTasks.has(id)) || metaChanged;
        session.liveTasks = next;
        return changed;
      }
      if (subtype === "task_started" && typeof m["task_id"] === "string" && m["ambient"] !== true) {
        const id = m["task_id"];
        const prev = session.taskMeta.get(id);
        session.taskMeta.set(id, describeClaudeTask(id, m, prev));
        if (!session.tasksLevelSeen) session.liveTasks.add(id);
        return true;
      }
      if (subtype === "task_progress" && typeof m["task_id"] === "string") {
        const id = m["task_id"];
        if (!session.liveTasks.has(id) && !session.taskMeta.has(id)) return false;
        const prev = session.taskMeta.get(id);
        const updated = describeClaudeTask(id, m, prev);
        if (prev?.title === updated.title && prev?.detail === updated.detail) return false;
        session.taskMeta.set(id, updated);
        return true;
      }
      if (subtype === "task_notification" && typeof m["task_id"] === "string") {
        const id = m["task_id"];
        session.taskMeta.delete(id);
        if (!session.tasksLevelSeen) session.liveTasks.delete(id);
        return session.liveTasks.size !== before;
      }
    }
    return false;
  }

  private emitBackgroundState(session: ClaudeSession): void {
    const tasks: BackgroundTaskItem[] = [...session.liveTasks].map(
      (id) => session.taskMeta.get(id) ?? { taskId: id, kind: "other", title: id },
    );
    const awaitingFollowup = session.agentTurn && !session.agentAnnounced;
    const payload: BackgroundTasksUpdatedPayload = {
      tasks,
      ...(awaitingFollowup ? { awaitingFollowup: true } : {}),
    };
    const serialized = JSON.stringify(payload);
    if (serialized === session.lastBackgroundJson) return;
    session.lastBackgroundJson = serialized;
    this.emitRaw(session, {
      type: "background.tasks-updated",
      payload: payload as unknown as JsonValue,
    });
  }

  /** 同一会话只启动一条查询：并发的回合（启动中被中断后紧接着的下一条）等同一个。 */
  private ensureQuery(session: ClaudeSession): Promise<InputQueue> {
    if (session.query !== null && session.input !== null) {
      return Promise.resolve(session.input);
    }
    session.starting ??= this.startQuery(session).finally(() => {
      session.starting = null;
    });
    return session.starting;
  }

  private async startQuery(session: ClaudeSession): Promise<InputQueue> {
    const executable = this.options.resolveExecutable();
    if (executable === null) {
      throw new Error("Claude Code CLI (claude) is not installed or not on PATH");
    }
    const sdk = await this.sdk();
    const resume = await sdk.sessionExists(session.threadId, session.cwd).catch(() => false);
    if (resume) session.historyExpected = true;
    else if (session.historyExpected) {
      // 前端按 code 用看的人的语言渲染；message 是给旧客户端的英文兜底。
      this.emitRaw(session, {
        type: "runtime.warning",
        payload: {
          code: "agent-history-missing",
          message: "Claude Code could not find its earlier record of this session (it may have been cleaned up, or the project folder moved). This turn starts fresh; the agent cannot see the earlier context.",
          params: { agent: "Claude Code" },
        } satisfies RuntimeNoticePayload,
      });
    }
    const writeProtected = pathForms(this.options.writeProtectedDirs ?? []);
    const permissions = claudePermissionOptions(session.approvalMode, this.protectedPathsFor(session), writeProtected);
    const connectionId = randomUUID();
    const input = new InputQueue();
    session.stderr = [];
    // 接入（A2）：用 SuDuo 保管的 Key 时走 flag 层设置文件（Key 不进进程环境，也不在命令行参数里）；只读档的文件另关 hooks（R11）。
    // 自动档的沙箱配置：用 SuDuo 保管的 Key 时写进那份设置文件（SDK 不允许设置文件路径与 sandbox 选项并用），否则作为选项传。
    const launch = this.options.launch?.(session.approvalMode === "readonly", permissions.sandbox as JsonValue | undefined) ?? null;
    if (launch !== null) {
      this.log({ event: "launch.assembled", agent: CLAUDE_AGENT_ID, access: "suduo_key", sessionId: session.sessionId });
    }
    const skillPlugin = this.acquireSkillPlugin(session);
    const options: Options = {
      cwd: session.cwd,
      pathToClaudeCodeExecutable: executable,
      // 如实标识调用方（ADR-0016 第 5 条）；只读档的额外开关见 claudePermissionOptions。
      // EMIT_SESSION_STATE_EVENTS：把 session_state_changed 也给我们（默认只给 SDK 自己用），它自己接着干的那段据此收口。
      env: withLoopbackNoProxy({
        ...this.options.env(),
        CLAUDE_AGENT_SDK_CLIENT_APP: "suduo",
        CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1",
        ...permissions.env,
      }),
      // 已有记录就续接；还没有（新会话，或建好后还没跑过回合）就用这个 ID 新开，线程 ID 前后一致。
      ...(resume ? { resume: session.threadId } : { sessionId: session.threadId }),
      permissionMode: permissions.permissionMode,
      ...(permissions.allowDangerouslySkipPermissions === true ? { allowDangerouslySkipPermissions: true } : {}),
      settingSources: permissions.settingSources,
      ...(launch !== null ? { settings: launch.settingsPath } : permissions.settings === undefined ? {} : { settings: permissions.settings }),
      ...(permissions.tools === undefined ? {} : { tools: permissions.tools }),
      strictMcpConfig: permissions.strictMcpConfig,
      allowedTools: permissions.allowedTools,
      disallowedTools: [...permissions.disallowedTools, ...claudeWriteProtectRules(writeProtected)],
      ...(permissions.sandbox === undefined || launch !== null ? {} : { sandbox: permissions.sandbox }),
      includePartialMessages: true,
      systemPrompt:
        session.developerInstructions === undefined
          ? { type: "preset", preset: "claude_code" }
          : { type: "preset", preset: "claude_code", append: session.developerInstructions },
      mcpServers: this.mcpServers(session),
      // SuDuo 托管的 Skills（C1-3）：本地插件 `suduo`。不放进 additionalDirectories（复核：自动档会连带放行改、删），读附属文件见 canUseTool。
      ...(skillPlugin === null ? {} : { plugins: [{ type: "local" as const, path: skillPlugin.path, skipMcpDiscovery: true }] }),
      canUseTool: this.canUseTool(session, connectionId),
      hooks: this.suDuoHooks(session),
      ...(typeof session.model === "string" ? { model: session.model } : {}),
      ...(claudeEffort(session.effort) === null ? {} : { effort: claudeEffort(session.effort)! }),
      stderr: (data: string) => {
        session.stderr.push(data);
        if (session.stderr.length > 40) session.stderr.shift();
      },
    };
    const query = sdk.query({ prompt: input, options });
    // 新进程：上一个进程的后台任务已经随它结束（level 信号按进程算，从空开始）。
    session.liveTasks = new Set();
    session.taskMeta.clear();
    session.tasksLevelSeen = false;
    session.query = query;
    session.input = input;
    session.connectionId = connectionId;
    session.capabilities = new Set();
    session.queryMode = session.approvalMode;
    session.queryAccess = launch?.fingerprint ?? "";
    session.querySkills = skillSetFingerprint(session.skills);
    void this.pump(session, query, connectionId);
    this.reportModels(query);
    return input;
  }

  /**
   * 问 Claude 这次能用哪些模型（技术设计 D-T5）：查询初始化时就带回来，不另起进程；每次启动查询都问一遍
   * （登录方式、订阅档位可能变了）。拿不到（老版本、启动失败）就算了，开工对话框用上一次的或兜底。
   */
  private reportModels(query: Query): void {
    const listener = this.options.onSupportedModels;
    if (listener === undefined || typeof query.supportedModels !== "function") return;
    void query
      .supportedModels()
      .then((models) => {
        if (Array.isArray(models)) listener(models);
      })
      .catch((error: unknown) => this.log({ event: "claude.supported_models_failed", message: messageOf(error) }));
  }

  private async pump(session: ClaudeSession, query: Query, connectionId: string): Promise<void> {
    let failure: unknown = null;
    try {
      for await (const message of query) {
        if (session.connectionId !== connectionId) break;
        noteCapabilities(session.capabilities, message);
        this.onLifecycle(session, message);
        const tasksChanged = this.trackBackground(session, message);
        if (tasksChanged) this.emitBackgroundState(session);
        // 没有回合在跑、Claude 却说开始干活了（后台任务结束后自动继续）：先占住一个回合，模型真开始回话时报出去，
        // 这一段的条目归到它下面；老版本 CLI 不报状态，直接按模型回话补。
        if (session.activeTurnId === null && session.queued.length === 0 && (isSessionRunning(message) || startsAgentWork(message))) this.reserveAgentTurn(session);
        if (session.agentTurn && !session.agentAnnounced) {
          // 占住期间 Claude 还在动（请求模型、压缩上下文、重试）：顺延放开的时间；真开始回话（或压缩）就报出去。
          if (startsAgentWork(message)) this.announceAgentTurn(session);
          else if (isMainThread(message)) this.extendReserve(session);
        }
        const stamps = replyStamps(message);
        // 并进当前回合的消息带回来的帧也算这个回合的（几条消息被 Claude 合成一轮时，帧上带的是最后一条的 uuid）。
        const mine = (id: string) => id === session.activeTurnId || session.joined.has(id);
        if (session.activeTurnId !== null && stamps.some(mine)) session.turnSeen = true;
        if (session.awaitingStart !== null && stamps.includes(session.awaitingStart.turnId)) this.pickedUp(session);
        const isResult = (message as { type?: unknown }).type === "result";
        if (isResult && session.activeTurnId !== null && !session.agentTurn && !answersTurn(message, mine)) {
          // 不是这个回合的 result（Claude 自己那段的：后台任务的通知，或续接时补报的已结束任务）：这个回合不收口，用量照记。
          session.historyExpected = true;
          this.log({ event: "claude.foreign_result", sessionId: session.sessionId, turnId: session.activeTurnId, origin: originKind(message) ?? null });
          this.emit(session, session.translator.foreignResult(message));
          continue;
        }
        // 以 result 的名单为准：名单里有、消息状态却没报取走的，也按并入记（证据要发在这一轮的终态之前）。
        if (isResult) for (const id of stamps) this.joinHanded(session, id);
        const events = session.translator.translate(message);
        if (isResult) {
          // Claude 真跑完了一个回合：它自己的会话记录已经写下（启动失败、开跑前中断走 abortTurn，不算）。
          session.historyExpected = true;
          this.finishTurn(session, events);
        } else if (session.activeTurnId !== null && session.turnSeen && isSessionIdle(message)) {
          // 回过这个回合（或它自己接着干的那段）却没给 result 就闲下来了：以「闲下来」收口，免得一直显示在跑。
          this.emit(session, events);
          session.historyExpected = true;
          this.finishTurn(session, session.translator.endTurn());
        } else {
          this.emit(session, events);
          // 闲着时后台任务有增减：重新计时（有任务按上限，没了按闲置）。
          if (session.activeTurnId === null && tasksChanged) this.scheduleIdle(session);
        }
        // Claude 说空闲了、接过来的那一轮却还没开始：过一会儿还没动静才算它没处理（watchUnhandled）；它又动起来就不算。
        if (isSessionIdle(message)) this.watchUnhandled(session);
        else if (isSessionRunning(message)) this.clearUnhandled(session);
      }
    } catch (error) {
      failure = error;
    }
    if (session.connectionId !== connectionId) {
      return;
    }
    // 查询结束（我们关掉的、进程退出或出错）：这条查询上的审批作废，正在跑的回合收口。
    session.query = null;
    session.input = null;
    this.releaseSkillPlugin(session);
    for (const [approvalRef, pending] of session.approvals) {
      if (pending.connectionId === connectionId) session.approvals.delete(approvalRef);
    }
    this.emitRaw(session, { type: "runtime.connection-closed", payload: { connectionId } });
    this.backgroundEnded(session);
    if (!this.afterQueryGone(session) && session.activeTurnId !== null) {
      this.finishTurn(session, session.translator.abortTurn(this.startFailure(session, failure ?? new Error("Claude Code exited"))));
    }
  }

  private canUseTool(session: ClaudeSession, connectionId: string): CanUseTool {
    return (toolName, input, options) => {
      // 读 SuDuo 挂的 Skill 的附属文件（C1-3 复核）：插件目录与本会话的 Skill 目录里只读不来问。
      if (skillReadAllowed(toolName, input, options.blockedPath, session.skillReadRoots)) return Promise.resolve({ behavior: "allow", updatedInput: input });
      if (toolName === "AskUserQuestion") {
        // 选择题式提问的界面还没有（S5）：让它在回复里直接问。
        return Promise.resolve({ behavior: "deny", message: "Ask the user in your reply instead; this client can't show multiple-choice questions." });
      }
      const suDuoTool = suDuoMcpToolName(toolName, options.mcpServer);
      if (suDuoTool !== null) return this.suDuoToolPermission(session, connectionId, suDuoTool, input, options);
      // 运行中切换了确认方式（§4.3 / R5）：按实时 session.approvalMode 立即裁决（受保护目录已在启动 disallowedTools 兜底，blockedPath 命中受保护路径时不自动放行）。
      if (session.approvalMode === "readonly") {
        if ((CLAUDE_READ_ONLY_TOOLS as readonly string[]).includes(toolName) && options.blockedPath === undefined) {
          return Promise.resolve({ behavior: "allow", updatedInput: input });
        }
        return Promise.resolve({ behavior: "deny", message: "This session is read-only, so SuDuo doesn't run write tools." });
      }
      if (session.approvalMode === "full") {
        return Promise.resolve({ behavior: "allow", updatedInput: input });
      }
      if (
        session.approvalMode === "auto" &&
        options.blockedPath === undefined &&
        (toolName === "Edit" || toolName === "Write" || toolName === "MultiEdit" || toolName === "NotebookEdit")
      ) {
        const rawTarget = input["file_path"] ?? input["notebook_path"] ?? input["path"];
        if (typeof rawTarget === "string" && rawTarget.trim() !== "") {
          const rel = path.relative(session.cwd, path.resolve(session.cwd, rawTarget));
          if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
            return Promise.resolve({ behavior: "allow", updatedInput: input });
          }
        }
      }
      const approvalRef = randomUUID();
      const suggestions = options.suggestions ?? [];
      const described = describePermission(toolName, input, {
        cwd: session.cwd,
        toolUseId: options.toolUseID,
        ...(options.title === undefined ? {} : { title: options.title }),
        ...(options.blockedPath === undefined ? {} : { blockedPath: options.blockedPath }),
        ...(options.decisionReason === undefined ? {} : { decisionReason: options.decisionReason }),
      });
      const choices: ApprovalOption[] = [
        { id: "accept", decision: "accept" },
        ...(sessionRules(suggestions).length > 0 && options.suppressAlwaysAllowRule !== true ? [{ id: "acceptForSession", decision: "acceptForSession" } as const] : []),
        { id: "decline", decision: "decline" },
        { id: "cancel", decision: "cancel" },
      ];
      return new Promise<PermissionResult>((resolve) => {
        session.approvals.set(approvalRef, { resolve, toolUseId: options.toolUseID, input, suggestions, connectionId });
        options.signal.addEventListener(
          "abort",
          () => {
            if (!session.approvals.delete(approvalRef)) return;
            resolve({ behavior: "deny", message: "The request was withdrawn." });
            // Claude 撤回了这次请求（回合被中断等）：确认卡作废。
            this.emitRaw(session, { type: "approval.withdrawn", payload: { approvalRef, reason: "Claude withdrew this permission request" } });
          },
          { once: true },
        );
        this.emit(session, [
          {
            type: "approval.requested",
            payload: {
              kind: described.kind,
              approvalRef,
              connectionId,
              requestId: options.requestId,
              nativeMethod: "claude/canUseTool",
              request: described.request,
              subject: described.subject,
              options: choices as unknown as JsonValue,
              display: described.display,
            },
          },
        ]);
      });
    };
  }

  /**
   * SuDuo 工具的调用前确认（C1-2，ADR-0020）：只读、或本会话已完全同意的写直接放行；其余弹 SuDuo 的确认卡
   * （同意 / 完全同意 / 拒绝），与 Codex、ACP 同一种卡。
   */
  private async suDuoToolPermission(
    session: ClaudeSession,
    connectionId: string,
    tool: string,
    input: Record<string, unknown>,
    options: Parameters<CanUseTool>[2],
  ): Promise<PermissionResult> {
    const verdict = await toolVerdictAsync(this.options.toolGate, session.sessionId, session.toolServer, tool, session.approvalMode === "readonly");
    if (verdict.verdict === "allow") return { behavior: "allow", updatedInput: input };
    if (verdict.verdict === "deny") return { behavior: "deny", message: "This session is read-only, so SuDuo doesn't run write tools." };
    const entry = verdict.entry;
    // 出卡前的补充（K10、K11、K22，见 tool-gate.ts）：不出卡时放行这一次，由工具调用本身说明。
    const extras = await toolCardExtras(this.options.toolGate, session.sessionId, entry?.tool ?? tool, input);
    // 备卡期间 Claude 已撤回这次请求（回合中断等，X4 复核）：不出卡、不记审批，按拒绝回（撤回后 Claude 不再看回包）。
    if (options.signal.aborted) return { behavior: "deny", message: "The request was withdrawn." };
    if (extras.skip === true) return { behavior: "allow", updatedInput: input };
    const approvalRef = randomUUID();
    const args = toolCallArguments(input);
    return new Promise<PermissionResult>((resolve) => {
      session.approvals.set(approvalRef, { resolve, toolUseId: options.toolUseID, input, suggestions: [], connectionId, toolCall: true });
      options.signal.addEventListener(
        "abort",
        () => {
          if (!session.approvals.delete(approvalRef)) return;
          resolve({ behavior: "deny", message: "The request was withdrawn." });
          this.emitRaw(session, { type: "approval.withdrawn", payload: { approvalRef, reason: "Claude withdrew this permission request" } });
        },
        { once: true },
      );
      this.emit(session, [
        {
          type: "approval.requested",
          payload: {
            kind: "other",
            approvalRef,
            connectionId,
            requestId: options.requestId,
            nativeMethod: "claude/canUseTool",
            request: { toolName: "mcp__" + SUDUO_MCP_SERVER_NAME + "__" + tool, itemId: options.toolUseID, tool: entry?.tool ?? tool, arguments: args },
            subject: "tool",
            options: extras.options as unknown as JsonValue,
            display: { toolName: toolGateLabel(entry, tool) },
            toolCall: {
              tool: entry?.tool ?? tool,
              upstreamTool: entry?.upstreamTool ?? null,
              source: (entry?.source ?? { kind: "suduo" }) as unknown as JsonValue,
              risk: "write",
              arguments: args,
              agentId: CLAUDE_AGENT_ID,
              agentName: "Claude Code",
              channel: "agent",
              expiresAt: null,
              ...toolCardPreviews(extras),
            },
          },
        },
      ]);
    });
  }

  /**
   * SuDuo 工具的 PreToolUse 钩子（C1-2，2026-10-12 实测）：写工具在完全访问档回 "ask" 转进 canUseTool（否则不问就执行），
   * 在只读档回 "deny"（只读档整体放行 SuDuo 工具，写的要拦下）。只读工具不表态。钩子是 SDK 回调，不受
   * `disableAllHooks` 影响；不写任何设置文件。
   */
  private suDuoHooks(session: ClaudeSession): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
    return {
      PreToolUse: [
        {
          matcher: SUDUO_TOOL_HOOK_MATCHER,
          hooks: [
            async (input) => {
              const toolName = "tool_name" in input && typeof input.tool_name === "string" ? input.tool_name : "";
              const tool = suDuoMcpToolName(toolName, undefined);
              if (tool === null) return {};
              // 工具表里还没有（我的 MCP 的清单没列出来）就先去列一遍，仍不知道再按写处理（复核低 5b）。
              const gate = this.options.toolGate;
              const entry =
                gate === undefined
                  ? staticToolEntry(session.toolServer, tool)
                  : (gate.describe(session.sessionId, tool) ?? (await gate.describeAsync?.(session.sessionId, tool).catch(() => null)) ?? null);
              const decision = suDuoHookDecision(session.approvalMode, entry?.risk ?? "write", entry?.readonlyAllowed === true);
              if (decision === null) return {};
              return {
                hookSpecificOutput: {
                  hookEventName: "PreToolUse",
                  permissionDecision: decision,
                  permissionDecisionReason: decision === "deny" ? "This session is read-only, so SuDuo doesn't run write tools." : "SuDuo asks before write tools run.",
                },
              };
            },
          ],
        },
      ],
    };
  }

  private mcpServers(session: ClaudeSession): Record<string, McpServerConfig> {
    const server = session.toolServer;
    if (server === null) return {};
    return {
      [SUDUO_MCP_SERVER_NAME]: {
        type: "http",
        url: server.url,
        headers: { Authorization: `Bearer ${server.token}` },
        // 写工具会挂起等用户确认；服务端在它到点前转草稿（ADR-0015）。
        timeout: server.toolTimeoutSec * 1000,
      },
    };
  }

  /** 对活着的查询发控制请求（回合开始前）；被拒（如模型名不认）就按新参数重启查询，不让这次发送失败。 */
  private async control(session: ClaudeSession, request: (query: Query) => Promise<void>): Promise<void> {
    const query = session.query;
    if (query === null) return;
    try {
      await request(query);
    } catch (error) {
      this.log({ event: "claude.control_failed", message: messageOf(error) });
      this.closeQuery(session);
    }
  }

  private closeQuery(session: ClaudeSession): void {
    const query = session.query;
    const oldConnectionId = session.connectionId;
    if (session.idleTimer !== null) clearTimeout(session.idleTimer);
    session.idleTimer = null;
    // 占住还没报出的那段随进程一起没了：放掉（这条查询的 pump 不再收口它）。
    if (session.reserveTimer !== null) clearTimeout(session.reserveTimer);
    session.reserveTimer = null;
    if (session.agentTurn && !session.agentAnnounced) {
      session.activeTurnId = null;
      session.agentTurn = false;
    }
    if (query !== null && oldConnectionId !== "") {
      for (const [approvalRef, pending] of session.approvals) {
        if (pending.connectionId === oldConnectionId) {
          session.approvals.delete(approvalRef);
          pending.resolve({ behavior: "deny", message: "The session query was closed." });
        }
      }
      this.emitRaw(session, { type: "runtime.connection-closed", payload: { connectionId: oldConnectionId } });
    }
    // 关掉进程会把 Claude 起的后台任务一起结束（换权限档、换 Skill、改接入要重启，或后台任务等太久）：在时间线上说一声。
    if (query !== null) this.backgroundEnded(session);
    session.connectionId = "";
    session.queryMode = null;
    session.query = null;
    session.input?.end();
    session.input = null;
    query?.close();
    this.releaseSkillPlugin(session);
    this.afterQueryGone(session);
  }

  /** 进程没了（我们关的或它自己退出）而它起的后台任务还在记着：它们一起结束了，在时间线上说一声；清空记录。 */
  private backgroundEnded(session: ClaudeSession): void {
    const count = session.liveTasks.size;
    session.liveTasks = new Set();
    session.taskMeta.clear();
    session.tasksLevelSeen = false;
    this.emit(session, session.translator.closeBackgroundTools());
    this.emitBackgroundState(session);
    if (count === 0) return;
    this.log({ event: "claude.background_tasks_ended", sessionId: session.sessionId, tasks: count });
    this.emitRaw(session, {
      type: "runtime.warning",
      payload: {
        code: "agent-background-tasks-ended",
        message: `Claude Code's process ended (restarted or exited), so the ${String(count)} background task(s) it was running were stopped.`,
        params: { agent: "Claude Code", count },
      } satisfies RuntimeNoticePayload,
    });
  }

  /** 还活着的 Claude 进程数（Agent 升级后它们仍是旧版本，ADR-0035）。 */
  liveProcessCount(): number {
    let count = 0;
    for (const session of this.sessions.values()) if (session.query !== null) count += 1;
    return count;
  }

  /**
   * 账本里看不出在跑、其实 Claude 在干活的会话数：闲着只剩后台任务在跑的，和 Claude 刚说开始自己干、还没报出回合的
   * （桌面应用退出、更新前的确认把它们也算作在运行）。
   */
  backgroundOnlySessions(): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.query === null) continue;
      if ((session.activeTurnId === null && session.liveTasks.size > 0) || (session.agentTurn && !session.agentAnnounced)) count += 1;
    }
    return count;
  }

  /**
   * 这条查询要挂的 Skill 插件目录（C1-3）：本会话有启用的 Skill 才挂；目录建不起来不拦查询，只是这次不挂 Skill
   * （技术设计 4.1「能力挂载单项失败不阻断开会话」）。
   */
  private acquireSkillPlugin(session: ClaudeSession): ClaudeSkillPluginLease | null {
    this.releaseSkillPlugin(session);
    const enabled = session.skills?.enabled ?? [];
    const host = this.options.skillPlugins;
    if (enabled.length === 0 || host === undefined) return null;
    try {
      session.skillLease = host.acquire(enabled);
    } catch (error) {
      this.log({ event: "claude.skill_plugin_failed", sessionId: session.sessionId, message: messageOf(error) });
      return null;
    }
    if (session.skillLease !== null) this.log({ event: "claude.skills_mounted", sessionId: session.sessionId, skills: enabled.length });
    session.skillReadRoots = skillReadRoots(session.skillLease?.directories ?? []);
    return session.skillLease;
  }

  private releaseSkillPlugin(session: ClaudeSession): void {
    session.skillLease?.release();
    session.skillLease = null;
    session.skillReadRoots = [];
  }

  /**
   * 会话名（需求「会话自动命名」）：Claude Code 第一条消息时自己另调小模型起名、写进会话记录（SDK 模式也起），
   * 这里只读，不多花钱。起名与主回合并行，回合刚结束时可能还没写完：隔一会儿再读，最多读 4 次（只读已有的时读 1 次）。
   */
  async sessionTitle(input: SessionTitleInput): Promise<string | null> {
    const sdk = await this.sdk();
    const readInfo = sdk.sessionInfo;
    if (readInfo === undefined) return null;
    const cwd = this.sessions.get(input.threadRef.threadId)?.cwd ?? input.cwd;
    const reads = input.mayGenerate === false ? 1 : 4;
    for (let read = 0; read < reads; read += 1) {
      if (read > 0 && !(await pause(this.options.titlePollMs ?? 2_500, input.signal))) return null;
      const info = await readInfo(input.threadRef.threadId, cwd).catch((error: unknown) => {
        this.log({ event: "claude.session_info_failed", sessionId: input.sessionId, message: messageOf(error) });
        return undefined;
      });
      const title = claudeSessionTitle(info);
      if (title !== null) return title;
    }
    return null;
  }

  /** 能力库或项目启用变了（C1-3 复核）：换上现在该挂的，下个回合开始时集合变了就重启查询（不打断进行中的回合）。 */
  refreshSkills(mountFor: (sessionId: string) => RuntimeSkillMount | undefined): string[] {
    for (const session of this.sessions.values()) {
      const next = mountFor(session.sessionId);
      if (next !== undefined) session.skills = next;
    }
    // 线程不用重载（查询重启时续接）。
    return [];
  }

  private startFailure(session: ClaudeSession, error: unknown): string {
    const detail = session.stderr.join("").trim().split("\n").slice(-5).join("\n");
    return [messageOf(error), detail].filter((part) => part !== "").join("\n");
  }

  private sessionOf(threadRef: ThreadRef): ClaudeSession {
    const session = this.sessions.get(threadRef.threadId);
    if (session === undefined) {
      throw new Error("Claude thread is not loaded: " + threadRef.threadId);
    }
    return session;
  }

  private threadRef(threadId: string): ThreadRef {
    return { runtimeId: this.runtimeId, runtimeKind: this.runtimeKind, threadId };
  }

  private emit(session: ClaudeSession, events: TranslatedEvent[]): void {
    for (const event of events) {
      this.emitRaw(session, event);
    }
  }

  private emitRaw(session: ClaudeSession, event: TranslatedEvent): void {
    this.ordinal += 1;
    // 占住还没报出去的回合不当归属（账本里没有它的开始）；后台快照是会话级事件，不挂具体回合。
    const turnId =
      event.type === "background.tasks-updated"
        ? null
        : (turnIdOf(event.payload) ?? (session.agentTurn && !session.agentAnnounced ? null : session.activeTurnId));
    this.channel.push({
      source: "runtime:" + this.runtimeId,
      type: event.type,
      payload: event.payload,
      threadRef: this.threadRef(session.threadId),
      turnRef: turnId === null ? null : { threadId: session.threadId, turnId },
      ts: Date.now(),
      dedupeKey: `claude:${this.instanceId}:${String(this.ordinal)}`,
      sessionHint: session.sessionId,
    });
  }

  private sdk(): Promise<ClaudeSdk> {
    if (this.options.sdk !== undefined) return Promise.resolve(this.options.sdk);
    // 用到时才加载 SDK（1 MB 多），不拖慢本机服务启动。
    this.sdkPromise ??= import("@anthropic-ai/claude-agent-sdk").then((module) => ({
      query: (params) => module.query(params),
      sessionExists: async (sessionId, cwd) => (await module.getSessionInfo(sessionId, { dir: cwd })) !== undefined,
      sessionInfo: (sessionId, cwd) => module.getSessionInfo(sessionId, { dir: cwd }),
      resolveSettings: (options) => module.resolveSettings(options),
    }));
    return this.sdkPromise;
  }

  /**
   * 跟随默认（不传 model）时 Claude Code 实际会用的模型：按它自己的先后，设置里 env 的 ANTHROPIC_MODEL、启动环境的
   * ANTHROPIC_MODEL、设置里的 `model`（终端里 /model 写的就是它）。只看用户级与管理级设置（项目级的因工作目录而异，
   * 开工后以 Claude 报的实际模型为准）。没设（用账号推荐的默认）或读不到为 null。
   */
  async defaultModel(): Promise<string | null> {
    try {
      const sdk = await this.sdk();
      const settings = sdk.resolveSettings === undefined ? null : (await sdk.resolveSettings({ settingSources: ["user"] })).effective;
      const value = settings?.env?.["ANTHROPIC_MODEL"] || this.options.env()["ANTHROPIC_MODEL"] || settings?.model;
      return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
    } catch (error) {
      this.log({ event: "claude.default_model_failed", message: messageOf(error) });
      return null;
    }
  }

  /** Claude Code 的更新渠道（它设置里的 autoUpdatesChannel）：stable 或 latest；读不到按 latest（查最新版本用，ADR-0035）。 */
  async updateChannel(): Promise<"latest" | "stable"> {
    try {
      const sdk = await this.sdk();
      const settings = sdk.resolveSettings === undefined ? null : (await sdk.resolveSettings({ settingSources: ["user"] })).effective;
      return settings?.autoUpdatesChannel === "stable" ? "stable" : "latest";
    } catch {
      return "latest";
    }
  }

  /**
   * 升级后主动问可用模型（需求「Agent 版本检查与一键升级」R12），问两轮：Claude Code 启动时先按本地缓存的模型目录回答，
   * 新目录在后台下载，同一个进程里再问也不变；只问一轮拿到的是升级前的旧列表。所以第一轮问完留 settleMs 让目录下载好，
   * 第二轮另起一个进程拿新的。每轮拿到的都经 onSupportedModels 写进模型缓存；一轮都没拿到返回 false。
   */
  async probeModels(options: { timeoutMs?: number; settleMs?: number } = {}): Promise<boolean> {
    const { timeoutMs = 30_000, settleMs = 4_000 } = options;
    let reported = false;
    for (const [index, holdMs] of [settleMs, 0].entries()) {
      try {
        const outcome = await this.probeModelsOnce(timeoutMs, holdMs);
        if (outcome === "unavailable") return reported;
        if (outcome === "reported") reported = true;
        else this.log({ event: "claude.probe_models_failed", round: index + 1, message: `timed out after ${String(timeoutMs)}ms` });
      } catch (error) {
        this.log({ event: "claude.probe_models_failed", round: index + 1, message: messageOf(error) });
      }
    }
    return reported;
  }

  /**
   * 问一轮：起一次查询但不发消息（不花额度），persistSession: false 不留会话记录，不读用户与项目设置（不触发它们的 hooks），
   * 不挂 MCP；拿到 supportedModels 后再留 holdMs 才关掉。接入方式同真会话（SuDuo 保管的 Key 走 flag 层设置文件）。
   */
  private async probeModelsOnce(timeoutMs: number, holdMs: number): Promise<"reported" | "timeout" | "unavailable"> {
    const executable = this.options.resolveExecutable();
    const listener = this.options.onSupportedModels;
    if (executable === null || listener === undefined) return "unavailable";
    const sdk = await this.sdk();
    const launch = this.options.launch?.(true, undefined) ?? null;
    // 不读用户设置（免得触发它的 hooks），但它 env 里配的中转地址、令牌要带上，否则问到的是另一种接入下的模型。
    const userEnv = await (sdk.resolveSettings?.({ settingSources: ["user"] }) ?? Promise.resolve(null))
      .then((settings) => settings?.effective.env ?? {})
      .catch(() => ({}));
    const query = sdk.query({
      prompt: new InputQueue(),
      options: {
        cwd: tmpdir(),
        pathToClaudeCodeExecutable: executable,
        env: withLoopbackNoProxy({ ...userEnv, ...this.options.env(), CLAUDE_AGENT_SDK_CLIENT_APP: "suduo" }),
        persistSession: false,
        settingSources: [],
        strictMcpConfig: true,
        mcpServers: {},
        ...(launch === null ? {} : { settings: launch.settingsPath }),
      },
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      if (typeof query.supportedModels !== "function") return "unavailable";
      const models = await Promise.race([
        query.supportedModels(),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), timeoutMs);
          timer.unref?.();
        }),
      ]);
      if (!Array.isArray(models)) return "timeout";
      listener(models);
      if (holdMs > 0) await new Promise((resolve) => setTimeout(resolve, holdMs));
      return "reported";
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      query.close();
    }
  }

  private log(line: Record<string, unknown>): void {
    this.options.log?.(line);
  }
}

/** 审批卡的内容：沿用 Codex 审批的 request 字段（现有审批坞照常显示），另给中立字段。 */
export function describePermission(
  toolName: string,
  input: Record<string, unknown>,
  context: { cwd: string; toolUseId: string; title?: string; blockedPath?: string; decisionReason?: string },
): { kind: "command" | "file-change" | "other"; subject: "command" | "file" | "permission" | "tool"; request: JsonValue; display: JsonValue } {
  const reason = context.title ?? context.decisionReason;
  const withReason = <T extends Record<string, JsonValue>>(value: T): T => (reason === undefined ? value : { ...value, reason });
  if (toolName === "Bash") {
    // 命令要写到某个路径时 Claude 会带 blockedPath：仍按命令卡显示，路径放进显示内容。
    const command = typeof input["command"] === "string" ? input["command"] : "";
    const description = typeof input["description"] === "string" ? input["description"] : reason;
    const paths = context.blockedPath === undefined ? {} : { paths: [context.blockedPath] };
    return {
      kind: "command",
      subject: "command",
      request: { command, cwd: context.cwd, ...(description === undefined ? {} : { reason: description }) },
      display: { command, cwd: context.cwd, ...paths, ...(description === undefined ? {} : { reason: description }) },
    };
  }
  // 自动档的沙箱里，命令要联网（ADR-0031）：沙箱按地址来问，不是按命令。界面按 toolName 认出它、用自己的语言写标题。
  // 认不出地址时不走这里（退回通用的确认卡），免得弹一张没有地址的联网确认。
  const host = toolName === "SandboxNetworkAccess" && typeof input["host"] === "string" ? input["host"].trim() : "";
  if (host !== "") {
    const address = typeof input["port"] === "number" ? `${host}:${String(input["port"])}` : host;
    return { kind: "other", subject: "permission", request: { toolName, host, command: address }, display: { toolName, command: address } };
  }
  if (context.blockedPath !== undefined && !FILE_TOOLS.has(toolName)) {
    return {
      kind: "other",
      subject: "permission",
      request: withReason({ toolName, path: context.blockedPath }),
      display: withReason({ toolName, paths: [context.blockedPath] }),
    };
  }
  if (FILE_TOOLS.has(toolName)) {
    const filePath = typeof input["file_path"] === "string" ? input["file_path"] : typeof input["notebook_path"] === "string" ? input["notebook_path"] : "";
    return {
      kind: "file-change",
      subject: "file",
      // itemId：审批坞从同一步的改动卡里取文件与增删行数。
      request: withReason({ itemId: context.toolUseId, path: filePath }),
      display: withReason({ paths: [filePath] }),
    };
  }
  const summary = toolSummary(toolName, input);
  return {
    kind: "other",
    subject: "tool",
    request: withReason({ command: summary, toolName }),
    display: withReason({ toolName, command: summary }),
  };
}

const FILE_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

/**
 * 认出 SuDuo 工具服务的工具（C1-2）：权限回调带的 MCP 服务名是 suduo（老 CLI 不带这个字段时看工具名前缀）；
 * 返回 SuDuo 工具服务里的名字（不带前缀），不是返回 null。
 */
export function suDuoMcpToolName(toolName: string, mcpServer: { name: string; source: string } | undefined): string | null {
  const prefix = "mcp__" + SUDUO_MCP_SERVER_NAME + "__";
  if (!toolName.startsWith(prefix)) return null;
  if (mcpServer !== undefined && mcpServer.name !== SUDUO_MCP_SERVER_NAME) return null;
  const name = toolName.slice(prefix.length);
  return name === "" ? null : name;
}

/** SuDuo 的推理强度 → Claude 的（low / medium / high / xhigh / max）；跟随默认为 null。 */
export function claudeEffort(effort: string | null | undefined): "low" | "medium" | "high" | "xhigh" | "max" | null {
  switch (effort) {
    case "none":
    case "minimal":
    case "low":
      return "low";
    case "medium":
    case "high":
    case "xhigh":
    case "max":
      return effort;
    case "ultra":
      return "max";
    default:
      return null;
  }
}

/**
 * 「本会话同意」能带回给 Claude 的建议：只要规则与目录，改记到 session。不收切换模式的建议
 * （收了会话会悄悄进 acceptEdits，SuDuo 这边还显示「询问」）。
 */
export function sessionRules(suggestions: readonly PermissionUpdate[]): PermissionUpdate[] {
  return suggestions
    .filter((suggestion) => suggestion.type === "addRules" || suggestion.type === "addDirectories")
    .map((suggestion) => ({ ...suggestion, destination: "session" }));
}

function toolSummary(toolName: string, input: Record<string, unknown>): string {
  if (toolName.startsWith("mcp__")) {
    const [, server = "", ...rest] = toolName.split("__");
    return `${server} · ${rest.join("__")}`;
  }
  const detail = ["url", "query", "file_path", "path", "pattern"].map((key) => input[key]).find((value): value is string => typeof value === "string");
  return detail === undefined ? toolName : `${toolName} ${detail}`;
}

/** SuDuo 的输入 → Claude 的消息内容块。 */
async function contentBlocks(inputs: readonly RuntimeInput[]): Promise<Exclude<SDKUserMessage["message"]["content"], string>> {
  const blocks: Exclude<SDKUserMessage["message"]["content"], string> = [];
  for (const input of inputs) {
    switch (input.type) {
      case "text":
        blocks.push({ type: "text", text: input.text });
        break;
      case "local-image": {
        const data = await readFile(input.path);
        blocks.push({ type: "image", source: { type: "base64", media_type: imageMediaType(input.path), data: data.toString("base64") } });
        break;
      }
      case "local-file": {
        const normalizedMime = input.mediaType.split(";")[0]?.trim().toLowerCase() ?? "";
        if (normalizedMime === "application/pdf" && input.size > 0 && input.size <= MAX_CLAUDE_INLINE_PDF_BYTES) {
          const data = await readFile(input.path);
          blocks.push({
            type: "document",
            source: { type: "base64", media_type: "application/pdf", data: data.toString("base64") },
            title: input.fileName,
          });
          blocks.push({ type: "text", text: formatAttachedPathHint(input) });
        } else {
          const inlineText = tryReadInlineUtf8(input);
          blocks.push({
            type: "text",
            text: inlineText !== null ? formatAttachedTextBlock(input, inlineText) : formatAttachedPathHint(input),
          });
        }
        break;
      }
      case "image-url": {
        const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,(.*)$/s.exec(input.url);
        blocks.push(
          match
            ? { type: "image", source: { type: "base64", media_type: match[1] as ImageMediaType, data: match[2]! } }
            : { type: "image", source: { type: "url", url: input.url } },
        );
        break;
      }
      case "skill":
        // Codex 的技能：告诉 Claude 去读那份说明照做（Claude 自己的技能由它自己发现）。
        blocks.push({ type: "text", text: `Use the "${input.name}" skill: read ${input.path} and follow it.` });
        break;
    }
  }
  return blocks;
}

type ImageMediaType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

function imageMediaType(file: string): ImageMediaType {
  switch (path.extname(file).toLowerCase()) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    default:
      return "image/png";
  }
}

function turnIdOf(payload: JsonValue): string | null {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  if (typeof payload["turnId"] === "string") return payload["turnId"];
  const turn = payload["turn"];
  if (turn !== null && typeof turn === "object" && !Array.isArray(turn) && typeof turn["id"] === "string") return turn["id"];
  return null;
}

/** 目录的原路径与真实路径（数据目录经过软链时两种写法都要拒；目录还不在时只有原路径）。 */
function pathForms(dirs: readonly string[]): string[] {
  return [
    ...new Set(
      dirs.flatMap((dir) => {
        try {
          return [dir, realpathSync(dir)];
        } catch {
          return [dir];
        }
      }),
    ),
  ];
}

/** 启用的 Skill 集合（查询要不要因为集合变了重启）。 */
function skillSetFingerprint(skills: RuntimeSkillMount | null): string {
  const enabled = skills?.enabled ?? [];
  return enabled.length === 0 ? "" : JSON.stringify(enabled.map((skill) => [skill.id, skill.name, skill.dir]).sort());
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 推给长寿命查询的用户消息队列（SDK 的流式输入）。 */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private readonly pending: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private ended = false;

  push(message: SDKUserMessage): void {
    this.pending.push(message);
    this.wake?.();
  }

  end(): void {
    this.ended = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    while (!this.ended) {
      const next = this.pending.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
      this.wake = null;
    }
  }
}

/**
 * Claude 起好的名字：SDK 的 customTitle（人在 Claude 里改的名，否则 Claude 自己起的 ai-title）。不看 summary——
 * 没起名时它退回最后一条消息（lastPrompt），会把原话误当成名字（独立复核 M1，已在 SDK 0.3.293 里核实）。
 */
export function claudeSessionTitle(info: ClaudeSessionTitleInfo | undefined): string | null {
  const custom = info?.customTitle?.trim() ?? "";
  return custom === "" ? null : custom;
}

/** 等 ms 毫秒；被取消时返回 false。 */
function pause(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
  if (signal?.aborted === true) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve(true);
    }, ms);
    const stop = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/** Claude 在帧上带回的「这是在回哪条消息」（我们发消息时带的 uuid，即回合 ID）；老版本不带。 */
function replyStamps(message: unknown): string[] {
  if (message === null || typeof message !== "object") return [];
  const m = message as Record<string, unknown>;
  if (m["parent_tool_use_id"] !== undefined && m["parent_tool_use_id"] !== null) return [];
  if (Array.isArray(m["user_message_uuids"])) return m["user_message_uuids"].filter((id): id is string => typeof id === "string");
  return typeof m["user_message_uuid"] === "string" ? [m["user_message_uuid"]] : [];
}

function originKind(message: unknown): string | undefined {
  const origin = message !== null && typeof message === "object" ? (message as Record<string, unknown>)["origin"] : undefined;
  const kind = origin !== null && typeof origin === "object" ? (origin as Record<string, unknown>)["kind"] : undefined;
  return typeof kind === "string" ? kind : undefined;
}

/**
 * 这个 result 是不是在回 turnId 那条消息：带了回的是哪条就按它；没带时看来源，Claude 自己发起的（后台任务的通知等）不是；
 * 都没有（老版本 CLI）按是——和以前一样。2026-10-23 实测：续接时 Claude 先为被杀掉的后台任务补报一个空 result（origin
 * task-notification，不带 uuid），之前被当成刚发的消息的回合收口，真正的回复成了没有回合的条目。
 */
function answersTurn(message: unknown, mine: (id: string) => boolean): boolean {
  const stamps = replyStamps(message);
  if (stamps.length > 0) return stamps.some(mine);
  const kind = originKind(message);
  return kind === undefined || kind === "human";
}

/** system/init 报的能力（Claude 让调用方按能力名判断，而不是比版本号）：整份替换。 */
function noteCapabilities(capabilities: Set<string>, message: unknown): void {
  if (message === null || typeof message !== "object") return;
  const m = message as Record<string, unknown>;
  if (m["type"] !== "system" || m["subtype"] !== "init" || !Array.isArray(m["capabilities"])) return;
  capabilities.clear();
  for (const name of m["capabilities"]) if (typeof name === "string") capabilities.add(name);
}

/** SDK 的 session_state_changed running：Claude 开始了一段工作（我们发的消息，或它自己接着做）。 */
function isSessionRunning(message: unknown): boolean {
  if (message === null || typeof message !== "object") return false;
  const m = message as Record<string, unknown>;
  return m["type"] === "system" && m["subtype"] === "session_state_changed" && m["state"] === "running";
}

/** SDK 的 session_state_changed idle：Claude 这一段（含后台 Agent 跑完后的接续）真的结束了。 */
function isSessionIdle(message: unknown): boolean {
  if (message === null || typeof message !== "object") return false;
  const m = message as Record<string, unknown>;
  return m["type"] === "system" && m["subtype"] === "session_state_changed" && m["state"] === "idle";
}

/** 主线程上的消息（不是子 Agent 的帧）。 */
function isMainThread(message: unknown): boolean {
  if (message === null || typeof message !== "object") return false;
  const parent = (message as Record<string, unknown>)["parent_tool_use_id"];
  return parent === undefined || parent === null;
}

/**
 * 这条消息是不是 Claude 开始干活（主线程上模型开始回话，或开始压缩上下文）：没有回合在跑时收到它，说明 Claude 自己接着做了。
 * 其余系统消息（初始化、后台任务的增减、状态）、子 Agent 的帧不算。
 */
function startsAgentWork(message: unknown): boolean {
  if (message === null || typeof message !== "object") return false;
  const m = message as Record<string, unknown>;
  if (m["parent_tool_use_id"] !== undefined && m["parent_tool_use_id"] !== null) return false;
  // 以模型开始回话为准（2026-10-23 实测：自己接着干的那段先 session_state running、init，再 message_start）；
  // 压缩上下文也是真在干活（长会话里可能先压缩几十秒）。只有状态变化、没真正调模型的（如续接时补报已结束任务的空 result）不补回合。
  if (m["type"] === "assistant") return true;
  if (m["type"] === "stream_event") return (m["event"] as Record<string, unknown> | undefined)?.["type"] === "message_start";
  if (m["type"] === "system") return m["subtype"] === "compact_boundary" || (m["subtype"] === "status" && m["status"] === "compacting");
  return false;
}

function describeClaudeTask(
  id: string,
  raw: Record<string, unknown>,
  prev: BackgroundTaskItem | undefined,
): BackgroundTaskItem {
  const rawType = typeof raw["task_type"] === "string" ? raw["task_type"].toLowerCase() : "";
  const kind: BackgroundTaskItem["kind"] =
    rawType.includes("agent") || typeof raw["subagent_type"] === "string"
      ? "agent"
      : rawType.includes("bash") || rawType.includes("command") || typeof raw["command"] === "string"
        ? "command"
        : (prev?.kind ?? "other");
  const description = typeof raw["description"] === "string" && raw["description"].trim() !== "" ? raw["description"].trim() : null;
  const command = typeof raw["command"] === "string" && raw["command"].trim() !== "" ? raw["command"].trim() : null;
  const summary = typeof raw["summary"] === "string" && raw["summary"].trim() !== "" ? raw["summary"].trim() : null;
  const title = description ?? command ?? prev?.title ?? id;
  const detail = summary ?? prev?.detail;
  return {
    taskId: id,
    kind,
    title,
    ...(detail === undefined ? {} : { detail }),
    startedAt: prev?.startedAt ?? Date.now(),
  };
}
