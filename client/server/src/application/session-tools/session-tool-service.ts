import type { HandoffTools } from "../collab/handoff-tools.js";
import { randomUUID } from "node:crypto";
import {
  SUDUO_MCP_CONNECTION_ID,
  SUDUO_MCP_TOOL_TIMEOUT_SEC,
  SUDUO_TOOL_CONFIRM_CONNECTION_ID,
  SUDUO_TOOL_CONFIRM_METHOD,
  SUDUO_TOOL_NATIVE_METHOD,
  TOOL_CALL_CONFIRM_OPTIONS,
  currentSuDuoToolName,
  isAlwaysAskToolName,
  isSuDuoOpsExecToolName,
  isSuDuoOpsWriteToolName,
  toolCallConfirmOptions,
  isRetiredSuDuoToolName,
  toolCallArguments,
  toolCallConfirmationOf,
  type ApprovalDecision,
  type JsonValue,
  type RuntimeApprovalMode,
  type Locale,
  type RuntimeEventDraft,
  type RuntimeRegistry,
  type RuntimeToolCallRequest,
  type SuDuoToolConfirmationDto,
  type SuDuoToolItemExtras,
  type OpsToolCallPreviewDto,
  type ToolCallConfirmationDto,
} from "@suduo/client-contracts";
import { AGENT_CATALOG } from "../agents/catalog.js";
import { sessionRuntimeApprovalMode } from "../approval-mode-cap.js";
import type { CapabilityToolEntry, CapabilityToolRegistry } from "../capabilities/capability-tools.js";
import type { ToolConsentService } from "./tool-consent.js";
import { OPS_RESULT_TEXT_LIMIT, type OpsTools } from "../ops/ops-tools.js";
import type { SessionReaderService } from "../context/session-reader.js";
import type { DelegationTools } from "../collab/delegation-tools.js";
import type { ReviewTools } from "../collab/review-tools.js";
import type { ApprovalRecord, ApprovalRepository } from "../../infrastructure/db/repositories/approval-repository.js";
import type { SessionRepository } from "../../infrastructure/db/repositories/session-repository.js";
import type { SessionThreadRecord, SessionThreadRepository } from "../../infrastructure/db/repositories/session-thread-repository.js";
import type { ToolConfirmationHandler } from "../approval-service.js";
import type { EventLedger } from "../event-ledger.js";
import type { McpForwardedResult, McpToolCallResult, McpToolContent, McpToolDefinition, McpToolHost } from "../../infrastructure/mcp/mcp-endpoint.js";
import { toolGateLabel, type ToolCardExtras } from "../../infrastructure/mcp/tool-gate.js";
import type { ToolGrant } from "../../infrastructure/mcp/tool-tokens.js";
import {
  internalToolName,
  DELEGATE_SUBMIT_TOOL_NAME,
  isDelegationToolName,
  isHandoffToolName,
  isChangeProposeToolName,
  isLarkToolName,
  isDocsToolName,
  docsScope,
  DOCS_TOOL_NAMES,
  isMemoryToolName,
  isMemoryWriteTool,
  isOpsToolName,
  memoryScope,
  MEMORY_READ_TOOL_NAMES,
  MEMORY_TOOL_NAMES,
  opsScope,
  OPS_TOOL_NAMES,
  roomScope,
  isLarkCommentCreateTool,
  isLarkWriteTool,
  isRequirementCreateTool,
  isReviewToolName,
  isWriteTool,
  LARK_TOOL_NAMES,
  ROOM_READ_TOOL_NAME,
  mcpToolName,
  mcpToolSpecsFor,
  mcpToolText,
  sessionToolNames,
  suDuoToolRisk,
  type SessionToolScope,
} from "./catalog.js";
import { failure, limitToolResult, textResult, toolFormat, type ToolResult } from "./format.js";
import type { RequirementBoardTools } from "./requirement-board-tools.js";
import type { RequirementTools, ToolSessionContext } from "./requirement-tools.js";
import type { ChangeProposalTools } from "./change-proposal-tools.js";
import type { LarkTools } from "./lark-tools.js";
import type { MemoryTools } from "./memory-tools.js";
import type { DocsTools } from "./docs-tools.js";
import type { RoomTools } from "./room-tools.js";
import type { RoomReadTools } from "./room-read-tools.js";
import type { SessionContextService } from "./session-context.js";

/**
 * 查不到会话记录时回给 Codex 的文字用的语言：与迁移 017 给存量会话记的语言一致。
 * 只有调用来自 SuDuo 不认识的线程时才会用到。
 */
const FALLBACK_LOCALE: Locale = "zh-CN";

/** 经 MCP 的写工具在 Agent 工具超时前多少秒转草稿（S0：Codex 超时既不断开也不取消，只能自己计时）。 */
const MCP_DRAFT_MARGIN_SEC = 30;

/**
 * 运维工具的结果要在 Agent 的工具超时之前多少毫秒交回（执行时限 = min(工具自己的时限, 剩下的预算)，团队运维账号复核）：
 * 留给取凭据、补记结果与回包。
 */
const OPS_RESULT_MARGIN_MS = 15_000;

/** 旧的 dynamicTools 通道里 Lark 写工具挂起等确认的时限（同 MCP 通道：工具超时减余量）。 */
const DYNAMIC_CONFIRM_MS = (SUDUO_MCP_TOOL_TIMEOUT_SEC - MCP_DRAFT_MARGIN_SEC) * 1000;


/** 只进日志的报错说明：开发者看的，固定英文。 */
function logReason(error: unknown): string {
  return toolFormat("en").reasonOf(error);
}

/**
 * 会话工具的调度（ADR-0008）：Codex 发来的 `item/tool/call` 经 runtime 变成
 * `tool.call-requested` 事件，这里异步执行并回包。只读工具直接执行；对外写工具
 * 生成确认卡（复用审批表），等用户在审批坞决定后由 `confirm` 执行并回包。
 */
export class SessionToolService implements ToolConfirmationHandler, McpToolHost {
  /** 模型上次读到的笔记哈希（会话 + 需求），用于「读后被改过」的告知。只在内存里。 */
  private readonly notesReads = new Map<string, string | null>();
  /** 准备阶段就被 Codex 撤回的调用：准备完成后不再建确认卡（否则会留下点了也回不到模型的孤儿卡）。 */
  private readonly cancelledCalls = new Set<string>();
  /**
   * 只动本机数据的工具（项目记忆、知识库）的结果：失败的原因在本机（找不到这一节、字段不对），
   * 不用去云端确认成员身份（`explainMembership`）——那一问离线时要白等几秒。
   */
  private readonly localResults = new WeakSet<ToolResult>();
  /**
   * 经 MCP 发起、正挂起等用户确认的写工具调用（ADR-0015）：callRef → 回包。用户的决定开始执行后
   * 记 executing：之后到点或 Agent 断开都不再回「已存为草稿」，等执行结果（免得告诉 Agent 没发、其实发了）。
   */
  private readonly mcpPending = new Map<string, { settle: (result: ToolResult) => void; executing: boolean; signal: AbortSignal }>();
  /**
   * 兜底挂起、等用户在确认卡上决定的「我的 MCP」写调用（C1-2，R10）：callRef → 会话与回调。超时、回合中断、Agent 断开
   * 都按「未同意」返回（不转草稿）。
   */
  private readonly confirmPending = new Map<string, { sessionId: string; settle: (outcome: ConfirmOutcome) => void }>();
  /** 调用前确认后直接发出的评论（重复提示用；只在内存里，原来的发评论卡的结果在审批表里）。 */
  private readonly sentComments = new Map<string, Array<{ fingerprint: string; at: number }>>();
  /** 旧 dynamicTools 通道里挂起等确认的 Lark 写调用：Codex 撤回时中止。 */
  private readonly dynamicCalls = new Map<string, AbortController>();

  constructor(
    private readonly deps: {
      runtimes: RuntimeRegistry;
      threads: SessionThreadRepository;
      approvals: ApprovalRepository;
      ledger: EventLedger;
      context: SessionContextService;
      tools: RequirementTools;
      /** 查需求与建需求（「会话里查需求与建需求」）；不传时这两个工具回「不可用」。 */
      boardTools?: Pick<RequirementBoardTools, "list" | "prepareCreate" | "preview" | "cardPreview" | "executeCreate">;
      /** 房间工具（房间任务会话用）；不传时房间工具一律回「不可用」。 */
      roomTools?: RoomTools;
      /** 跨会话读讨论工具（讨论与会话互通 S2）；不传时 suduo_room_read 回「不可用」。 */
      roomReadTools?: Pick<RoomReadTools, "read">;
      /** 跨会话读取（多 Agent 协作 S7）；不传时会话工具一律回「不可用」。 */
      sessionReader?: Pick<SessionReaderService, "list" | "read">;
      /** 委派（多 Agent 协作 S8）；不传时委派工具一律回「不可用」。 */
      delegationTools?: DelegationTools;
      /** 交叉评审（多 Agent 协作 S9）；不传时评审工具一律回「不可用」。 */
      reviewTools?: ReviewTools;
      /** 交接包（多 Agent 协作 S11）；不传时交接包工具一律回「不可用」。 */
      handoffTools?: HandoffTools;
      /** 会话里的 Lark 工具（需求看板接入 Lark X4）；不传时 Lark 工具一律回「不可用」。 */
      larkTools?: LarkTools;
      /** 讨论里的改动提案（需求看板接入 Lark X6）；不传时 suduo_change_propose 回「不可用」。 */
      proposalTools?: Pick<ChangeProposalTools, "propose">;
      /** 知识库工具（K2-2）；不传时知识库工具一律回「不可用」。 */
      docsTools?: Pick<DocsTools, "search" | "outline" | "read" | "check">;
      /** 项目记忆工具（ADR-0028）；不传时记忆工具一律回「不可用」。 */
      memoryTools?: Pick<MemoryTools, "list" | "read" | "save" | "remove">;
      /** 运维工具（团队运维账号 O2）；不传时运维工具一律回「不可用」。 */
      opsTools?: Pick<OpsTools, "listAccounts" | "cardExtras" | "call" | "approved" | "recordDeclined">;
      /**
       * 会话记录：会话没关联 SuDuo 项目（取不到工具上下文）时，按它记下的语言回包；
       * 会话记录也查不到时用 `FALLBACK_LOCALE`。必填，免得漏接时英文会话悄悄收到中文。
       */
      sessions: Pick<SessionRepository, "getById">;
      log?: (line: Record<string, unknown>) => void;
      /** 测试用：经 MCP 等确认等多久转草稿；默认比给 Agent 配的工具超时早 30 秒。 */
      mcpDraftAfterMs?: number;
      /** 「我的 MCP」的工具表与转发（能力层一期 C1-2）；不传时令牌里的能力一概不提供。 */
      capabilityTools?: Pick<CapabilityToolRegistry, "list" | "resolve" | "call">;
      /** 调用前确认的会话状态（通行票、完全同意、标注；C1-2）；不传时写工具一律兜底挂起来问。 */
      consent?: ToolConsentService;
      /** 会话这一回合的审批档（只读档里的写调用一律不执行，复核中 1）；不传时按会话记录推算。 */
      approvalMode?: (sessionId: string) => RuntimeApprovalMode | null;
      /**
       * 我还在不在会话所属的项目里（项目成员与角色 4.6）：工具失败时问一次，已不在（云端说项目不存在）就改回
       * 「你已不在这个项目里」，不说成「找不到」。不传时不改写。
       */
      membership?: {
        hasLeft(remoteProjectId: string): Promise<boolean>;
        /** 最近从云端读到的项目名（「你已不在项目 X 里」优先用它，取不到再用本机记的名字）。 */
        projectName?(remoteProjectId: string): string | null;
      };
    },
  ) {}

  /** 委派工具在本机服务组装的后段才建好（依赖发消息、调度）：建好后接上。 */
  setDelegationTools(tools: DelegationTools): void {
    this.deps.delegationTools = tools;
  }

  /** 评审工具同理（依赖发消息、调度）。 */
  setReviewTools(tools: ReviewTools): void {
    this.deps.reviewTools = tools;
  }

  /** 交接包工具同理（依赖草稿服务）。 */
  setHandoffTools(tools: HandoffTools): void {
    this.deps.handoffTools = tools;
  }

  /** Lark 工具同理（依赖 Lark 账号与看板）。 */
  setLarkTools(tools: LarkTools): void {
    this.deps.larkTools = tools;
  }

  /** 改动提案工具同理（依赖 Lark 工具与执行器，X6）。 */
  setProposalTools(tools: Pick<ChangeProposalTools, "propose">): void {
    this.deps.proposalTools = tools;
  }

  /** 知识库工具（知识库服务建好后接上）。 */
  setDocsTools(tools: NonNullable<SessionToolService["deps"]["docsTools"]>): void {
    this.deps.docsTools = tools;
  }

  /** 项目记忆工具（本机库建好后接上）。 */
  setMemoryTools(tools: NonNullable<SessionToolService["deps"]["memoryTools"]>): void {
    this.deps.memoryTools = tools;
  }

  /** 运维工具同理（依赖远程与确认状态）。 */
  setOpsTools(tools: NonNullable<SessionToolService["deps"]["opsTools"]>): void {
    this.deps.opsTools = tools;
  }

  /**
   * Agent 来问时（Codex 征求同意、Claude 权限回调、ACP 权限请求）运行时在出卡前取的补充（技术设计 K10）：
   * 卡上的选项（删除没有「完全同意」，K11）；Lark 写工具另带「字段 / 当前 / 写入后」的预览（5 秒为限）。
   * Lark 不能用或输入不对时不出卡（K22）：运行时放行这一次调用（不发通行票），工具调用本身回说明；万一那时已能用、输入也对，
   * 工具服务没有通行票，照样兜底挂起来问。出错时只给选项。
   */
  async cardExtras(sessionId: string, mcpName: string, args: unknown): Promise<ToolCardExtras> {
    const options = toolCallConfirmOptions(mcpName);
    const internal = internalToolName(mcpName);
    if (isSuDuoOpsExecToolName(internal)) return this.opsCardExtras(sessionId, internal, args, options);
    if (isRequirementCreateTool(internal)) return this.requirementCardExtras(sessionId, args, options);
    if (isLarkCommentCreateTool(internal)) return this.larkCommentCardExtras(sessionId, args, options);
    if (!isLarkWriteTool(internal)) return { options };
    try {
      const context = this.deps.context.toolContext(sessionId);
      const lark = this.deps.larkTools;
      if (context === null || lark === undefined) return { options };
      const preview = await lark.cardPreview(context, internal, isRecord(args) ? args : {});
      return preview.skip ? { skip: true } : { options, larkChange: preview.larkChange };
    } catch (error) {
      this.log({ event: "suduo.tool.card_extras_failed", sessionId, message: logReason(error) });
      return { options };
    }
  }

  /**
   * 运维工具的卡（团队运维账号 K17）：按 OpsConsentPolicy——放行、拒绝都不出卡（工具调用到工具服务时再判一次，执行或回原因），
   * 要问就带账号与语句的预览和对应的选项。出错时不出卡（工具服务照样会再判，要问就兜底挂起来问）。
   */
  private async opsCardExtras(sessionId: string, internal: Parameters<OpsTools["cardExtras"]>[1], args: unknown, options: ReadonlyArray<{ id: string; decision: string }>): Promise<ToolCardExtras> {
    try {
      const context = this.deps.context.toolContext(sessionId);
      const ops = this.deps.opsTools;
      if (context === null || ops === undefined) return { options };
      return await ops.cardExtras(context, internal, args, this.readonlySession(sessionId));
    } catch (error) {
      this.log({ event: "suduo.tool.card_extras_failed", sessionId, message: logReason(error) });
      return { skip: true };
    }
  }

  /** Lark 发评论的卡（Lark 行评论需求 4.2）：Lark 用不了、参数不对不出卡（同 K22），对就带哪一行、回复哪条、正文。出错时只给选项。 */
  private async larkCommentCardExtras(sessionId: string, args: unknown, options: ReadonlyArray<{ id: string; decision: string }>): Promise<ToolCardExtras> {
    try {
      const context = this.deps.context.toolContext(sessionId);
      const lark = this.deps.larkTools;
      if (context === null || lark === undefined) return { options };
      const preview = await lark.commentCardPreview(context, isRecord(args) ? args : {});
      return preview.skip ? { skip: true } : { options, larkComment: preview.larkComment };
    } catch (error) {
      this.log({ event: "suduo.tool.card_extras_failed", sessionId, message: logReason(error) });
      return { options };
    }
  }

  /** 建需求的卡（「会话里查需求与建需求」4.3）：参数不对不出卡（同 K22），对就带「要建的需求」与同名提示。出错时只给选项。 */
  private async requirementCardExtras(sessionId: string, args: unknown, options: ReadonlyArray<{ id: string; decision: string }>): Promise<ToolCardExtras> {
    try {
      const context = this.deps.context.toolContext(sessionId);
      const board = this.deps.boardTools;
      if (context === null || board === undefined) return { options };
      const preview = await board.cardPreview(context, isRecord(args) ? args : {});
      return preview.skip ? { skip: true } : { options, requirementCreate: preview.preview };
    } catch (error) {
      this.log({ event: "suduo.tool.card_extras_failed", sessionId, message: logReason(error) });
      return { options };
    }
  }

  /**
   * MCP tools/list（ADR-0015）：给令牌授予的工具（建线程时定下），说明不用代码模式的写法；再加上令牌里挂的「我的 MCP」
   * 的工具（C1-2，去上游列）。只读 / 写由 SuDuo 判定并重写 `readOnlyHint`（ADR-0020 第 2 条）：只读的一律标 true。
   */
  async listTools(grant: ToolGrant): Promise<McpToolDefinition[]> {
    // 只读档的会话（评审会话）里 MySQL 查询标只读：Agent 在只读档不会来问写工具（Codex 直接拒），标只读让它照常调用，
    // 由工具服务按参数决定（生产首次使用照样兜底出卡，团队运维账号 K17）。
    const readonlySession = this.readonlySession(grant.sessionId);
    const own: McpToolDefinition[] = mcpToolSpecsFor(grant.toolNames, this.localeOf(grant.sessionId)).map((spec) => {
      const internal = internalToolName(spec.name);
      const read = suDuoToolRisk(internal) === "read" || (readonlySession && isSuDuoOpsExecToolName(internal) && !isSuDuoOpsWriteToolName(internal));
      return { name: spec.name, description: spec.description, inputSchema: spec.inputSchema, annotations: read ? { readOnlyHint: true } : WRITE_ANNOTATIONS };
    });
    const capabilityIds = grant.capabilityIds ?? [];
    const registry = this.deps.capabilityTools;
    if (capabilityIds.length === 0 || registry === undefined) return own;
    const taken = new Set(own.map((tool) => tool.name));
    const entries = await registry.list(capabilityIds).catch((error: unknown) => {
      this.log({ event: "suduo.tool.capability_list_failed", sessionId: grant.sessionId, message: logReason(error) });
      return [] as CapabilityToolEntry[];
    });
    return [...own, ...entries.filter((entry) => !taken.has(entry.exposedName)).map(capabilityToolDefinition)];
  }

  /**
   * MCP tools/call（ADR-0015）：只读工具直接执行；写工具 Agent 调用前已经问过（有通行票）或本会话已完全同意的直接执行，
   * 否则兜底：发评论建确认卡、挂起等用户决定，等太久转草稿（ADR-0015 第 4 条）；「我的 MCP」的写调用挂起等确认，
   * 超时或回合中断按「未同意」返回（C1-2，R10）。「我的 MCP」的调用转发到上游，结果原样返回。
   */
  async callTool(
    grant: ToolGrant,
    name: string,
    args: Record<string, unknown>,
    call: { requestKey: string; signal: AbortSignal },
  ): Promise<McpToolCallResult | McpForwardedResult> {
    const startedAt = Date.now();
    const sessionId = grant.sessionId;
    const internal = internalToolName(name);
    // 通行票一进来就取（C1-2）：后面不论这次调用是否真的执行，Agent 问过的那一次都用掉了，不留给之后的调用。
    // 只有写调用才会有票（只读不问）。
    const ticket = this.deps.consent?.takeTicket(sessionId, name, args) === true;
    if (!grant.toolNames.includes(internal) && (grant.capabilityIds ?? []).length > 0 && this.deps.capabilityTools !== undefined) {
      return this.callCapabilityTool(grant, name, args, call, startedAt, ticket);
    }
    const context = this.deps.context.toolContext(sessionId);
    if (context === null) {
      return toMcpResult(failure(toolFormat(this.localeOf(sessionId)).t.toolReply.dispatch.noProject));
    }
    const f = toolFormat(context.locale);
    if (!grant.toolNames.includes(internal) || !scopeTools(context).includes(internal)) {
      // 范围外的调用（房间任务里调笔记 / 写工具等）：不执行（ADR-0009）。
      const reason = context.room !== undefined ? f.t.toolReply.dispatch.roomReadOnly(internal) : f.t.toolReply.dispatch.unknownTool(name);
      return toMcpResult(failure(reason));
    }
    if (isOpsToolName(internal)) {
      // 运维工具（团队运维账号 O2）：确认策略、只读档、取凭据与执行都在 OpsTools 里（K17）。
      const result = await this.runOpsTool(
        context,
        internal,
        args,
        call,
        startedAt + (this.deps.mcpDraftAfterMs ?? (grant.toolTimeoutSec - MCP_DRAFT_MARGIN_SEC) * 1000),
        ticket,
        // 结果最晚这时交回：Agent 给 SuDuo 工具配的超时减余量（等确认用掉的时间从执行时限里扣）。
        startedAt + grant.toolTimeoutSec * 1000 - OPS_RESULT_MARGIN_MS,
      ).catch(
        (error: unknown) => failure(f.t.toolReply.dispatch.runFailed(f.reasonOf(error))),
      );
      this.log({ event: "suduo.tool.mcp_call", sessionId, tool: internal, success: result.success, durationMs: Date.now() - startedAt });
      return toMcpResult(limitToolResult(await this.explainMembership(context, result), f, OPS_RESULT_TEXT_LIMIT));
    }
    if (isWriteTool(internal) && this.readonlySession(sessionId)) {
      // 只读档：用户选了只读，写调用一律不执行（不弹卡、不按完全同意放行；复核中 1，主线程定）。
      this.log({ event: "suduo.tool.readonly_denied", sessionId, tool: internal });
      return toMcpResult(failure(f.t.toolReply.capability.readonlySession));
    }
    const draftAt = startedAt + (this.deps.mcpDraftAfterMs ?? (grant.toolTimeoutSec - MCP_DRAFT_MARGIN_SEC) * 1000);
    const result = await (isLarkWriteTool(internal)
      ? this.larkWrite(context, internal, args, call, draftAt, ticket)
      : isRequirementCreateTool(internal)
        ? this.requirementCreateWrite(context, args, call, draftAt, ticket)
      : isWriteTool(internal)
        ? this.mcpWrite(context, internal, args, call, draftAt, ticket)
        : this.runReadTool(context, internal, args, { signal: call.signal, toolTimeoutSec: grant.toolTimeoutSec })
    ).catch((error: unknown) => failure(f.t.toolReply.dispatch.runFailed(f.reasonOf(error))));
    this.log({ event: "suduo.tool.mcp_call", sessionId, tool: internal, success: result.success, durationMs: Date.now() - startedAt });
    return toMcpResult(limitToolResult(await this.explainMembership(context, result), f));
  }

  /**
   * 工具失败时确认我还在不在会话所属的项目里（项目成员与角色 4.6、R1）：非成员访问项目里的任何东西云端都回「不存在」，
   * 工具会说成「找不到需求」等；这里问一次项目，云端说项目不存在（会话建时它在）= 已被移出或退出，改回「你已不在这个项目里」。
   * 问不到（离线、超时）就照原样回。只在失败时问，成功的调用不多一次请求。
   */
  private async explainMembership(context: ToolSessionContext | null, result: ToolResult): Promise<ToolResult> {
    const membership = this.deps.membership;
    if (result.success || context === null || membership === undefined || this.localResults.has(result)) return result;
    const left = await membership.hasLeft(context.remoteProjectId).catch(() => false);
    if (!left) return result;
    this.log({ event: "suduo.tool.not_in_project", sessionId: context.sessionId });
    const localName = context.projectName === undefined || context.projectName === "" ? null : context.projectName;
    const name = membership.projectName?.(context.remoteProjectId) ?? localName;
    return failure(toolFormat(context.locale).t.toolReply.dispatch.notInProject(name));
  }

  /**
   * 运维工具（团队运维账号 4.6）：列账号直接读；执行类按 OpsConsentPolicy 决定，要问时兜底挂起出卡（卡上带账号与语句），
   * 到期、回合中断按「未同意」（不转草稿，同能力层 R10）。
   */
  private runOpsTool(
    context: ToolSessionContext,
    tool: string,
    args: Record<string, unknown>,
    call: { requestKey: string; signal: AbortSignal },
    expiresAt: number,
    ticket: boolean,
    /** 结果最晚交回的时刻（执行时限从这里扣，见 OpsCallOptions.deadline）。 */
    deadline: number,
  ): Promise<ToolResult> {
    const ops = this.deps.opsTools;
    const text = toolFormat(context.locale).t.toolReply;
    if (ops === undefined) return Promise.resolve(failure(text.dispatch.unknownTool(tool)));
    if (!isSuDuoOpsExecToolName(tool)) return ops.listAccounts(context);
    const mcpName = mcpToolName(tool);
    return ops.call(context, tool, args, {
      signal: call.signal,
      ticket,
      deadline,
      readonly: this.readonlySession(context.sessionId),
      confirm: (preview, options) => {
        const agentId = this.safeAgentOf(context.sessionId);
        const card: ToolCallConfirmationDto = {
          tool: mcpName,
          upstreamTool: null,
          source: { kind: "suduo" },
          risk: "write",
          arguments: toolCallArguments(args),
          agentId,
          agentName: agentId === null ? null : (AGENT_CATALOG.find((agent) => agent.id === agentId)?.displayName ?? agentId),
          channel: "fallback",
          expiresAt,
          ops: preview,
        };
        this.log({ event: "suduo.tool.awaiting_confirmation", sessionId: context.sessionId, tool, channel: "fallback" });
        return this.askConfirmation(context.sessionId, card, mcpName, options, call, expiresAt);
      },
    });
  }

  /**
   * 工具调用前确认卡上的决定（ApprovalService 转来，C1-2 之后的卡都走这里）：Agent 来问的运维卡被拒绝时记一条「未同意」
   * 的使用记录（这次调用不会到工具服务）；被同意时记下这个账号本会话已确认（K18）。兜底卡的结局由挂着的调用自己记。从不抛错。
   */
  toolCallDecided(approval: ApprovalRecord, decision: ApprovalDecision, fallbackCard: boolean): void {
    try {
      const card = toolCallConfirmationOf(approval.requestPayload);
      const preview: OpsToolCallPreviewDto | undefined = card?.ops;
      const ops = this.deps.opsTools;
      if (card === null || preview === undefined || ops === undefined) return;
      const accepted = decision === "accept" || decision === "acceptForSession" || decision === "acceptAlways";
      if (accepted) {
        ops.approved(approval.sessionId, preview, card.arguments);
        return;
      }
      if (fallbackCard || card.channel !== "agent") return;
      const context = this.deps.context.toolContext(approval.sessionId);
      if (context !== null) ops.recordDeclined(context, preview);
    } catch (error) {
      this.log({ event: "suduo.tool.decided_hook_failed", message: logReason(error) });
    }
  }

  private async mcpWrite(
    context: ToolSessionContext,
    tool: string,
    args: Record<string, unknown>,
    call: { requestKey: string; signal: AbortSignal },
    /** 到这个时刻还没确认就转草稿：Agent 的工具超时减余量，从请求到达算起（准备阶段也算在内）。 */
    draftAt: number,
    /** Agent 调用前已经问过（通行票已在入口取走）。 */
    ticket = false,
  ): Promise<ToolResult> {
    const text = toolFormat(context.locale).t.toolReply;
    const binding = this.deps.threads.getPrimary(context.sessionId);
    if (!binding) {
      return failure(text.dispatch.threadMissing);
    }
    const prepared = await this.deps.tools.prepareComment(context, args);
    if ("contentItems" in prepared) {
      return prepared;
    }
    if (call.signal.aborted) {
      // 准备期间 Agent 已经走了（回合中断等）：不发出、也不建卡，免得留下没人等的卡（复核低 4：预先同意的也先看这个）。
      return failure(text.write.incomplete);
    }
    const approved = this.preApproved(context.sessionId, mcpToolName(tool), ticket);
    if (approved !== null) {
      // Agent 调用前已经问过（确认卡上点了同意），或本会话已完全同意：直接发出，不再挂起再问一次（ADR-0020）。
      this.log({ event: "suduo.tool.pre_approved", sessionId: context.sessionId, tool, how: approved });
      const sent = await this.deps.tools.executeWrite(context, { ...prepared, duplicateOf: null });
      if (sent.success) this.rememberSentComment(context.sessionId, fingerprintOf(prepared));
      return sent;
    }
    const callRef = this.appendCommentCard(context.sessionId, binding, prepared, call.requestKey, args);
    this.log({ event: "suduo.tool.awaiting_confirmation", sessionId: context.sessionId, tool, channel: "mcp" });
    return new Promise<ToolResult>((resolve) => {
      const settle = (result: ToolResult) => {
        if (!this.mcpPending.delete(callRef)) {
          return;
        }
        clearTimeout(timer);
        resolve(result);
      };
      const entry = { settle, executing: false, signal: call.signal };
      // 到点或 Agent 取消：确认卡留着当待发出草稿（不作废），先回 Agent「已存为草稿」（ADR-0015 第 4 条）。
      // 用户的决定已在执行时不转草稿，等执行结果。
      const draft = () => {
        if (!entry.executing) settle(textResult(text.dispatch.commentDraftSaved));
      };
      const timer = setTimeout(draft, Math.max(0, draftAt - Date.now()));
      timer.unref?.();
      this.mcpPending.set(callRef, entry);
      call.signal.addEventListener("abort", draft, { once: true });
    });
  }

  /**
   * Lark 写工具（X4；需求 4.6、R10；技术设计 4.3、K10、K11、K22）：
   * 1. 登录状态与参数（不能用、看板没接、行不对时直接说明，不出卡，K22）；
   * 2. Agent 调用前已问过（通行票）或本会话已完全同意（删除除外，K11）→ 直接执行；
   * 3. 否则兜底挂起：先读当前值（5 秒为限）、字段与取值不对就说明（不出卡），再弹带「字段 / 当前 / 写入后」的确认卡；
   *    超时、回合中断按「未同意」返回，不转草稿（K10，同能力层 R10）。
   * 执行以登录者本人的 Lark 身份，按表串行，写成后记写入记录（R16）。
   */
  private async larkWrite(
    context: ToolSessionContext,
    tool: string,
    args: Record<string, unknown>,
    call: { requestKey: string; signal: AbortSignal },
    expiresAt: number,
    ticket: boolean,
  ): Promise<ToolResult> {
    if (isLarkCommentCreateTool(tool)) return this.larkCommentWrite(context, args, call, expiresAt, ticket);
    const f = toolFormat(context.locale);
    const lark = this.deps.larkTools;
    if (lark === undefined) return failure(f.t.toolReply.dispatch.unknownTool(tool));
    const prepared = await lark.prepareWrite(context, tool, args);
    if (!prepared.ok) return prepared.result;
    if (call.signal.aborted) return failure(f.t.larkTools.reply.write.interrupted);
    const mcpName = mcpToolName(tool);
    const approved = this.preApproved(context.sessionId, mcpName, ticket);
    if (approved !== null) {
      this.log({ event: "suduo.tool.pre_approved", sessionId: context.sessionId, tool, how: approved });
      return lark.executeWrite(context, prepared.prepared);
    }
    const preview = await lark.preview(prepared.prepared);
    if (!preview.ok) return failure(lark.problemText(preview.problem, f));
    const agentId = this.safeAgentOf(context.sessionId);
    const card: ToolCallConfirmationDto = {
      tool: mcpName,
      upstreamTool: null,
      source: { kind: "suduo" },
      risk: "write",
      arguments: toolCallArguments(args),
      agentId,
      agentName: agentId === null ? null : (AGENT_CATALOG.find((agent) => agent.id === agentId)?.displayName ?? agentId),
      channel: "fallback",
      expiresAt,
      larkChange: preview.preview,
    };
    const outcome = await this.askConfirmation(context.sessionId, card, mcpName, toolCallConfirmOptions(mcpName), call, expiresAt);
    if (outcome !== "accept") {
      this.log({ event: "suduo.tool.lark_not_approved", sessionId: context.sessionId, tool, outcome });
      const write = f.t.larkTools.reply.write;
      return failure(outcome === "decline" ? write.declined : outcome === "timeout" ? write.timedOut : outcome === "no-thread" ? write.noThread : write.interrupted);
    }
    return lark.executeWrite(context, prepared.prepared);
  }

  /**
   * Lark 发评论 / 回复评论（Lark 行评论需求 4.1、4.2、R3）：同 Lark 写工具——
   * 1. 登录状态与参数（不能用、正文不对时直接说明，不出卡，K22）；
   * 2. Agent 调用前已问过（通行票）或本会话已完全同意 → 直接发；
   * 3. 否则兜底挂起：回复的评论找不到、已解决、不在这一行就说明（不出卡），再弹带「哪一行 / 回复谁 / 正文」的确认卡；
   *    超时、回合中断按「未同意」返回，不转草稿。
   */
  private async larkCommentWrite(
    context: ToolSessionContext,
    args: Record<string, unknown>,
    call: { requestKey: string; signal: AbortSignal },
    expiresAt: number,
    ticket: boolean,
  ): Promise<ToolResult> {
    const f = toolFormat(context.locale);
    const tool = "suduo_lark_comment_create";
    const lark = this.deps.larkTools;
    if (lark === undefined) return failure(f.t.toolReply.dispatch.unknownTool(tool));
    const prepared = await lark.prepareComment(context, args);
    if (!prepared.ok) return prepared.result;
    if (call.signal.aborted) return failure(f.t.larkTools.reply.write.interrupted);
    const mcpName = mcpToolName(tool);
    const approved = this.preApproved(context.sessionId, mcpName, ticket);
    if (approved !== null) {
      this.log({ event: "suduo.tool.pre_approved", sessionId: context.sessionId, tool, how: approved });
      return lark.executeComment(context, prepared.prepared);
    }
    const preview = await lark.previewCommentWithin(context, prepared.prepared);
    if (!preview.ok) return preview.result;
    const agentId = this.safeAgentOf(context.sessionId);
    const card: ToolCallConfirmationDto = {
      tool: mcpName,
      upstreamTool: null,
      source: { kind: "suduo" },
      risk: "write",
      arguments: toolCallArguments(args),
      agentId,
      agentName: agentId === null ? null : (AGENT_CATALOG.find((agent) => agent.id === agentId)?.displayName ?? agentId),
      channel: "fallback",
      expiresAt,
      larkComment: preview.preview,
    };
    const outcome = await this.askConfirmation(context.sessionId, card, mcpName, toolCallConfirmOptions(mcpName), call, expiresAt);
    if (outcome !== "accept") {
      this.log({ event: "suduo.tool.lark_not_approved", sessionId: context.sessionId, tool, outcome });
      const write = f.t.larkTools.reply.write;
      return failure(outcome === "decline" ? f.t.larkTools.reply.commentWrite.declined : outcome === "timeout" ? write.timedOut : outcome === "no-thread" ? write.noThread : write.interrupted);
    }
    return lark.executeComment(context, prepared.prepared);
  }

  /**
   * 建需求（「会话里查需求与建需求」R1、R6）：同 Lark 写工具——
   * 1. 参数与负责人（不对直接说明，不出卡）；
   * 2. Agent 调用前已问过（通行票）或本会话已完全同意 → 直接建；
   * 3. 否则兜底挂起：带「要建的需求」与同名提示出卡，超时、回合中断按「未同意」返回，不转草稿（同能力层 R10）。
   */
  private async requirementCreateWrite(
    context: ToolSessionContext,
    args: Record<string, unknown>,
    call: { requestKey: string; signal: AbortSignal },
    expiresAt: number,
    ticket: boolean,
  ): Promise<ToolResult> {
    const f = toolFormat(context.locale);
    const board = this.deps.boardTools;
    const tool = "suduo_requirement_create";
    if (board === undefined) return failure(f.t.toolReply.dispatch.unknownTool(tool));
    const prepared = await board.prepareCreate(context, args);
    if (!prepared.ok) return prepared.result;
    const text = f.t.toolReply.board;
    if (call.signal.aborted) return failure(text.interrupted);
    const mcpName = mcpToolName(tool);
    const approved = this.preApproved(context.sessionId, mcpName, ticket);
    if (approved !== null) {
      this.log({ event: "suduo.tool.pre_approved", sessionId: context.sessionId, tool, how: approved });
      return board.executeCreate(context, prepared.prepared);
    }
    const preview = await board.preview(context, prepared.prepared);
    const agentId = this.safeAgentOf(context.sessionId);
    const card: ToolCallConfirmationDto = {
      tool: mcpName,
      upstreamTool: null,
      source: { kind: "suduo" },
      risk: "write",
      arguments: toolCallArguments(args),
      agentId,
      agentName: agentId === null ? null : (AGENT_CATALOG.find((agent) => agent.id === agentId)?.displayName ?? agentId),
      channel: "fallback",
      expiresAt,
      requirementCreate: preview,
    };
    const outcome = await this.askConfirmation(context.sessionId, card, mcpName, toolCallConfirmOptions(mcpName), call, expiresAt);
    if (outcome !== "accept") {
      this.log({ event: "suduo.tool.requirement_create_not_approved", sessionId: context.sessionId, outcome });
      return failure(outcome === "decline" ? text.declined : outcome === "timeout" ? text.timedOut : outcome === "no-thread" ? text.noThread : text.interrupted);
    }
    return board.executeCreate(context, prepared.prepared);
  }

  /**
   * 发评论的确认卡（不属于任何运行时连接，ADR-0015）：挂起中的调用与「待发出草稿」用同一种卡——用户之后在审批坞里
   * 发出或不发。返回卡的 callRef（`mcp:` 开头）。
   */
  private appendCommentCard(sessionId: string, binding: SessionThreadRecord, prepared: SuDuoToolConfirmationDto, requestKey: string, args: Record<string, unknown>): string {
    const callRef = "mcp:" + randomUUID();
    const confirmation: SuDuoToolConfirmationDto = { ...prepared, duplicateOf: this.findDuplicate(sessionId, prepared) };
    this.deps.ledger.appendApprovalRequested({
      sessionId,
      sessionThreadId: binding.id,
      kind: "other",
      runtimeConnectionId: SUDUO_MCP_CONNECTION_ID,
      runtimeRequestId: requestKey,
      runtimeApprovalRef: callRef,
      event: {
        source: "suduo:mcp",
        type: "approval.requested",
        payload: {
          kind: "other",
          approvalRef: callRef,
          connectionId: SUDUO_MCP_CONNECTION_ID,
          requestId: requestKey,
          nativeMethod: SUDUO_TOOL_NATIVE_METHOD,
          request: { threadId: binding.threadRef.threadId, turnId: null, callId: callRef, tool: "suduo_comment_submit", arguments: args as JsonValue },
          suDuoTool: confirmation as unknown as JsonValue,
        },
        threadRef: binding.threadRef,
        turnRef: null,
        ts: Date.now(),
        dedupeKey: "tool-confirm:" + callRef,
      },
    });
    return callRef;
  }

  /** 这个会话这一回合是只读档吗（复核中 1）。查不到会话按不是只读（工具服务另有通行票 / 确认兜底）。 */
  private readonlySession(sessionId: string): boolean {
    try {
      if (this.deps.approvalMode !== undefined) return this.deps.approvalMode(sessionId) === "readonly";
      const session = this.deps.sessions.getById(sessionId);
      return session !== null && sessionRuntimeApprovalMode(session) === "readonly";
    } catch {
      return false;
    }
  }

  /**
   * 审批卡作废时（ApprovalService 转来；C1-2 主线程定）：Agent 来问的发评论卡还没决定就被撤回（回合中断、Agent 撤回、
   * 连接断开、本机服务重启），评论保留成待发出草稿——与 ADR-0015 挂起 + 草稿的语义一致，用户之后发出或丢弃。
   * 「我的 MCP」的卡不转草稿（R10）。准备草稿要查远程（需求），不在这里等。
   */
  orphaned(approval: ApprovalRecord): void {
    if (approval.status !== "pending") return;
    const card = toolCallConfirmationOf(approval.requestPayload);
    if (card === null || card.tool !== mcpToolName("suduo_comment_submit") || card.channel !== "agent") return;
    const args = isRecord(card.arguments) ? card.arguments : {};
    void (async () => {
      const context = this.deps.context.toolContext(approval.sessionId);
      const binding = this.deps.threads.getById(approval.sessionThreadId);
      if (context === null || binding === null) return;
      const prepared = await this.deps.tools.prepareComment(context, args);
      if ("contentItems" in prepared) {
        this.log({ event: "suduo.tool.draft_skipped", sessionId: approval.sessionId, reason: "comment not valid" });
        return;
      }
      this.appendCommentCard(approval.sessionId, binding, prepared, "draft:" + approval.id, args);
      this.log({ event: "suduo.tool.withdrawn_to_draft", sessionId: approval.sessionId });
    })().catch((error: unknown) => this.log({ event: "suduo.tool.draft_failed", message: logReason(error) }));
  }

  /**
   * 这次写调用 Agent 调用前已经问过吗（C1-2）：有通行票 → ticket；没有但本会话已完全同意 → full（记一条标注，
   * 时间线显示「已按完全同意放行」）；都没有 → null（兜底来问）。没接调用前确认时一律 null（照旧兜底）。
   */
  private preApproved(sessionId: string, mcpName: string, ticket: boolean): "ticket" | "full-consent" | null {
    const consent = this.deps.consent;
    if (consent === undefined) return null;
    if (ticket) return "ticket";
    // 删除 Lark 的行每次都问，「完全同意」不覆盖（K11）。
    if (isAlwaysAskToolName(internalToolName(mcpName))) return null;
    if (consent.hasFullConsent(sessionId)) {
      consent.markFullConsent(sessionId, mcpName);
      return "full-consent";
    }
    return null;
  }

  /**
   * 「我的 MCP」的调用（C1-2）：按令牌里挂的能力找工具（不在里面的不执行）；写调用先过调用前确认（通行票 / 完全同意 /
   * 兜底挂起来问）；然后转发到上游、结果原样返回，日志只记能力编号、工具、只读 / 写与结果，不记参数与结果内容。
   */
  private async callCapabilityTool(
    grant: ToolGrant,
    name: string,
    args: Record<string, unknown>,
    call: { requestKey: string; signal: AbortSignal },
    startedAt: number,
    ticket: boolean,
  ): Promise<McpToolCallResult | McpForwardedResult> {
    const sessionId = grant.sessionId;
    const locale = this.safeLocaleOf(() => sessionId);
    const text = toolFormat(locale).t.toolReply;
    const registry = this.deps.capabilityTools!;
    const entry = await registry.resolve(grant.capabilityIds ?? [], name, call.signal).catch(() => null);
    if (entry === null) {
      return toMcpResult(failure(text.dispatch.unknownTool(name)));
    }
    let how: "read" | "ticket" | "full-consent" | "confirmed" = "read";
    if (entry.risk === "write" && this.readonlySession(sessionId)) {
      // 只读档：写调用一律不执行，先于通行票与完全同意（复核中 1）。
      this.log({ event: "suduo.tool.readonly_denied", sessionId, capabilityId: entry.capabilityId, tool: entry.upstreamName });
      return toMcpResult(failure(text.capability.readonlySession));
    }
    if (entry.risk === "write") {
      const approved = this.preApproved(sessionId, entry.exposedName, ticket);
      if (approved !== null) {
        how = approved;
      } else {
        const outcome = await this.confirmFallback(grant, entry, args, call, startedAt);
        if (outcome !== "accept") {
          this.log({ event: "suduo.tool.forward_not_approved", sessionId, capabilityId: entry.capabilityId, tool: entry.upstreamName, outcome });
          const reason =
            outcome === "decline"
              ? text.capability.declined
              : outcome === "timeout"
                ? text.capability.timedOut
                : outcome === "no-thread"
                  ? text.capability.noThread
                  : text.capability.interrupted;
          return toMcpResult(failure(reason));
        }
        how = "confirmed";
      }
    }
    const forwarded = await registry.call(entry, args, { signal: call.signal, locale });
    this.log({
      event: "suduo.tool.forwarded",
      sessionId,
      capabilityId: entry.capabilityId,
      tool: entry.upstreamName,
      risk: entry.risk,
      consent: how,
      success: forwarded.ok,
      ...(forwarded.error === null ? {} : { error: forwarded.error }),
      durationMs: Date.now() - startedAt,
    });
    return forwarded.result;
  }

  /**
   * 兜底确认（C1-2，ADR-0020 第 4 条）：Agent 没来问（例如 Codex 完全访问档）的「我的 MCP」写调用，挂起并弹确认卡；
   * 用户同意 / 完全同意才转发。等到 Agent 工具超时前 30 秒（与发评论的草稿时限相同）、回合中断或 Agent 断开都按未同意：
   * 卡片作废，不转草稿（R10：避免 Agent 换了别的路后再补发造成重复副作用）。
   */
  private confirmFallback(
    grant: ToolGrant,
    entry: CapabilityToolEntry,
    args: Record<string, unknown>,
    call: { requestKey: string; signal: AbortSignal },
    startedAt: number,
  ): Promise<ConfirmOutcome> {
    const sessionId = grant.sessionId;
    const expiresAt = startedAt + (this.deps.mcpDraftAfterMs ?? (grant.toolTimeoutSec - MCP_DRAFT_MARGIN_SEC) * 1000);
    const agentId = this.safeAgentOf(sessionId);
    const card: ToolCallConfirmationDto = {
      tool: entry.exposedName,
      upstreamTool: entry.upstreamName,
      source: { kind: "capability", capabilityId: entry.capabilityId, name: entry.capabilityName },
      risk: "write",
      arguments: toolCallArguments(args),
      agentId,
      agentName: agentId === null ? null : (AGENT_CATALOG.find((agent) => agent.id === agentId)?.displayName ?? agentId),
      channel: "fallback",
      expiresAt,
    };
    const label = toolGateLabel({ tool: entry.exposedName, risk: "write", source: card.source, upstreamTool: entry.upstreamName }, entry.exposedName);
    this.log({ event: "suduo.tool.awaiting_confirmation", sessionId, capabilityId: entry.capabilityId, tool: entry.upstreamName, channel: "fallback" });
    return this.askConfirmation(sessionId, card, label, TOOL_CALL_CONFIRM_OPTIONS, call, expiresAt);
  }

  /**
   * 兜底挂起的确认卡（C1-2 的「我的 MCP」与 X4 的 Lark 写工具共用）：入账一张 toolCall 卡，等用户决定；到期、回合中断、
   * Agent 断开都按未同意（卡片作废，不转草稿）。
   */
  private askConfirmation(
    sessionId: string,
    card: ToolCallConfirmationDto,
    label: string,
    options: ReadonlyArray<{ id: string; decision: string }>,
    call: { requestKey: string; signal: AbortSignal },
    expiresAt: number,
  ): Promise<ConfirmOutcome> {
    const binding = this.deps.threads.getPrimary(sessionId);
    if (!binding) return Promise.resolve("no-thread");
    if (call.signal.aborted) return Promise.resolve("interrupted");
    const callRef = "confirm:" + randomUUID();
    this.deps.ledger.appendApprovalRequested({
      sessionId,
      sessionThreadId: binding.id,
      kind: "other",
      runtimeConnectionId: SUDUO_TOOL_CONFIRM_CONNECTION_ID,
      runtimeRequestId: call.requestKey,
      runtimeApprovalRef: callRef,
      event: {
        source: "suduo:mcp",
        type: "approval.requested",
        payload: {
          kind: "other",
          approvalRef: callRef,
          connectionId: SUDUO_TOOL_CONFIRM_CONNECTION_ID,
          requestId: call.requestKey,
          nativeMethod: SUDUO_TOOL_CONFIRM_METHOD,
          request: { threadId: binding.threadRef.threadId, turnId: null, callId: callRef, tool: card.tool, arguments: card.arguments },
          subject: "tool",
          options: options as unknown as JsonValue,
          display: { toolName: label },
          toolCall: card as unknown as JsonValue,
        },
        threadRef: binding.threadRef,
        turnRef: null,
        ts: Date.now(),
        dedupeKey: "tool-call-confirm:" + callRef,
      },
    });
    return new Promise<ConfirmOutcome>((resolve) => {
      const settle = (outcome: ConfirmOutcome) => {
        if (!this.confirmPending.delete(callRef)) return;
        clearTimeout(timer);
        call.signal.removeEventListener("abort", onAbort);
        if (outcome !== "accept" && outcome !== "decline") this.orphanConfirmation(callRef, outcome);
        resolve(outcome);
      };
      const onAbort = () => settle("interrupted");
      const timer = setTimeout(() => settle("timeout"), Math.max(0, expiresAt - Date.now()));
      timer.unref?.();
      this.confirmPending.set(callRef, { sessionId, settle });
      call.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** 兜底确认卡等不到了（超时、回合中断、Agent 断开）：卡片作废，原因只进账本。 */
  private orphanConfirmation(callRef: string, outcome: ConfirmOutcome): void {
    try {
      for (const approval of this.deps.approvals.listPendingOrDeciding()) {
        if (approval.runtimeApprovalRef !== callRef || approval.status !== "pending") continue;
        const binding = this.deps.threads.getById(approval.sessionThreadId);
        this.deps.ledger.orphanApproval({
          approval,
          reason: outcome === "timeout" ? "timed out waiting for confirmation; treated as not approved" : "the call ended before it was confirmed; treated as not approved",
          threadRef: binding?.threadRef ?? null,
          turnRef: null,
        });
      }
    } catch (error) {
      this.log({ event: "suduo.tool.confirmation_orphan_failed", message: logReason(error) });
    }
  }

  /**
   * 入账前给 SuDuo 工具调用补上来源与「已按完全同意放行」（C1-2，需求 4.4）：只动 `dynamicToolCall`；「我的 MCP」的
   * 条目带 `source`，完成时取一条完全同意的标注带 `consent: "full"`。Lark 工具没做成、而本机的 Lark 现在用不了时带
   * `larkUnavailable`（X7 复核 M6：会话页据此才提示登录）。出错就原样返回（不影响入账）。
   */
  decorate(event: RuntimeEventDraft): RuntimeEventDraft {
    if (event.type === "approval.requested") return this.decorateCommentCard(event);
    if (event.type !== "item.started" && event.type !== "item.completed") return event;
    if (!isRecord(event.payload)) return event;
    const item = event.payload["item"];
    if (!isRecord(item) || item["type"] !== "dynamicToolCall" || typeof item["tool"] !== "string") return event;
    const internal = currentSuDuoToolName(item["tool"]);
    if (!internal.startsWith("suduo_")) return event;
    try {
      const extras: SuDuoToolItemExtras = {};
      // 这次 Lark 工具没做成、本机的 Lark 此刻也用不了（工具刚按 K22 回了「需要设置 / 登录」）：记在条目上，入账后不随重启丢失。
      if (event.type === "item.completed" && item["success"] === false && isLarkToolName(internal)) {
        const unusable = this.deps.larkTools?.unusableKind() ?? null;
        if (unusable !== null) extras.larkUnavailable = unusable;
      }
      const consent = this.deps.consent;
      const sessionId = consent === undefined ? null : this.sessionOf(event).sessionId;
      if (consent !== undefined && sessionId !== null) {
        const entry = consent.describe(sessionId, mcpToolName(internal));
        if (entry?.source.kind === "capability") extras.source = entry.source;
        if (event.type === "item.completed" && entry?.risk === "write" && consent.takeConsentMark(sessionId, entry.tool)) extras.consent = "full";
      }
      if (extras.source === undefined && extras.consent === undefined && extras.larkUnavailable === undefined) return event;
      return { ...event, payload: { ...event.payload, item: { ...item, ...(extras as unknown as Record<string, JsonValue>) } } };
    } catch (error) {
      this.log({ event: "suduo.tool.decorate_failed", message: logReason(error) });
      return event;
    }
  }

  /**
   * Agent 来问的发评论确认卡（C1-2）：入账前补上发到哪条需求、本会话是否发过 / 还有一张相同内容的卡
   * （与原来的发评论卡同样只告知、不拒绝，ADR-0004「检测全留」）。查不到就原样。
   */
  private decorateCommentCard(event: RuntimeEventDraft): RuntimeEventDraft {
    const card = toolCallConfirmationOf(event.payload);
    if (card === null || card.tool !== mcpToolName("suduo_comment_submit") || card.channel !== "agent" || !isRecord(event.payload)) return event;
    try {
      const sessionId = this.sessionOf(event).sessionId;
      if (sessionId === null) return event;
      const requirement = this.deps.context.describe(sessionId).requirement;
      const body = isRecord(card.arguments) && typeof card.arguments["body"] === "string" ? card.arguments["body"].trim() : "";
      const duplicateOf = requirement === null || body === "" ? null : this.commentDuplicate(sessionId, requirement.remoteRequirementId, body);
      const comment = { requirement: requirement === null ? null : { number: requirement.number, title: requirement.title }, duplicateOf };
      const toolCall = event.payload["toolCall"];
      return { ...event, payload: { ...event.payload, toolCall: { ...(isRecord(toolCall) ? toolCall : {}), comment: comment as unknown as JsonValue } } };
    } catch (error) {
      this.log({ event: "suduo.tool.decorate_failed", message: logReason(error) });
      return event;
    }
  }

  /** 本会话里发过（原来的发评论卡、或调用前确认后直接发出的）或还有一张待确认的相同内容。 */
  private commentDuplicate(sessionId: string, requirementId: string, body: string): { at: number; pending?: boolean } | null {
    const fingerprint = `comment:${requirementId}:${body}`;
    const sent = this.sentComments.get(sessionId)?.findLast((entry) => entry.fingerprint === fingerprint);
    if (sent !== undefined) return { at: sent.at };
    const legacy = this.findDuplicate(sessionId, { tool: "comment_submit", requirement: { id: requirementId, projectId: "", number: null, title: null }, comment: { body }, duplicateOf: null });
    if (legacy !== null) return legacy;
    for (const approval of this.deps.approvals.listBySession(sessionId)) {
      if (approval.status !== "pending" && approval.status !== "deciding") continue;
      const waiting = toolCallConfirmationOf(approval.requestPayload);
      if (waiting?.tool === "comment_submit" && isRecord(waiting.arguments) && typeof waiting.arguments["body"] === "string" && waiting.arguments["body"].trim() === body) {
        return { at: approval.requestedAt, pending: true };
      }
    }
    return null;
  }

  private rememberSentComment(sessionId: string, fingerprint: string): void {
    const list = this.sentComments.get(sessionId) ?? [];
    list.push({ fingerprint, at: Date.now() });
    this.sentComments.set(sessionId, list.slice(-50));
  }

  /**
   * 会话的回合边界与连接断开（复核低 3）：通行票只在发出它的那个回合里有效——回合开始、结束、Agent 连接断开或要恢复时
   * 清掉本会话剩下的票（问过却没调用的不能留给之后的调用）；回合结束与断开时，还挂着的兜底确认按未同意返回（R10）。
   */
  sessionLifecycle(event: RuntimeEventDraft): void {
    const ends = event.type === "turn.completed" || event.type === "turn.interrupted" || event.type === "runtime.connection-closed" || event.type === "runtime.recovery-required";
    if (!ends && event.type !== "turn.started") return;
    const sessionId = this.sessionOf(event).sessionId;
    if (sessionId === null) return;
    this.deps.consent?.forgetTurn(sessionId);
    if (!ends) return;
    for (const pending of [...this.confirmPending.values()]) {
      if (pending.sessionId === sessionId) pending.settle("interrupted");
    }
  }

  /** 整个运行时的连接断了（消费循环结束）：这个运行时上的会话的通行票都作废。 */
  runtimeClosed(runtimeId: string): void {
    const consent = this.deps.consent;
    if (consent === undefined) return;
    for (const sessionId of consent.sessionsWithTickets()) {
      try {
        const binding = this.deps.threads.getPrimary(sessionId);
        if (binding === null || binding.threadRef.runtimeId === runtimeId) consent.forgetTurn(sessionId);
      } catch {
        consent.forgetTurn(sessionId);
      }
    }
  }

  /** runtime-consumer 的入口：不 await，避免卡住所有会话共用的订阅循环。 */
  handle(event: RuntimeEventDraft): void {
    const parsed = parseRequest(event.payload);
    if (parsed === null) {
      return;
    }
    // 品牌更名前建的线程续接后仍按旧名调用（ADR-0010）：一律按新名分派。
    const request = { ...parsed, tool: currentSuDuoToolName(parsed.tool) };
    if (event.type === "tool.call-cancelled") {
      this.cancel(request.callRef, reasonText(event.payload));
      return;
    }
    void this.dispatch(event, request).catch((error: unknown) => {
      this.log({ event: "suduo.tool.dispatch_failed", tool: request.tool, message: logReason(error) });
      const f = toolFormat(this.safeLocaleOf(() => this.sessionOf(event).sessionId));
      void this.respond(event, request.callRef, failure(f.t.toolReply.dispatch.failed(f.reasonOf(error))));
    });
  }

  isToolConfirmation(approval: ApprovalRecord): boolean {
    return isToolConfirmation(approval);
  }

  /** 审批坞上的决定（ApprovalService 转来）。从不抛错：执行结果写进返回值。 */
  async confirm(approval: ApprovalRecord, decision: ApprovalDecision): Promise<JsonValue> {
    if (isFallbackConfirmation(approval)) {
      // 兜底确认卡（C1-2）：把决定交给挂着的调用；转发在调用那边进行，这里不等它。完全同意已由 ApprovalService 记下。
      const pending = this.confirmPending.get(approval.runtimeApprovalRef);
      const accepted = decision === "accept" || decision === "acceptForSession" || decision === "acceptAlways";
      pending?.settle(accepted ? "accept" : "decline");
      this.log({ event: "suduo.tool.confirmed", sessionId: approval.sessionId, channel: "fallback", accepted, delivered: pending !== undefined });
      return { executed: accepted && pending !== undefined, delivered: pending !== undefined };
    }
    const pendingMcp = this.mcpPending.get(approval.runtimeApprovalRef);
    if (pendingMcp !== undefined) {
      pendingMcp.executing = true;
    }
    const confirmation = confirmationOf(approval);
    const accepted = decision === "accept" || decision === "acceptForSession";
    let result: ToolResult;
    let locale: Locale;
    if (confirmation === null || !accepted) {
      locale = this.safeLocaleOf(() => approval.sessionId);
      const text = toolFormat(locale).t.toolReply;
      result = failure(confirmation === null ? text.write.incomplete : text.dispatch.declinedComment);
    } else {
      const context = this.deps.context.toolContext(approval.sessionId);
      locale = this.safeLocaleOf(() => approval.sessionId, context);
      const f = toolFormat(locale);
      result =
        context === null
          ? failure(f.t.toolReply.dispatch.sessionUnlinked)
          : await this.explainMembership(
              context,
              await this.deps.tools.executeWrite(context, confirmation).catch((error: unknown) =>
                failure(f.t.toolReply.dispatch.runFailed(f.reasonOf(error))),
              ),
            );
    }
    const binding = this.deps.threads.getById(approval.sessionThreadId);
    result = limitToolResult(result, toolFormat(locale));
    const delivered = binding
      ? await this.deliver(binding.threadRef.runtimeId, approval.runtimeApprovalRef, result)
      : { delivered: false };
    const message = textOf(result, toolFormat(locale).t.toolReply.dispatch.image);
    this.log({
      event: "suduo.tool.confirmed",
      sessionId: approval.sessionId,
      tool: confirmation?.tool ?? "unknown",
      accepted,
      success: result.success,
      delivered: delivered?.delivered ?? false,
    });
    return { executed: accepted && confirmation !== null, success: result.success, message, delivered: delivered?.delivered ?? false };
  }

  private async dispatch(event: RuntimeEventDraft, request: RuntimeToolCallRequest): Promise<void> {
    const startedAt = Date.now();
    const { binding, sessionId } = this.sessionOf(event);
    const context = sessionId === null ? null : this.deps.context.toolContext(sessionId);
    if (context === null) {
      const text = toolFormat(this.localeOf(sessionId)).t.toolReply;
      await this.respond(event, request.callRef, failure(text.dispatch.noProject));
      return;
    }
    const text = toolFormat(context.locale).t.toolReply;
    const args = isRecord(request.arguments) ? request.arguments : {};
    if (isRetiredSuDuoToolName(request.tool)) {
      // 确认版已停用：旧会话续接时仍带着旧工具清单，模型可能还会调用。说清楚并指向附件工具；
      // 放在房间检查之前，免得房间里误说成「只能用只读工具」。
      await this.respond(event, request.callRef, failure(text.dispatch.retired(request.tool)));
      this.log({ event: "suduo.tool.retired", sessionId: context.sessionId, tool: request.tool });
      return;
    }
    if (context.room !== undefined && !context.room.allowedTools.includes(request.tool)) {
      // 房间任务会话只挂房间工具与需求只读工具（ADR-0009）：清单外的调用（笔记、写工具）一律不执行。
      await this.respond(event, request.callRef, failure(text.dispatch.roomReadOnly(request.tool)));
      this.log({ event: "suduo.tool.room_denied", sessionId: context.sessionId, tool: request.tool });
      return;
    }
    if (isOpsToolName(request.tool)) {
      // 旧的 dynamicTools 通道里的运维工具：同 MCP 通道（要问时兜底挂起来问）；Codex 撤回调用时中止。
      if (!binding) {
        await this.respond(event, request.callRef, failure(text.dispatch.threadMissing));
        return;
      }
      const controller = new AbortController();
      this.dynamicCalls.set(request.callRef, controller);
      try {
        const callStarted = Date.now();
        const result = await this.runOpsTool(
          context,
          request.tool,
          args,
          { requestKey: request.callRef, signal: controller.signal },
          callStarted + DYNAMIC_CONFIRM_MS,
          false,
          callStarted + SUDUO_MCP_TOOL_TIMEOUT_SEC * 1000 - OPS_RESULT_MARGIN_MS,
        );
        await this.respond(event, request.callRef, result, OPS_RESULT_TEXT_LIMIT);
      } finally {
        this.dynamicCalls.delete(request.callRef);
      }
      return;
    }
    if (isLarkWriteTool(request.tool) || isRequirementCreateTool(request.tool)) {
      // 旧的 dynamicTools 通道（工具服务地址还没有时）：Lark 写工具与建需求同 MCP 通道兜底挂起来问；Codex 撤回调用时中止。
      if (!binding) {
        await this.respond(event, request.callRef, failure(text.dispatch.threadMissing));
        return;
      }
      if (this.readonlySession(context.sessionId)) {
        const readonly = isRequirementCreateTool(request.tool) ? text.capability.readonlySession : toolFormat(context.locale).t.larkTools.reply.write.readonlySession;
        await this.respond(event, request.callRef, failure(readonly));
        return;
      }
      const controller = new AbortController();
      this.dynamicCalls.set(request.callRef, controller);
      try {
        const call = { requestKey: request.callRef, signal: controller.signal };
        const expiresAt = Date.now() + DYNAMIC_CONFIRM_MS;
        const result = await (isRequirementCreateTool(request.tool)
          ? this.requirementCreateWrite(context, args, call, expiresAt, false)
          : this.larkWrite(context, request.tool, args, call, expiresAt, false));
        await this.respond(event, request.callRef, result);
      } finally {
        this.dynamicCalls.delete(request.callRef);
      }
      return;
    }
    if (isWriteTool(request.tool)) {
      if (!binding) {
        await this.respond(event, request.callRef, failure(text.dispatch.threadMissing));
        return;
      }
      const prepared = await this.deps.tools.prepareComment(context, args);
      if ("contentItems" in prepared) {
        await this.respond(event, request.callRef, prepared);
        return;
      }
      // 准备期间（查远程最长十几秒）回合可能已被中断或连接已断：调用已失效就不建卡，只记日志。
      const runtime = event.threadRef ? this.deps.runtimes.get(event.threadRef.runtimeId) : null;
      if (this.cancelledCalls.delete(request.callRef) || runtime?.isToolCallPending?.(request.callRef) === false) {
        this.log({ event: "suduo.tool.confirmation_skipped", sessionId: binding.sessionId, tool: request.tool, reason: "call no longer valid" });
        return;
      }
      const confirmation: SuDuoToolConfirmationDto = {
        ...prepared,
        duplicateOf: this.findDuplicate(binding.sessionId, prepared),
      };
      this.deps.ledger.appendApprovalRequested({
        sessionId: binding.sessionId,
        sessionThreadId: binding.id,
        kind: "other",
        runtimeConnectionId: request.connectionId,
        runtimeRequestId: request.requestId,
        runtimeApprovalRef: request.callRef,
        event: {
          source: event.source,
          type: "approval.requested",
          payload: {
            kind: "other",
            approvalRef: request.callRef,
            connectionId: request.connectionId,
            requestId: request.requestId,
            nativeMethod: SUDUO_TOOL_NATIVE_METHOD,
            request: {
              threadId: event.threadRef?.threadId ?? null,
              turnId: request.turnId,
              callId: request.callId,
              tool: request.tool,
              arguments: request.arguments,
            },
            suDuoTool: confirmation as unknown as JsonValue,
          },
          threadRef: event.threadRef,
          turnRef: event.turnRef,
          ts: Date.now(),
          dedupeKey: "tool-confirm:" + request.callRef,
        },
      });
      this.log({ event: "suduo.tool.awaiting_confirmation", sessionId: context.sessionId, tool: request.tool });
      return;
    }
    const result = await this.runReadTool(context, request.tool, args);
    await this.respond(event, request.callRef, result);
    this.log({
      event: "suduo.tool.call",
      sessionId: context.sessionId,
      tool: request.tool,
      success: result.success,
      durationMs: Date.now() - startedAt,
    });
  }

  private runReadTool(
    context: ToolSessionContext,
    tool: string,
    args: Record<string, unknown>,
    /** 调用方的连接与工具超时（委派的「等待」按它定最长等多久、调用方走了就不等）。 */
    call: { signal?: AbortSignal; toolTimeoutSec?: number } = {},
  ): Promise<ToolResult> {
    const tools = this.deps.tools;
    const text = toolFormat(context.locale).t.toolReply;
    if (isHandoffToolName(tool)) {
      const handoffs = this.deps.handoffTools;
      if (!handoffs) return Promise.resolve(failure(text.dispatch.handoffToolsUnavailable));
      return tool === "suduo_handoff_submit" ? Promise.resolve(handoffs.submit(context, args)) : handoffs.read(context, args);
    }
    if (isReviewToolName(tool)) {
      const reviews = this.deps.reviewTools;
      if (!reviews) return Promise.resolve(failure(text.dispatch.reviewToolsUnavailable));
      return tool === "suduo_review_submit" ? Promise.resolve(reviews.submit(context, args)) : reviews.request(context, args);
    }
    if (tool === DELEGATE_SUBMIT_TOOL_NAME) {
      // 交回单（主理与执行 4.2）：只有委派的子会话有。
      const delegation = this.deps.delegationTools;
      if (!delegation) return Promise.resolve(failure(text.dispatch.delegationToolsUnavailable));
      return Promise.resolve(delegation.submit(context, args));
    }
    if (isDelegationToolName(tool)) {
      // 深度 1（R2）：委派出来的子会话、评审会话不能再委派（建线程时已经不挂，这里再拦一次）。
      if (context.delegateChild === true || context.reviewer === true || context.trial === true) return Promise.resolve(failure(toolFormat(context.locale).t.delegation.reply.notMain));
      const delegation = this.deps.delegationTools;
      if (!delegation) return Promise.resolve(failure(text.dispatch.delegationToolsUnavailable));
      switch (tool) {
        case "suduo_agent_list":
          return Promise.resolve(delegation.agentList(context));
        case "suduo_delegate_start":
          return delegation.start(context, args);
        case "suduo_delegate_wait":
          return delegation.wait(context, args, call);
        case "suduo_delegate_send":
          return delegation.send(context, args);
        case "suduo_delegate_cancel":
          return delegation.cancel(context, args);
        case "suduo_delegate_verdict":
          return delegation.verdict(context, args);
        case "suduo_agent_profile_read":
          return Promise.resolve(delegation.profileRead(context, args));
        case "suduo_agent_profile_update":
          return Promise.resolve(delegation.profileUpdate(context, args));
        case "suduo_delegate_list":
          return Promise.resolve(delegation.list(context));
        case "suduo_delegate_diff":
          return delegation.diff(context, args);
      }
    }
    if (isDocsToolName(tool)) {
      // 知识库（K2-2 的搜 / 看大纲 / 读，K2-4 的体检）：都只读，直接执行；只读档里照常可用。
      const docs = this.deps.docsTools;
      if (docs === undefined) return Promise.resolve(failure(text.dispatch.unknownTool(tool)));
      return this.local(
        tool === "suduo_docs_search" ? docs.search(context, args) : tool === "suduo_docs_outline" ? docs.outline(context, args) : tool === "suduo_docs_check" ? docs.check(context) : docs.read(context, args),
      );
    }
    if (isMemoryToolName(tool)) {
      // 项目记忆（ADR-0028）：只动本机的记忆，直接执行（R2）；只读档里也能记（它不动工作目录）。
      const memory = this.deps.memoryTools;
      if (memory === undefined) return Promise.resolve(failure(text.dispatch.unknownTool(tool)));
      // 委派子会话、评审会话、试做版本只读（R7）：建线程时已经不挂写的两个，这里再拦一次。
      if (isMemoryWriteTool(tool) && (context.delegateChild === true || context.reviewer === true || context.trial === true)) {
        return this.local(failure(toolFormat(context.locale).t.memory.prompt.ruleReadOnly));
      }
      switch (tool) {
        case "suduo_memory_list":
          return this.local(memory.list(context, args));
        case "suduo_memory_read":
          return this.local(memory.read(context, args));
        case "suduo_memory_save":
          return this.local(memory.save(context, args));
        case "suduo_memory_delete":
          return this.local(memory.remove(context, args));
      }
    }
    if (isChangeProposeToolName(tool)) {
      // 讨论里的改动提案（X6）：只存 SuDuo 自己的提案，不写 Lark（只读档里照常可用）。
      const proposals = this.deps.proposalTools;
      return proposals === undefined ? Promise.resolve(failure(text.dispatch.unknownTool(tool))) : proposals.propose(context, args);
    }
    if (isLarkToolName(tool)) {
      const lark = this.deps.larkTools;
      if (!lark) return Promise.resolve(failure(text.dispatch.unknownTool(tool)));
      switch (tool) {
        case "suduo_lark_record_get":
          return lark.recordGet(context, args);
        case "suduo_lark_record_search":
          return lark.recordSearch(context, args);
        case "suduo_lark_fields":
          return lark.fields(context);
        case "suduo_lark_doc_read":
          return lark.docRead(context, args);
        case "suduo_lark_comment_list":
          return lark.commentList(context, args);
        default:
          return Promise.resolve(failure(text.dispatch.unknownTool(tool)));
      }
    }
    const external = context.external ?? null;
    if (context.room !== undefined && context.external === null && tool === "suduo_requirement_get" && !hasNumber(args)) {
      // 外部讨论的任务会话，本机还没记下那一行在 Lark 的位置（本机服务重启后、这次任务开始前）：如实说读不到。
      return Promise.resolve(failure(toolFormat(context.locale).t.larkTools.reply.room.targetUnknown));
    }
    if (external !== null && !hasNumber(args)) {
      // 从 Lark 行开的会话（X4，技术设计 4.2）：不带编号的需求工具指这一行。读这一行从 Lark 实时读；评论与附件在 Lark 里看。
      if (tool === "suduo_requirement_get") {
        const lark = this.deps.larkTools;
        return lark === undefined ? Promise.resolve(failure(toolFormat(context.locale).t.larkTools.reply.notConfigured)) : lark.currentRecord(context);
      }
      // 评论在 Lark 这一行上（Lark 行评论需求 4.1）：直接读这一行的评论；附件仍在 Lark 里看。
      if (tool === "suduo_requirement_comments" && this.deps.larkTools !== undefined) return this.deps.larkTools.commentList(context, {});
      if (tool === "suduo_requirement_comments" || tool === "suduo_requirement_attachments" || tool === "suduo_attachment_view") {
        return Promise.resolve(textResult(toolFormat(context.locale).t.larkTools.reply.elsewhere));
      }
    }
    const key = (requirementId: string) => context.sessionId + ":" + requirementId;
    const remember = (requirementId: string, sha256: string | null) => {
      this.notesReads.set(key(requirementId), sha256);
    };
    const lastRead = (requirementId: string) =>
      this.notesReads.has(key(requirementId)) ? this.notesReads.get(key(requirementId)) : undefined;
    switch (tool) {
      case "suduo_requirement_get":
        return tools.requirementGet(context, args);
      case "suduo_requirement_list": {
        const board = this.deps.boardTools;
        return board === undefined ? Promise.resolve(failure(text.dispatch.unknownTool(tool))) : board.list(context, args);
      }
      case "suduo_requirement_comments":
        return tools.requirementComments(context, args);
      case "suduo_requirement_attachments":
        return tools.requirementAttachments(context, args);
      case "suduo_attachment_view":
        return tools.attachmentView(context, args);
      case "suduo_notes_read":
        return tools.notesRead(context, args, remember);
      case "suduo_notes_save":
        return tools.notesSave(context, args, lastRead, remember);
      case "suduo_room_history":
      case "suduo_room_search":
      case "suduo_room_file_view": {
        const roomTools = this.deps.roomTools;
        if (!roomTools) {
          return Promise.resolve(failure(text.dispatch.roomToolsUnavailable));
        }
        return tool === "suduo_room_history"
          ? roomTools.history(context, args)
          : tool === "suduo_room_search"
            ? roomTools.search(context, args)
            : roomTools.fileView(context, args);
      }
      case ROOM_READ_TOOL_NAME: {
        const roomRead = this.deps.roomReadTools;
        if (!roomRead) {
          return Promise.resolve(failure(text.dispatch.roomToolsUnavailable));
        }
        return roomRead.read(context, args);
      }
      case "suduo_session_list":
      case "suduo_session_read": {
        const reader = this.deps.sessionReader;
        if (!reader) {
          return Promise.resolve(failure(text.dispatch.sessionToolsUnavailable));
        }
        return tool === "suduo_session_list" ? Promise.resolve(reader.list(context, args)) : reader.read(context, args);
      }
      default:
        return Promise.resolve(failure(text.dispatch.unknownTool(tool)));
    }
  }

  /** 本会话里已经成功发过、或还有一张待确认的相同内容：只告知（ADR-0004），不拒绝。 */
  private findDuplicate(sessionId: string, candidate: SuDuoToolConfirmationDto): { at: number; pending?: boolean } | null {
    const fingerprint = fingerprintOf(candidate);
    for (const approval of this.deps.approvals.listBySession(sessionId)) {
      if (approval.status === "pending" || approval.status === "deciding") {
        const waiting = confirmationOf(approval);
        if (waiting !== null && fingerprintOf(waiting) === fingerprint) {
          return { at: approval.requestedAt, pending: true };
        }
        continue;
      }
      if (approval.status !== "resolved" || approval.decidedAt === null) {
        continue;
      }
      const previous = confirmationOf(approval);
      const outcome = isRecord(approval.decisionPayload) ? approval.decisionPayload["outcome"] : null;
      const succeeded = isRecord(outcome) && outcome["success"] === true;
      if (previous !== null && succeeded && fingerprintOf(previous) === fingerprint) {
        return { at: approval.decidedAt };
      }
    }
    return null;
  }

  /**
   * Codex 撤回了调用（回合被中断）：对应的、还没决定的确认卡作废。
   * 已经在 deciding 的不动：用户已点了「发出」、对外写可能已执行，结果由进行中的 decide 照实入账；
   * 这里若改成 orphaned，decide 的 resolve 会丢掉 CAS 而抛错，已发出的评论就没有记录了。
   */
  private cancel(callRef: string, reason: string): void {
    const dynamic = this.dynamicCalls.get(callRef);
    if (dynamic !== undefined) {
      // 挂起等确认的 Lark 写调用：按未同意结束（卡片作废）。
      dynamic.abort();
      return;
    }
    let found = false;
    for (const approval of this.deps.approvals.listPendingOrDeciding()) {
      if (approval.runtimeApprovalRef === callRef) {
        found = true;
      }
      if (approval.runtimeApprovalRef !== callRef || approval.status !== "pending") {
        continue;
      }
      const binding = this.deps.threads.getById(approval.sessionThreadId);
      const turnId = turnIdOf(approval);
      this.deps.ledger.orphanApproval({
        approval,
        reason,
        threadRef: binding?.threadRef ?? null,
        turnRef: binding && turnId ? { threadId: binding.threadRef.threadId, turnId } : null,
      });
    }
    if (!found) {
      // 卡还没建（还在准备阶段）：记下来，准备完成后不再建卡。只留最近的一批，防止无限增长。
      this.cancelledCalls.add(callRef);
      if (this.cancelledCalls.size > 500) {
        const oldest = this.cancelledCalls.values().next().value;
        if (oldest !== undefined) this.cancelledCalls.delete(oldest);
      }
    }
  }

  private async respond(event: RuntimeEventDraft, callRef: string, result: ToolResult, limit?: number): Promise<void> {
    if (!event.threadRef) {
      return;
    }
    const explained = await this.explainMembership(this.safeToolContext(event), result);
    const limited = limitToolResult(explained, toolFormat(this.safeLocaleOf(() => this.sessionOf(event).sessionId)), limit);
    const outcome = await this.deliver(event.threadRef.runtimeId, callRef, limited);
    if (!outcome.delivered) {
      this.log({ event: "suduo.tool.respond_dropped", reason: "call no longer valid (connection replaced or withdrawn by Codex)" });
    }
  }

  /** 回包；runtime 不存在或回包出错都只记日志，不抛错。经 MCP 的调用回给挂起的请求。 */
  private async deliver(runtimeId: string, callRef: string, result: ToolResult): Promise<{ delivered: boolean }> {
    const mcp = this.mcpPending.get(callRef);
    if (mcp !== undefined) {
      mcp.settle(result);
      return { delivered: !mcp.signal.aborted };
    }
    if (callRef.startsWith("mcp:")) {
      // 已经按草稿回过 Agent：这次决定只入账，不再回包。
      return { delivered: false };
    }
    try {
      // 交给运行时的只有协议认识的字段（去掉 SuDuo 内部的 verbatim 标记）。
      const contentItems = result.contentItems.map((item) => (item.type === "inputText" ? { type: item.type, text: item.text } : item));
      const outcome = await this.deps.runtimes.get(runtimeId).respondToolCall?.({ callRef, success: result.success, contentItems });
      return outcome ?? { delivered: false };
    } catch (error) {
      this.log({ event: "suduo.tool.respond_failed", message: logReason(error) });
      return { delivered: false };
    }
  }

  /** 事件所属会话的工具上下文；查不到或查库出错为 null（回包路径不抛错）。 */
  private safeToolContext(event: RuntimeEventDraft): ToolSessionContext | null {
    try {
      const sessionId = this.sessionOf(event).sessionId;
      return sessionId === null ? null : this.deps.context.toolContext(sessionId);
    } catch {
      return null;
    }
  }

  /** 调用所在的会话：先按线程找绑定，没有时用 runtime 给的会话提示。 */
  private sessionOf(event: RuntimeEventDraft): { binding: SessionThreadRecord | null; sessionId: string | null } {
    const binding = event.threadRef
      ? this.deps.threads.getByRuntimeThread(event.threadRef.runtimeId, event.threadRef.threadId)
      : null;
    return { binding, sessionId: binding?.sessionId ?? event.sessionHint ?? null };
  }

  /**
   * 兜底路径（调度出错、拒绝 / 卡片不完整）回包用的语言。查库本身也可能出错，而这些路径原来不查库、
   * 不会抛：出错就用 `FALLBACK_LOCALE`，不让兜底回包抛错。已经取到的工具上下文直接传进来。
   */
  private safeLocaleOf(sessionIdOf: () => string | null, context?: ToolSessionContext | null): Locale {
    try {
      const sessionId = sessionIdOf();
      return this.localeOf(
        sessionId,
        context !== undefined ? context : sessionId === null ? null : this.deps.context.toolContext(sessionId),
      );
    } catch {
      return FALLBACK_LOCALE;
    }
  }

  /** 回包用的语言：会话的语言（迁移 017）。取不到工具上下文时读会话记录，会话也查不到时用 `FALLBACK_LOCALE`。 */
  private localeOf(sessionId: string | null, context?: ToolSessionContext | null): Locale {
    if (context) {
      return context.locale;
    }
    return (sessionId === null ? null : this.deps.sessions.getById(sessionId)?.locale) ?? FALLBACK_LOCALE;
  }

  /** 会话用的 Agent（确认卡写「Claude Code 想调用 …」）；查不到为 null。 */
  private safeAgentOf(sessionId: string): string | null {
    try {
      return this.deps.sessions.getById(sessionId)?.agentId ?? null;
    } catch {
      return null;
    }
  }

  /** 记下这是只动本机数据的工具的结果（见 `localResults`）。 */
  private async local(run: ToolResult | Promise<ToolResult>): Promise<ToolResult> {
    const result = await run;
    this.localResults.add(result);
    return result;
  }

  private log(line: Record<string, unknown>): void {
    (this.deps.log ?? ((value) => console.info(JSON.stringify(value))))(line);
  }
}

function parseRequest(payload: JsonValue): RuntimeToolCallRequest | null {
  if (!isRecord(payload) || typeof payload["callRef"] !== "string") {
    return null;
  }
  return {
    callRef: payload["callRef"],
    connectionId: typeof payload["connectionId"] === "string" ? payload["connectionId"] : "",
    requestId: typeof payload["requestId"] === "string" ? payload["requestId"] : "",
    callId: typeof payload["callId"] === "string" ? payload["callId"] : payload["callRef"],
    turnId: typeof payload["turnId"] === "string" ? payload["turnId"] : null,
    tool: typeof payload["tool"] === "string" ? payload["tool"] : "",
    arguments: (payload["arguments"] ?? null) as JsonValue,
  };
}

/** 撤回原因只记进账本（approval.orphaned），界面不显示，所以兜底写英文、不进字典。 */
function reasonText(payload: JsonValue): string {
  return isRecord(payload) && typeof payload["reason"] === "string"
    ? payload["reason"]
    : "the turn ended, so this confirmation is no longer valid";
}

/** 审批记录是不是工具确认卡；是的话取出卡片内容。 */
export function confirmationOf(approval: ApprovalRecord): SuDuoToolConfirmationDto | null {
  const payload = approval.requestPayload;
  if (!isRecord(payload) || payload["nativeMethod"] !== SUDUO_TOOL_NATIVE_METHOD) {
    return null;
  }
  const tool = payload["suDuoTool"];
  // 只认发评论：确认版停用前的发布确认卡不再执行（本机服务重启时挂起的卡都已作废）。
  return isRecord(tool) && tool["tool"] === "comment_submit" ? (tool as unknown as SuDuoToolConfirmationDto) : null;
}

export function isToolConfirmation(approval: ApprovalRecord): boolean {
  const payload = approval.requestPayload;
  return isRecord(payload) && (payload["nativeMethod"] === SUDUO_TOOL_NATIVE_METHOD || payload["nativeMethod"] === SUDUO_TOOL_CONFIRM_METHOD);
}

/** 工具服务兜底挂起的「我的 MCP」写调用确认卡（C1-2）。 */
function isFallbackConfirmation(approval: ApprovalRecord): boolean {
  const payload = approval.requestPayload;
  return isRecord(payload) && payload["nativeMethod"] === SUDUO_TOOL_CONFIRM_METHOD;
}

/** 兜底确认的结局：同意、拒绝、超时、回合中断 / Agent 断开、找不到线程。 */
type ConfirmOutcome = "accept" | "decline" | "timeout" | "interrupted" | "no-thread";

/** 「我的 MCP」的工具 → tools/list 的一项：上游的定义原样，只重写只读标注（ADR-0020 第 2 条）。 */
function capabilityToolDefinition(entry: CapabilityToolEntry): McpToolDefinition {
  const tool = entry.tool;
  return {
    name: entry.exposedName,
    description: typeof tool.description === "string" ? tool.description : "",
    inputSchema: tool.inputSchema ?? { type: "object" },
    ...(typeof tool.title === "string" ? { title: tool.title } : {}),
    ...(tool["outputSchema"] !== undefined && tool["outputSchema"] !== null ? { outputSchema: tool["outputSchema"] as JsonValue } : {}),
    // 写工具另外强制 destructiveHint / openWorldHint 为 true（复核中 2）：上游标「不破坏、封闭世界」的写工具也按写对待。
    // 2026-10-12 实测 Codex 0.159.2 的 writes 只看 readOnlyHint（三种标法都来问），这里是防它以后看别的标注。
    annotations: entry.risk === "read" ? { ...(tool.annotations ?? {}), readOnlyHint: true } : { ...(tool.annotations ?? {}), ...WRITE_ANNOTATIONS },
  };
}

/** 写工具交给 Agent 的标注：只读 false，破坏性与开放世界都按最保守的 true。 */
const WRITE_ANNOTATIONS: Record<string, JsonValue> = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

function fingerprintOf(confirmation: SuDuoToolConfirmationDto): string {
  return `comment:${confirmation.requirement.id}:${confirmation.comment?.body ?? ""}`;
}

function turnIdOf(approval: ApprovalRecord): string | null {
  const payload = approval.requestPayload;
  const request = isRecord(payload) ? payload["request"] : null;
  return isRecord(request) && typeof request["turnId"] === "string" ? request["turnId"] : null;
}

/** 回包的文字（记进审批结果）；图片换成 `image` 占位。 */
function textOf(result: ToolResult, image: string): string {
  return result.contentItems
    .map((item) => (item.type === "inputText" ? item.text : image))
    .join("\n");
}

function isRecord(value: unknown): value is Record<string, JsonValue> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * 这个会话能用的工具：scope 的工具，加上按会话角色另加的（评审会话的提交评审意见，S9；委派子会话的交回单，主理与执行 4.2）。需求会话、项目会话的 Lark 工具
 * 只在项目有 Lark 看板时挂（建会话时定下，K13）：这里一律认得，实际挂没挂以令牌授予的为准。
 */
function scopeTools(context: ToolSessionContext): string[] {
  const scope = scopeOf(context);
  const base = scope === "requirement" || scope === "project" ? [...sessionToolNames(scope), ...LARK_TOOL_NAMES] : sessionToolNames(scope);
  // 运维工具（K16）：只在有分配时挂，这里一律认得，实际挂没挂以令牌授予的为准；房间不挂。
  const withOps = opsScope(scope) ? [...base, ...OPS_TOOL_NAMES] : base;
  // 项目记忆工具（ADR-0028、项目记忆收口 M10–M11）同运维工具：这里一律认得，实际挂没挂（开关、子会话只读）以令牌授予的为准；房间只挂读的两个。
  const withMemory = memoryScope(scope)
    ? [...withOps, ...MEMORY_TOOL_NAMES]
    : roomScope(scope)
      ? [...withOps, ...MEMORY_READ_TOOL_NAMES]
      : withOps;
  // 知识库工具（K2-2）同理：实际挂没挂（有没有知识库、开关）以令牌授予的为准；房间不挂。
  const names = docsScope(scope) ? [...withMemory, ...DOCS_TOOL_NAMES] : withMemory;
  if (context.delegateChild === true) return [...names, DELEGATE_SUBMIT_TOOL_NAME];
  return context.reviewer === true ? [...names, "suduo_review_submit"] : names;
}

/** 会话的工具范围（与建线程时 `sessionToolSpecs` 用的一致）。 */
function scopeOf(context: ToolSessionContext): SessionToolScope {
  if (context.room !== undefined) {
    // 外部讨论（X5）：toolContext 带了 external 这一项（那一行在本机内存里没有时为 null）。
    if (context.external !== undefined) return "room_external";
    return context.requirement === null ? "room" : "room_requirement";
  }
  if (context.external !== undefined && context.external !== null) return "external";
  return context.requirement === null ? "project" : "requirement";
}

/** 需求工具给了编号（number）吗：没给时在 Lark 行的会话里指这一行。 */
function hasNumber(args: Record<string, unknown>): boolean {
  const value = args["number"];
  return typeof value === "number" || (typeof value === "string" && value.trim() !== "");
}

/** 内部工具结果 → MCP 内容：文字里的工具名换成 MCP 名，data URL 图片拆成 base64 与类型。 */
function toMcpResult(result: ToolResult): McpToolCallResult {
  const content: McpToolContent[] = result.contentItems.map((item) => {
    if (item.type === "inputText") {
      // 用户数据原样（见 ToolOutputItem.verbatim）；SuDuo 自己的说明文字里的工具名换成 MCP 名。
      return { type: "text", text: item.verbatim === true ? item.text : mcpToolText(item.text) };
    }
    const match = /^data:([^;,]+);base64,(.*)$/s.exec(item.imageUrl);
    return match ? { type: "image", mimeType: match[1]!, data: match[2]! } : { type: "text", text: item.imageUrl };
  });
  return { content, isError: !result.success };
}
