import { existsSync } from "node:fs";
import {
  DELEGATION_VERDICTS,
  type DelegationBriefDto,
  type DelegatedByDto,
  type DelegationBranchDto,
  type DelegationChangesDto,
  type DelegationDto,
  type DelegationFactsDto,
  type DelegationIssueDto,
  type DelegationIssueInput,
  type DelegationResultDto,
  type DelegationReviewDto,
  type DelegationStatus,
  type DelegationSubmissionDto,
  type DelegationVerdict,
  type EventEnvelope,
  type JsonValue,
  type Locale,
  type ReviewDto,
  type MessageContent,
  type MessageNoticeDto,
  type RuntimeApprovalMode,
  type SessionDto,
  type StallDto,
} from "@suduo/client-contracts";
import { randomUUID } from "node:crypto";
import { messagesFor, type ServerMessages } from "../../i18n/messages/index.js";
import type { DelegationMergeRecord, DelegationRecord, DelegationRepository, DelegationWorkspaceRecord } from "../../infrastructure/db/repositories/delegation-repository.js";
import type { SessionRecord, SessionRepository } from "../../infrastructure/db/repositories/session-repository.js";
import type { SessionThreadRepository } from "../../infrastructure/db/repositories/session-thread-repository.js";
import { ApiError, type ErrorText } from "../api-error.js";
import { findAgentDescriptor } from "../agents/catalog.js";
import { sessionRuntimeApprovalMode } from "../approval-mode-cap.js";
import { changedPaths, type ProjectedRound } from "../context/session-projection.js";
import type { EventBroker } from "../event-broker.js";
import type { EventLedger } from "../event-ledger.js";
import type { SchedulerSource } from "../scheduler/turn-scheduler.js";
import { issueFrom, isTaskType } from "./agent-profile-service.js";
import { countDiff, factsSummary, measureFacts, projectPath } from "./delegation-facts.js";
import type { DelegationRecordRow } from "../../infrastructure/db/repositories/agent-profile-repository.js";
import { projectRelative, workingDirectory, type DelegationWorkspaces } from "./delegation-workspaces.js";
import { StallWatch } from "./stall-watch.js";

export { countDiff } from "./delegation-facts.js";

/**
 * 委派（多 Agent 协作 S8，技术设计 2.10 / 4.4、需求 4.3 / 4.11）：主会话把子任务交给本机另一个 Agent。
 *
 * - 深度 1（R2）：只有主会话（不是委派出来的会话）能委派；子会话拿不到委派工具。
 * - 子会话：同一需求 / 项目、同一代码目录，权限不高于发起会话（R3），首条消息是任务说明；回合经本机调度（不限同时运行的数量，
 *   用户 2026-10-23；同一会话一次一个回合）。
 * - 进度与结果：跟着子会话的回合走；结果 = 最终回答 + 改动文件与增删行数 + 子会话句柄。
 * - 交回：发起 Agent 正在等（delegate_wait）就直接给它；发起回合已结束时，勾了「自动交回」就给发起会话开新一轮，
 *   否则卡片上显示「让原 Agent 继续」由用户决定。
 * - 发起会话的时间线上每次变化记一条 `delegation.updated`（委派卡片取最新的）。
 * - 重启：排队中的重新排队；在跑的标「已中断」并告知发起会话（运行时进程随本机服务重启，回合接不上）。
 *
 * 主理与执行（ADR-0029，技术设计第四节）在这上面加了四样：
 * - 派工单：任务类型、范围、不做的事、验收标准、核实命令（都可不填，R3），连同这家 Agent 的派工须知进第一条消息。
 * - 交回单：子会话调 `suduo_delegate_submit`；没调用就只有最终回答。
 * - 核实结果：委派的消息都结束时 SuDuo 自己量一次（`measureFacts`）；给发起 Agent 的结果里它排最前（R2）。
 * - 验收结论：采用 / 返工 / 丢弃 / 接手，主理 Agent 或人下；人的盖过 Agent 的（R6）。每次下结论写一行委派记录（R9）。
 */
export interface DelegationDependencies {
  delegations: DelegationRepository;
  sessions: Pick<SessionRepository, "getById">;
  threads: Pick<SessionThreadRepository, "getPrimary">;
  approvals: { countPendingBySession(sessionId: string): number; oldestPendingAt?(sessionId: string): number | null };
  ledger: Pick<EventLedger, "append">;
  broker: Pick<EventBroker, "subscribe">;
  /** 发消息（经本机调度）。 */
  messages: {
    send(
      sessionId: string,
      input: { content: MessageContent[] },
      idempotencyKey: string,
      options: { locale?: Locale; source?: SchedulerSource; label?: string; notice?: MessageNoticeDto },
    ): Promise<{ turnRef: { turnId: string } | null; queued?: { itemId: string; position: number } }>;
  };
  /** 发消息时的关联键（与消息服务同一算法）：委派发出前先记下，认得出子会话里哪些事件是自己的。 */
  clientTurnId(sessionId: string, idempotencyKey: string): string;
  /**
   * 这个会话的运行时会把回合进行中再发的消息并入那一轮、而且可能不留归属证据（Codex）。Claude Code 并入时一定有证据、
   * 接成下一轮时有自己的终态，ACP 排在会话内，都不算。
   */
  mergesIntoRunningTurn(sessionId: string): boolean;
  interrupt(sessionId: string, turnId: string): Promise<unknown>;
  scheduler: {
    sessionRunning(sessionId: string): boolean;
    /** 撤掉本机队列里的一项（委派自己排着的消息）。 */
    cancel(itemId: string): boolean;
    queuePosition(sessionId: string): number | null;
  };
  /** 子会话的回合（读结果与进度）。 */
  rounds(sessionId: string): ProjectedRound[];
  /** 建子会话：同一需求 / 项目、记下委派关系、带子任务的角色说明，不挂委派工具。 */
  createChild(input: {
    parent: SessionRecord;
    agentId: string;
    approvalMode: RuntimeApprovalMode;
    locale: Locale;
    task: string;
    /** 主理 Agent 给执行方指定的模型与推理强度（7.1 D13）；不给就跟随这家 Agent 的默认。 */
    model?: string;
    reasoningEffort?: string;
    /** 子会话在哪个目录干活：独立工作目录（ADR-0030）；不给就与发起会话同目录。 */
    workspacePath?: string;
  }): Promise<SessionDto>;
  /** 这家 Agent 能不能委派（接上了、没停用）；不能时给原因。 */
  agentProblem(agentId: string): ErrorText | null;
  agentName(agentId: string): string;
  /** 画像（主理与执行）：派工时的模型与派工须知、下结论时写记录。没接时不带须知、不写记录（旧测试工厂）。 */
  profiles?: {
    modelKey(agentId: string): { modelKey: string; effort: string | null; version: string | null };
    notices(agentId: string, modelKey: string, projectId: string | null): string[];
    /** 子会话实际用的模型（运行时报过的）；没报过为 null。 */
    observedModel?(sessionId: string): { modelKey: string; effort: string | null } | null;
    writeRecord(record: Omit<DelegationRecordRow, "excluded">, options?: { trial?: boolean; humanJoined?: boolean }): void;
    /** 这类任务上用户有没有点「让它试一次」（需求 4.11）。 */
    trialPending?(agentId: string, modelKey: string, taskType: string): boolean;
  };
  /** 子会话里人自己发的消息条数（成员栏二期 R8）：交回时告诉主理，记录默认不计入画像。没接时按 0。 */
  humanMessages?(sessionId: string): number;
  /** 指向委派的评审（需求 4.14）：委派卡上显示，评审还在进行时不催主理 Agent 下结论。 */
  reviews?: { listByDelegation(delegationId: string): ReviewDto[] };
  /** 会话干活的目录（把运行时上报的绝对路径换成项目内的相对路径；独立目录从这里建、合回到这里）。 */
  workspaceRoot?(sessionId: string): string | null;
  /** 独立工作目录（主理与执行第二步，ADR-0030）；没接时一律同目录。 */
  workspaces?: DelegationWorkspaces;
  /** 合回前按项目的设置存一个检查点（项目开了回合前自动存档才存，R18）。 */
  checkpointBeforeMerge?(parent: SessionRecord): Promise<void>;
  /** 本机项目的名字（设置里列分支时用）。 */
  projectName?(projectId: string): string | null;
  /** 委派记录里的项目与需求快照（发起会话的）。 */
  recordContext?(parent: SessionRecord): { projectName: string | null; requirementLabel: string | null };
  now?: () => number;
  log?: (line: Record<string, unknown>) => void;
}

/** 派工单的输入：字段都可不给。 */
export type DelegationBriefInput = Partial<DelegationBriefDto>;

/** 委派发给子会话的一条消息（按 clientTurnId 认）。 */
interface Tracked {
  clientTurnId: string;
  /** 归属的回合；还没对上为 null。 */
  turnId: string | null;
  /** 由子会话的 userMessage 条目证实（比发送回执可靠）。 */
  confirmed: boolean;
  /** 发送回执 / 出队记录给的回合：委派自己开的回合（与 turnId 相同才是它自己的，取消时才中断）。 */
  openedTurnId: string | null;
  /** 发送时子会话有回合在跑、运行时会把它并入那一轮（Codex）：回执给的回合 ID 不会出现。 */
  merging: boolean;
  /** 还在本机队列里时的队列项。 */
  queueItemId: string | null;
  /** 子会话内部后台任务结束后自动开起的延续汇总回合（trigger: "agent"）。 */
  wakeup?: boolean;
}

type Outcome = { status: DelegationStatus; error: string | null; authoritative?: boolean };

const FINISHED: ReadonlySet<DelegationStatus> = new Set(["completed", "failed", "cancelled", "interrupted"]);
/** 收掉结论（等新的）。 */
const NO_VERDICT = { verdict: null, verdictBy: null, verdictAt: null, verdictNote: null } as const;
/** 一次结论最多列多少个问题。 */
const MAX_ISSUES = 50;
/** 默认进独立目录的任务类型（需求 4.5）：要改文件的。排查、只读复核不改文件，在同目录。 */
const ISOLATED_TASK_TYPES: ReadonlySet<string> = new Set(["implement", "bulk", "ui", "docs", "other"]);
/** `suduo_delegate_diff` 一次最多给多少字。 */
const DIFF_TEXT_LIMIT = 60_000;
/** 「不会合回」的清单每类最多带多少项（多半是依赖目录、构建产物，列多了没用）。 */
const LEFT_LIMIT = 20;
/** git 量出来的增 / 删 / 改，换成「改动」面板用的叫法。 */
const PANEL_KIND = { add: "created", delete: "deleted", update: "modified" } as const;
const MODE_RANK: Record<RuntimeApprovalMode, number> = { readonly: 0, ask: 1, auto: 2, full: 3 };

export class DelegationService {
  private readonly watching = new Map<string, () => void>();
  private readonly waiters = new Map<string, Set<() => void>>();
  /**
   * 委派自己发给子会话的消息（按 clientTurnId）与它们开起来的回合：都结束了这一轮委派才算做完（排着的补充消息、
   * Claude / ACP 会话内排着的下一轮都算它的）。用户在子会话里自己发的消息不在这里，不影响委派。
   */
  private readonly pending = new Map<string, Tracked[]>();
  /** 子会话里开始 / 结束了、还没对上委派消息的回合（开始、终态先于发送回执到达时，回执来了再认）。 */
  private readonly unclaimed = new Map<string, Map<string, { ended: Outcome | null }>>();
  /** 委派这一轮已经结束的消息的结局（都结束时汇总：有做完的就算做完）。 */
  private readonly outcomes = new Map<string, Outcome[]>();
  /** 子会话当前仍有未收口的内部后台子 Agent / 后台任务（或正在等待唤醒汇总回合）：期间不提前结算。 */
  private readonly childBackground = new Map<string, boolean>();
  /** 已经为哪一轮安排过「再请它下一次结论」（委派 ID + 这一轮结束的时间）：每轮只请一次。 */
  private readonly reminders = new Set<string>();
  /** 正在处置独立目录的委派（合回、收目录）：同一个委派一个一个来。 */
  private readonly settling = new Map<string, Promise<void>>();
  /** 重启后要重新排队的委派消息（等本机服务开始监听、线程续接之后再发）。 */
  private requeueList: Array<{ id: string; childSessionId: string; content: MessageContent[] }> = [];

  /** 卡住提醒（S12）。 */
  private readonly stalls = new StallWatch({
    now: () => this.now(),
    oldestApprovalAt: (sessionId) => this.deps.approvals.oldestPendingAt?.(sessionId) ?? null,
  });

  constructor(private readonly deps: DelegationDependencies) {}

  /** 定时看一遍没结束的委派：卡住与否变了就刷新卡片（本机服务每分钟调一次）。 */
  checkStalls(): void {
    for (const record of this.deps.delegations.listUnfinished()) {
      if (this.stalls.changed(record.id, this.stallOf(record))) this.emit(record);
    }
  }

  private stallOf(record: DelegationRecord): StallDto | null {
    return FINISHED.has(record.status) ? null : this.stalls.stalled(record.id, record.childSessionId, record.status === "running");
  }

  /**
   * 本机服务启动时（技术设计 2.7）：排队中的委派重新排队——重启前排着、没发出的那几条（`closed`，按 clientTurnId 认出是
   * 委派发的）在 `requeueAfterRestart` 里重发；运行中的回合随进程没了，标「已中断」并告知发起会话。
   */
  recoverAfterRestart(closed: ReadonlyArray<{ sessionId: string; source: string; content: MessageContent[] | null }> = []): void {
    for (const record of this.deps.delegations.listUnfinished()) {
      // 重启前记下的消息都不作数了（队列与回合随进程没了），只认下面重发的。
      this.unwatch(record.id);
      const parent = this.deps.sessions.getById(record.parentSessionId);
      const text = messagesFor(parent?.locale ?? "zh-CN").delegation;
      const child = record.childSessionId === null ? null : this.deps.sessions.getById(record.childSessionId);
      const mine = child === null || child.state !== "active" ? [] : closed.filter((message) => message.sessionId === child.id && message.source === "delegate" && message.content !== null);
      if (record.status === "queued" && child !== null && mine.length > 0) {
        for (const message of mine) this.requeueList.push({ id: record.id, childSessionId: child.id, content: message.content! });
        continue;
      }
      // 重启前改过的文件还在：照样量一次，卡片才有「看改动」。返工那一轮没做完，「返工」这个结论也收掉、等新的。
      this.update(record.id, {
        status: "interrupted",
        error: text.restartInterrupted,
        finishedAt: this.now(),
        facts: isolated(record) ? record.facts : this.measure(record),
        ...(record.verdict === "rework" ? NO_VERDICT : {}),
      });
      // 独立目录的改动要异步量（git）：量好了再补上。
      if (isolated(record)) {
        void this.measureNow(record)
          .then((facts) => {
            const current = this.deps.delegations.getById(record.id);
            if (current !== null && current.status === "interrupted") this.update(record.id, { facts });
          })
          .catch(() => undefined);
      }
    }
  }

  /** 这个子会话里排着的委派消息重启后会不会重新排队（重启收尾据此不叫人重发）。 */
  willRequeue(childSessionId: string): boolean {
    const record = this.deps.delegations.getByChild(childSessionId);
    return record !== null && record.status === "queued";
  }

  /** 本机服务开始监听、已挂线程续接之后：把重启前排着的委派消息重发（重新排队）。 */
  async requeueAfterRestart(): Promise<void> {
    const list = this.requeueList;
    this.requeueList = [];
    for (const item of list) {
      const record = this.deps.delegations.getById(item.id);
      if (record === null || FINISHED.has(record.status)) continue;
      const parent = this.deps.sessions.getById(record.parentSessionId);
      await this.dispatch(record.id, item.childSessionId, item.content, `delegation:${record.id}:requeue:${randomUUID()}`, parent?.locale ?? "zh-CN", oneLine(record.task, 80)).catch(
        (error: unknown) => this.log({ event: "suduo.delegation.requeue_failed", id: record.id, message: String(error) }),
      );
    }
  }

  async start(input: {
    parentSessionId: string;
    agentId: string;
    task: string;
    files?: readonly string[];
    /** 不给时：「主理 + 执行」的会话默认自动交回（需求 4.4），其余默认不交回。 */
    autoHandback?: boolean;
    approvalMode?: RuntimeApprovalMode;
    origin: "agent" | "user";
    brief?: DelegationBriefInput;
    /** 重派自哪一次委派（R23）。 */
    redoOf?: string;
    /** 附在第一条消息后面的话（重派时带上上次的问题）。 */
    extra?: string;
    /** 指定执行方用的模型与推理强度（7.1 D13）。 */
    model?: string;
    reasoningEffort?: string;
    /** 在哪个目录做（ADR-0030）。不给：主理 + 执行的会话里写代码的委派进独立目录，其余同目录。 */
    workspace?: "isolated" | "shared";
  }): Promise<DelegationDto> {
    const parent = this.deps.sessions.getById(input.parentSessionId);
    if (parent === null || parent.state === "deleted") throw new ApiError(404, "NOT_FOUND", (t) => t.session.notFound);
    // 子会话、评审会话、试做会话都不能委派（R2；试做各家各做一版，委派工具本来就不挂）。
    if (parent.kind !== "normal" || parent.relation === "delegate" || parent.relation === "review" || parent.relation === "trial") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.delegation.reply.notMain);
    }
    const problem = this.deps.agentProblem(input.agentId);
    if (problem !== null) throw new ApiError(400, "AGENT_NOT_READY", problem, { agentId: input.agentId });
    const task = input.task.trim();
    if (task === "") throw new ApiError(400, "VALIDATION_ERROR", (t) => t.delegation.reply.taskMissing);
    // 子权限不高于父（R3）：Agent 发起的委派直接继承父会话档位（不再由模型降权）；父会话若为手动只读且目标 Agent 不支持硬只读，回退 ask。
    const parentMode = sessionRuntimeApprovalMode(parent);
    const requestedMode = input.origin === "agent" ? undefined : input.approvalMode;
    const rawApprovalMode = requestedMode !== undefined && MODE_RANK[requestedMode] < MODE_RANK[parentMode] ? requestedMode : parentMode;
    const approvalMode: RuntimeApprovalMode =
      rawApprovalMode === "readonly" && findAgentDescriptor(input.agentId)?.readOnlyCapable === false ? "ask" : rawApprovalMode;
    const written = normalizeBrief(input.brief);
    // 派工那一刻这家 Agent 用的模型，与它的派工须知（适用所有项目的 + 适用本项目的）。
    const usual = this.deps.profiles?.modelKey(input.agentId) ?? null;
    // 指定了模型就按指定的记（做完后运行时报了实际的再改）。
    const chosenModel = typeof input.model === "string" && input.model.trim() !== "" ? input.model.trim() : null;
    const chosenEffort = typeof input.reasoningEffort === "string" && input.reasoningEffort.trim() !== "" ? input.reasoningEffort.trim() : null;
    const model = usual === null ? null : { ...usual, ...(chosenModel === null ? {} : { modelKey: chosenModel }), ...(chosenEffort === null ? {} : { effort: chosenEffort }) };
    // 试一次（需求 4.11）：主理 Agent 写了 trial，或用户在这类任务上点了「让它试一次」而它正好派了这类任务。
    const pendingTrial = input.origin === "agent" && written !== null && model !== null && (this.deps.profiles?.trialPending?.(input.agentId, model.modelKey, written.taskType) ?? false);
    const brief = written !== null && pendingTrial && written.trial !== true ? { ...written, trial: true } : written;
    const notice = model === null ? [] : (this.deps.profiles?.notices(input.agentId, model.modelKey, parent.projectId) ?? []);
    const record = this.deps.delegations.create({
      parentSessionId: parent.id,
      agentId: input.agentId,
      task,
      origin: input.origin,
      autoHandback: input.autoHandback ?? parent.workMode === "lead",
      brief,
      notice,
      modelKey: model?.modelKey ?? null,
      reasoningEffort: model?.effort ?? null,
      agentVersion: model?.version ?? null,
      redoOf: input.redoOf ?? null,
      now: this.now(),
    });
    this.emit(record);
    // 在哪个目录做：主理 + 执行的会话里，写代码的委派默认进独立目录（做完不会自己进发起会话的目录，采用才合回）；
    // 人自己 @ 的、单独做的会话里派的仍在同目录——没有主理 Agent 验收，改动就没人合回。
    // 试一次的那次一律进独立目录：主线主理 Agent 自己在发起目录里做着。
    const isolate =
      input.workspace === "isolated" || brief?.trial === true || (input.workspace === undefined && parent.workMode === "lead" && ISOLATED_TASK_TYPES.has(brief?.taskType ?? "other"));
    const workspace = await this.prepareWorkspace(record, parent, isolate);
    // 只落库、不另记一条卡片事件：紧接着派出去时的那一条会带上它。
    this.deps.delegations.update(record.id, { workspace }, this.now());
    let child: SessionDto;
    try {
      child = await this.deps.createChild({
        parent,
        agentId: input.agentId,
        approvalMode,
        locale: parent.locale,
        task,
        ...(chosenModel === null ? {} : { model: chosenModel }),
        ...(chosenEffort === null ? {} : { reasoningEffort: chosenEffort }),
        ...(workspace.mode === "isolated" && workspace.path !== null ? { workspacePath: workingDirectory(workspace)! } : {}),
      });
    } catch (error) {
      this.update(record.id, { status: "failed", error: this.reason(error, parent.locale), finishedAt: this.now() });
      // 子会话没建成：刚建的工作目录里什么都没有，收掉。
      await this.stow(this.require(record.id));
      throw error;
    }
    // 建子会话要几秒（取远程需求、打水位线），这期间可能已经被叫停：记下子会话，不再发任务。
    const afterCreate = this.deps.delegations.update(record.id, { childSessionId: child.id }, this.now());
    if (FINISHED.has(afterCreate.status)) return this.dto(afterCreate);
    // 子会话与发起会话同一语言（建子会话时按发起会话的语言）。
    return this.dispatch(
      record.id,
      child.id,
      [{ type: "text", text: firstMessage(parent.locale, task, input.files ?? [], brief, notice, input.extra ?? null, workspace.mode === "isolated") }],
      `delegation:${record.id}:start`,
      parent.locale,
      oneLine(task, 80),
      true,
    );
  }

  /**
   * 给这次委派准备干活的目录。要独立目录：从发起会话现在的样子建一个 git worktree（含没提交的改动），登记它的分支；
   * 发起目录不是 git 仓库、或没建成，按同目录做并记下原因（R3 的精神：不拒绝，少了对应的能力并说明）。
   */
  private async prepareWorkspace(record: DelegationRecord, parent: SessionRecord, isolate: boolean): Promise<DelegationWorkspaceRecord> {
    const shared = (note: string | null): DelegationWorkspaceRecord => ({ mode: "shared", root: null, path: null, subdir: null, branch: null, base: null, mergedTip: null, present: false, note });
    const workspaces = this.deps.workspaces;
    const mainDir = this.deps.workspaceRoot?.(parent.id) ?? null;
    if (!isolate || workspaces === undefined || mainDir === null) return shared(null);
    const text = messagesFor(parent.locale).acceptance.workspace;
    try {
      const code = /^[A-Za-z]+-\d+/u.exec(this.deps.recordContext?.(parent).requirementLabel ?? "")?.[0] ?? `d-${record.id.slice(0, 8)}`;
      const created = await workspaces.create({
        projectId: parent.projectId,
        mainDir,
        delegationId: record.id,
        branchPrefix: `suduo/${code}-${record.agentId}`,
        taken: new Set(this.deps.delegations.branchNames()),
      });
      if (created === null) return shared(text.notRepo);
      this.deps.delegations.registerBranch(
        { id: record.id, projectId: parent.projectId, root: created.root, path: created.path, branch: created.branch, base: created.base, agentId: record.agentId, task: oneLine(record.task, 200) },
        this.now(),
      );
      return { mode: "isolated", ...created, mergedTip: null, present: true, note: null };
    } catch (error) {
      this.log({ event: "suduo.delegation.workspace_failed", id: record.id, message: String(error) });
      return shared(text.createFailed(error instanceof Error ? error.message.split("\n")[0]! : String(error)));
    }
  }

  /** 把独立目录收起来：改动提交进它自己的分支，删工作目录；分支留着，没有东西丢（R21）。 */
  private async stow(record: DelegationRecord): Promise<DelegationRecord> {
    const workspace = record.workspace;
    if (workspace === null || workspace.mode !== "isolated" || !workspace.present || this.deps.workspaces === undefined) return record;
    let saved: { removed: boolean; nested: string[] };
    try {
      saved = await this.deps.workspaces.save(workspace, `SuDuo: ${oneLine(record.task, 60)}`);
    } catch (error) {
      // 没收成（比如目录被别的进程占着）：目录留着，不丢东西，下次再收。
      this.log({ event: "suduo.delegation.stow_failed", id: record.id, message: String(error) });
      return record;
    }
    if (!saved.removed) {
      // 目录里有嵌套的 git 仓库、里面有分支存不下的内容：删了就没了，目录留着并写明。设置里删它时照「会丢东西」提醒。
      if (saved.nested.length === 0) return record;
      this.log({ event: "suduo.delegation.stow_kept", id: record.id, nested: saved.nested });
      this.deps.delegations.updateBranch(record.id, { merged: false }, this.now());
      const locale = this.deps.sessions.getById(record.parentSessionId)?.locale ?? "zh-CN";
      const note = messagesFor(locale).acceptance.workspace.nestedKept(saved.nested.map((path) => projectRelative(path, workspace.subdir)));
      return this.deps.delegations.getById(record.id) === null ? record : this.update(record.id, { workspace: { ...workspace, note } });
    }
    this.deps.delegations.updateBranch(record.id, { state: "saved" }, this.now());
    const current = this.deps.delegations.getById(record.id);
    return current === null ? record : this.update(record.id, { workspace: { ...workspace, present: false } });
  }

  /** 又要它接着做（返工、补充消息）：工作目录收起来过就从分支建回来。分支被删了就没法接着做了。 */
  private async unstow(record: DelegationRecord): Promise<void> {
    const workspace = record.workspace;
    if (workspace === null || workspace.mode !== "isolated" || workspace.present || this.deps.workspaces === undefined) return;
    if (!(await this.deps.workspaces.restore(workspace))) throw new ApiError(404, "NOT_FOUND", (t) => t.acceptance.errors.workspaceGone);
    this.deps.delegations.updateBranch(record.id, { state: "active" }, this.now());
    this.update(record.id, { workspace: { ...workspace, present: true } });
  }

  /**
   * 把一条消息交给子会话：先记为运行中（排上队时子会话的 `turn.queued` 会改成排队中），发出去之后再看一眼——
   * 这期间被叫停了就把刚开的回合也停掉，不再改状态。
   */
  private async dispatch(id: string, childSessionId: string, content: MessageContent[], key: string, locale: Locale, label: string, first = false): Promise<DelegationDto> {
    const before = this.require(id);
    this.update(id, {
      status: "running",
      delivered: false,
      error: null,
      finishedAt: null,
      // 又要做一轮：之前的结论（采用、丢弃、接手）不再对着接下来的改动，等新的结论——委派记录里那一行留到再下结论时覆盖；
      // 「返工」是这一轮的起因，留到这一轮结束。上一轮的交回单也不算这一轮的。
      ...(before.verdict !== null && before.verdict !== "rework" ? NO_VERDICT : {}),
      ...(before.submission === null ? {} : { submission: null }),
    });
    this.watch(id, childSessionId);
    // 发出前就记下：排队、开始事件可能在发送返回前到达。
    const entry: Tracked = {
      clientTurnId: this.deps.clientTurnId(childSessionId, key),
      turnId: null,
      confirmed: false,
      openedTurnId: null,
      merging: this.deps.mergesIntoRunningTurn(childSessionId) && this.deps.scheduler.sessionRunning(childSessionId),
      queueItemId: null,
    };
    this.pending.set(id, [...(this.pending.get(id) ?? []), entry]);
    let accepted: Awaited<ReturnType<DelegationDependencies["messages"]["send"]>>;
    try {
      accepted = await this.deps.messages.send(childSessionId, { content }, key, {
        locale,
        source: "delegate",
        label,
        notice: { kind: "delegation_message", delegationId: id, first, label },
      });
    } catch (error) {
      const left = this.drop(id, [entry]);
      const current = this.require(id);
      if (FINISHED.has(current.status)) {
        if (left === 0) this.unwatch(id);
        return this.dto(current);
      }
      // 委派还有别的消息或后台子任务在做：状态不变，但要让调用方知道这条没发出去。
      if (left > 0 || this.childBackground.get(id) === true) throw error;
      this.unwatch(id);
      return this.dto(this.update(id, { status: "failed", error: this.reason(error, locale), finishedAt: this.now() }));
    }
    if (accepted.queued !== undefined && entry.queueItemId === null && entry.turnId === null) entry.queueItemId = accepted.queued.itemId;
    if (accepted.turnRef !== null) this.bind(id, entry, accepted.turnRef.turnId, false);
    const current = this.deps.delegations.getById(id);
    if (current === null) return this.dto(this.require(id));
    if (current.status === "cancelled") {
      // 发出去的这期间被叫停了：排着的撤掉，开起来的停掉（还在开的，开起来时由出队记录停）。
      if (await this.stopEntry(id, childSessionId, entry)) this.settle(id, [entry], { status: "cancelled", error: null });
      return this.dto(this.require(id));
    }
    if (accepted.queued !== undefined && current.status === "running" && this.allQueued(id)) return this.dto(this.update(id, { status: "queued" }));
    return this.dto(current);
  }

  /** 委派的消息都还在本机队列里（没有在跑的）：卡片才显示「排队中」。 */
  private allQueued(id: string): boolean {
    const list = this.pending.get(id) ?? [];
    return list.length > 0 && list.every((entry) => entry.queueItemId !== null);
  }

  /**
   * 认定这条消息属于哪个回合。证据强弱：子会话的 userMessage 条目（clientId = clientTurnId，Codex 并入进行中一轮时
   * 只有它可信，回执给的回合 ID 不会出现在账本里）> 发送回执 / 排队开起来的出队记录。认定后看看这个回合是不是已经开始或结束了。
   */
  private bind(id: string, entry: Tracked, turnId: string, confirmed: boolean): void {
    if (!confirmed) entry.openedTurnId = turnId;
    if (entry.confirmed && !confirmed) return;
    entry.turnId = turnId;
    entry.confirmed = entry.confirmed || confirmed;
    entry.queueItemId = null;
    const seen = this.unclaimed.get(id)?.get(turnId);
    if (seen === undefined) return;
    if (seen.ended !== null) this.turnEnded(id, turnId, seen.ended);
    else this.turnStarted(id, turnId);
  }

  /** 去掉几条（没发出、开不起来、回合结束）；返回还剩几条。 */
  private drop(id: string, entries: readonly Tracked[]): number {
    const list = (this.pending.get(id) ?? []).filter((entry) => !entries.includes(entry));
    this.pending.set(id, list);
    return list.length;
  }

  /** 这条消息开的回合是委派自己的（不是并入了用户在子会话里正在跑的那一轮）。 */
  private own(entry: Tracked): boolean {
    return entry.turnId !== null && entry.turnId === entry.openedTurnId;
  }

  /**
   * 叫停委派的一条消息：排着的出队，委派自己开的回合中断；并入了别人回合的（用户在子会话里自己的那一轮）不中断、
   * 只是不再等它——返回 true 表示这条可以直接去掉。
   */
  private async stopEntry(id: string, childSessionId: string, entry: Tracked): Promise<boolean> {
    if (entry.queueItemId !== null) {
      this.deps.scheduler.cancel(entry.queueItemId);
      return false;
    }
    if (entry.merging && !entry.confirmed) return true;
    if (this.own(entry)) {
      await this.stopTurn(id, childSessionId, entry.turnId!);
      return false;
    }
    return entry.turnId !== null;
  }

  get(id: string): DelegationDto {
    return this.dto(this.require(id));
  }

  listByParent(parentSessionId: string): DelegationDto[] {
    return this.deps.delegations.listByParent(parentSessionId).map((record) => this.dto(record));
  }

  /** 还没结束的委派的子会话（发起会话的审批坞一并列出它们等确认的卡片，标明来源）。 */
  activeChildren(parentSessionId: string): Array<{ childSessionId: string; origin: { sessionId: string; sessionTitle: string; agentName: string; delegationId: string; task: string } }> {
    return this.deps.delegations
      .listByParent(parentSessionId)
      .filter((record) => record.childSessionId !== null && !FINISHED.has(record.status))
      .map((record) => ({
        childSessionId: record.childSessionId!,
        origin: {
          sessionId: record.childSessionId!,
          sessionTitle: this.deps.sessions.getById(record.childSessionId!)?.title ?? "",
          agentName: this.deps.agentName(record.agentId),
          delegationId: record.id,
          task: oneLine(record.task, 80),
        },
      }));
  }

  /** 子会话顶部条（主理与执行 4.15）：这个会话是哪次委派的子会话、谁派的；不是子会话为 null。 */
  delegatedBy(childSessionId: string): DelegatedByDto | null {
    const record = this.deps.delegations.getByChild(childSessionId);
    if (record === null) return null;
    const parent = this.deps.sessions.getById(record.parentSessionId);
    return {
      delegation: this.dto(record),
      parent: parent === null || parent.state === "deleted" ? null : { id: parent.id, title: parent.title, agentName: this.deps.agentName(parent.agentId) },
    };
  }

  /** 发起会话里的委派（工具只能操作自己发起的）。 */
  ownedBy(parentSessionId: string, id: string): DelegationRecord | null {
    const record = this.deps.delegations.getById(id);
    return record !== null && record.parentSessionId === parentSessionId ? record : null;
  }

  /**
   * 等结果：做完了立即返回（并记为已交给发起会话）；没做完就等到做完、到点或调用方走了。
   * 到点返回时带进度，发起 Agent 可以再等。
   */
  async wait(id: string, maxMs: number, signal?: AbortSignal): Promise<{ delegation: DelegationDto; finished: boolean }> {
    let record = this.require(id);
    if (!FINISHED.has(record.status)) {
      const parentSessionId = record.parentSessionId;
      await new Promise<void>((resolve) => {
        const waiters = this.waiters.get(id) ?? new Set<() => void>();
        this.waiters.set(id, waiters);
        // 发起回合停了（「只停这一轮」、出错）：Agent 已经不在等了，别把结果交给一个没人收的请求。
        // 本机调度在全局监听里注销回合，排在会话监听之后，所以等这一轮事件分发完再看。
        const unsubscribe = this.deps.broker.subscribe(parentSessionId, (event) => {
          if (event.type !== "turn.completed" && event.type !== "turn.interrupted") return;
          queueMicrotask(() => {
            if (!this.deps.scheduler.sessionRunning(parentSessionId)) done();
          });
        });
        const done = () => {
          clearTimeout(timer);
          unsubscribe();
          signal?.removeEventListener("abort", done);
          waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, Math.max(0, maxMs));
        signal?.addEventListener("abort", done, { once: true });
        waiters.add(done);
      });
      record = this.require(id);
    }
    const finished = FINISHED.has(record.status);
    // 只有发起回合还在跑、请求也还在时才算交到了发起 Agent 手上；否则留给自动交回或卡片上的「让原 Agent 继续」。
    const parentWaiting = signal?.aborted !== true && this.deps.scheduler.sessionRunning(record.parentSessionId);
    if (finished && !record.delivered && parentWaiting) {
      record = this.update(id, { delivered: true });
      this.remindVerdictLater(record);
    }
    return { delegation: this.dto(record), finished };
  }

  /** 给子会话补一条消息（下一轮），委派回到运行中。 */
  async send(id: string, message: string): Promise<DelegationDto> {
    const record = this.require(id);
    const child = record.childSessionId === null ? null : this.deps.sessions.getById(record.childSessionId);
    if (child === null || child.state === "deleted") throw new ApiError(404, "NOT_FOUND", (t) => t.delegation.reply.childGone);
    const parent = this.deps.sessions.getById(record.parentSessionId);
    await this.unstow(record);
    return this.dispatch(
      record.id,
      child.id,
      [{ type: "text", text: message }],
      `delegation:${record.id}:send:${randomUUID()}`,
      parent?.locale ?? child.locale,
      oneLine(record.task, 80),
    );
  }

  /** 取消：排队中的出队，运行中的中断子回合；记为已取消（发起者会收到「已取消」）。 */
  async cancel(id: string): Promise<DelegationDto> {
    const record = this.require(id);
    if (FINISHED.has(record.status)) return this.dto(record);
    const updated = this.update(id, { status: "cancelled", finishedAt: this.now() });
    // 只撤 / 停委派自己的消息；还在开、回合 ID 没对上的，对上时再停（`bind` → `turnStarted`）；
    // 并入了用户在子会话里那一轮的不中断用户的回合，直接不再等。
    if (record.childSessionId !== null) {
      const hadBackground = this.childBackground.get(id) === true;
      const pendingEntries = [...(this.pending.get(id) ?? [])];
      const detached: Tracked[] = [];
      for (const entry of pendingEntries) if (await this.stopEntry(id, record.childSessionId, entry)) detached.push(entry);
      if (hadBackground) {
        await this.deps.interrupt(record.childSessionId, "").catch(() => undefined);
      }
      if (detached.length > 0) this.settle(id, detached, { status: "cancelled", error: null });
      else if (pendingEntries.length === 0 && hadBackground) this.finish(id, "cancelled", null);
    }
    this.resolveWaiters(id);
    return this.dto(updated);
  }

  private async stopTurn(id: string, childSessionId: string, turnId: string): Promise<void> {
    await this.deps.interrupt(childSessionId, turnId).catch((error: unknown) => this.log({ event: "suduo.delegation.interrupt_failed", id, message: String(error) }));
  }

  /** 停止级联（需求 4.11）：发起会话停下时把它还没结束的委派一并取消。 */
  async cancelAllForParent(parentSessionId: string): Promise<DelegationDto[]> {
    const results: DelegationDto[] = [];
    for (const record of this.deps.delegations.listByParent(parentSessionId)) {
      if (!FINISHED.has(record.status)) results.push(await this.cancel(record.id));
    }
    return results;
  }

  /** 子会话要被删了：还没做完的委派先取消（不然删掉的会话还在跑）。 */
  async beforeSessionsDeleted(sessionIds: string[]): Promise<void> {
    for (const sessionId of sessionIds) {
      const record = this.deps.delegations.getByChild(sessionId);
      if (record === null) continue;
      if (!FINISHED.has(record.status)) await this.cancel(record.id);
      // 子会话要被删了：它的独立目录收进分支，不然目录没人收。改动都在分支上，主理 Agent 之后照样能下结论、合回。
      await this.stow(this.require(record.id));
    }
    // 发起会话要被删了（它的委派随之删除）：它们的独立目录收进分支，分支留着（需求 4.17，不为此多问一句）。
    for (const sessionId of sessionIds) {
      for (const record of this.deps.delegations.listByParent(sessionId)) {
        if (!FINISHED.has(record.status)) await this.cancel(record.id);
        await this.stow(this.require(record.id));
      }
    }
  }

  /** 子会话删了：发起会话的委派卡片改显示「子会话已删除」，结果摘要照留。 */
  afterSessionsDeleted(sessionIds: string[]): void {
    for (const sessionId of sessionIds) {
      const record = this.deps.delegations.getByChild(sessionId);
      if (record !== null) this.emit(record);
    }
  }

  /** 让原 Agent 继续：把结果作为一条消息交给发起会话（开新一轮，经本机调度）。 */
  async handback(id: string): Promise<DelegationDto> {
    const record = this.require(id);
    // 还在做（比如刚发回去返工）：没有结果可交，等它做完。
    if (!FINISHED.has(record.status)) return this.dto(record);
    const parent = this.deps.sessions.getById(record.parentSessionId);
    if (parent === null || parent.state === "deleted") throw new ApiError(404, "NOT_FOUND", (t) => t.session.notFound);
    const t = messagesFor(parent.locale);
    const text = t.delegation.handback(
      this.deps.agentName(record.agentId),
      oneLine(record.task, 80),
      t.delegation.reply.status[record.status] ?? record.status,
      this.resultText(record, t),
      record.childSessionId,
      // 做完了、还没有结论：请发起 Agent 验收（主理与执行 4.4）。
      record.status === "completed" && record.verdict === null ? t.acceptance.handbackVerdict : null,
    );
    // 先记为已交回再发：发消息时会顺带提醒「还有没交回的委派结果」（见 pendingResults），别把正在交的这个也算进去。
    const delivered = this.update(id, { delivered: true });
    const label = oneLine(record.task, 80);
    try {
      await this.deps.messages.send(
        parent.id,
        { content: [{ type: "text", text }] },
        `delegation:${record.id}:handback:${String(record.updatedAt)}`,
        { locale: parent.locale, source: "user", label, notice: { kind: "delegation_result", delegationId: record.id, label } },
      );
    } catch (error) {
      this.update(id, { delivered: false });
      throw error;
    }
    this.remindVerdictLater(delivered);
    return this.dto(delivered);
  }

  /**
   * 结果交到发起 Agent 手上了。它这一轮正常结束时还没下结论，SuDuo 自动再请它下一次——只一次，不叫人（7.1 D11）。
   * 只管开了自动交回的委派（主理 + 执行的会话默认开）；人停掉的回合不自动再开。
   */
  private remindVerdictLater(record: DelegationRecord): void {
    if (!record.autoHandback || record.status !== "completed" || record.verdict !== null) return;
    const round = `${record.id}:${String(record.finishedAt)}`;
    if (this.reminders.has(round)) return;
    this.reminders.add(round);
    const unsubscribe = this.deps.broker.subscribe(record.parentSessionId, (event) => {
      if (event.type !== "turn.completed" && event.type !== "turn.interrupted") return;
      unsubscribe();
      const status = objectOf(objectOf(event.payload)["turn"])["status"];
      if (event.type === "turn.interrupted" || status === "interrupted" || status === "failed") return;
      // 等这一轮的事件分发完（调度器注销回合排在会话监听之后）再看。
      setTimeout(() => {
        const current = this.deps.delegations.getById(record.id);
        if (current === null || current.verdict !== null || current.status !== "completed" || current.finishedAt !== record.finishedAt) return;
        // 它请了评审、评审还没做完：它在等评审，不催。评审结果交回后它那一轮结束时再看一次。
        if (this.reviewPending(current.id)) {
          this.reminders.delete(round);
          this.remindVerdictLater(current);
          return;
        }
        // 会话又在跑了（人接着说话了，或评审结果刚交回来）：不插进去，等这一轮结束再看。真发出去的仍然只有一次。
        if (this.deps.scheduler.sessionRunning(current.parentSessionId)) {
          this.reminders.delete(round);
          this.remindVerdictLater(current);
          return;
        }
        const parent = this.deps.sessions.getById(current.parentSessionId);
        if (parent === null || parent.state !== "active") return;
        const t = messagesFor(parent.locale);
        const label = oneLine(current.task, 80);
        const text = t.acceptance.verdictReminder(this.deps.agentName(current.agentId), label, current.id);
        void this.deps.messages
          .send(parent.id, { content: [{ type: "text", text }] }, `delegation:${current.id}:remind:${String(current.finishedAt)}`, {
            locale: parent.locale,
            source: "user",
            label,
            notice: { kind: "verdict_reminder", delegationId: current.id, label },
          })
          .catch((error: unknown) => this.log({ event: "suduo.delegation.remind_failed", id: current.id, message: String(error) }));
      }, 0);
    });
  }

  /**
   * 发起会话里还没交到发起 Agent 手上的委派结果（开了自动交回、却没交成的：本机服务重启打断的、交回消息没发出去的）。
   * 人下一次在这个会话里说话时，SuDuo 在给 Agent 的输入后面顺带提一句，由它自己取结果、决定重试、重派还是接手——
   * 不为此自动开一轮，也不叫人（7.1 D12）。`delivered()` 在回合开起来之后调。
   */
  pendingResults(parentSessionId: string, locale: Locale): { text: string; delivered(): void } | null {
    const pending = this.deps.delegations
      .listByParent(parentSessionId)
      .filter((record) => record.autoHandback && !record.delivered && FINISHED.has(record.status) && record.status !== "cancelled")
      .slice(-5);
    if (pending.length === 0) return null;
    const t = messagesFor(locale);
    const lines = pending.map((record) =>
      t.acceptance.pendingResultLine(record.id, this.deps.agentName(record.agentId), oneLine(record.task, 60), t.delegation.reply.status[record.status] ?? record.status),
    );
    return {
      text: [t.acceptance.pendingResultsHeader, ...lines, t.acceptance.pendingResultsHint].join("\n"),
      delivered: () => {
        for (const record of pending) {
          const current = this.deps.delegations.getById(record.id);
          if (current !== null && !current.delivered && current.finishedAt === record.finishedAt) this.update(record.id, { delivered: true });
        }
      },
    };
  }

  /** 发起会话派出去的全部委派（`suduo_delegate_list`，7.1 D13）：新的在后。 */
  listForLead(parentSessionId: string): DelegationRecord[] {
    return this.deps.delegations.listByParent(parentSessionId);
  }

  /**
   * 子会话交回（`suduo_delegate_submit`，需求 4.2）：存到它所属的委派上，可以交多次（后一次覆盖）。
   * 委派已经做完时再交（补交回单）也收，并重新量一次。
   */
  submit(childSessionId: string, submission: Omit<DelegationSubmissionDto, "submittedAt">): DelegationDto | null {
    const record = this.deps.delegations.getByChild(childSessionId);
    if (record === null) return null;
    const stored = { ...submission, submittedAt: this.now() };
    const finished = FINISHED.has(record.status);
    // 做完之后补交的：核实结果里「有没有结构化交回」跟着改。独立目录的改动要异步量（git），这里只改这一项。
    const facts = !finished ? undefined : isolated(record) ? (record.facts === null ? null : { ...record.facts, structuredSubmission: true }) : this.measure({ ...record, submission: stored });
    return this.dto(this.update(record.id, { submission: stored, ...(facts === undefined ? {} : { facts }) }));
  }

  /**
   * 下验收结论（需求 4.4，技术设计 4.4）。主理 Agent 经工具（by = agent）、人经本机接口（by = user，盖过 Agent 的，R6）。
   * - 返工：问题清单发回同一个子会话，轮数加一，委派回到运行中。
   * - 其余三种只是记录（同目录的委派没有东西可合回）；还在跑的先停掉再记。
   * - 人采用时，还没被返工处理过的问题记为「采用时未改」。
   * 每次下结论写一行委派记录（R9）。结论可以再下，后一次覆盖。
   */
  async verdict(
    id: string,
    input: {
      verdict: DelegationVerdict;
      issues?: ReadonlyArray<DelegationIssueInput | Record<string, unknown>>;
      note?: string | null;
      by: "agent" | "user";
      /** 采用、接手时要不要把独立目录里的改动合回（默认合）；主理 Agent 自己搬过来了就传 false。 */
      merge?: boolean;
    },
  ): Promise<DelegationDto> {
    if (!(DELEGATION_VERDICTS as readonly string[]).includes(input.verdict)) throw new ApiError(400, "VALIDATION_ERROR", (t) => t.acceptance.reply.verdictInvalid);
    let record = this.require(id);
    if (!FINISHED.has(record.status) && input.verdict !== "rework") {
      // 还在跑：先把它停下再记（人不想等了）。返工不用停——问题清单排在进行中的那一轮后面，同补充消息（ADR-0004：不拒绝）。
      await this.cancel(id);
      record = this.require(id);
    }
    const issues: DelegationIssueDto[] = [];
    for (const raw of (input.issues ?? []).slice(0, MAX_ISSUES)) {
      const issue = issueFrom(raw, { round: record.reworkRounds, by: input.by, phase: "verdict" });
      if (issue === null) throw new ApiError(400, "VALIDATION_ERROR", (t) => t.acceptance.reply.issueInvalid);
      issues.push(issue);
    }
    const note = typeof input.note === "string" && input.note.trim() !== "" ? input.note.trim().slice(0, 2000) : null;
    const child = record.childSessionId === null ? null : this.deps.sessions.getById(record.childSessionId);
    if (input.verdict === "rework") {
      if (child === null || child.state === "deleted") throw new ApiError(404, "NOT_FOUND", (t) => t.acceptance.errors.reworkChildGone);
      if (issues.length === 0 && note === null) throw new ApiError(400, "VALIDATION_ERROR", (t) => t.acceptance.reply.reworkNeedsIssues);
    }
    // 人采用：之前提了、还没返工处理过的问题记为「采用时未改」。
    const earlier = record.issues.map((issue) => (input.verdict === "adopt" && input.by === "user" && issue.phase === "verdict" && !issue.addressed ? { ...issue, phase: "unresolved" as const } : issue));
    // 结论下在现在的改动上：先按现在的样子重新量一次（人可能在子会话里直接又说过话）。
    const facts = await this.measureNow(record);
    let updated = this.update(id, {
      facts,
      ...this.actualModel(record),
      verdict: input.verdict,
      verdictBy: input.by,
      verdictAt: this.now(),
      verdictNote: note,
      issues: [...earlier, ...issues],
      reworkRounds: record.reworkRounds + (input.verdict === "rework" ? 1 : 0),
    });
    this.writeRecord(updated);
    if (input.verdict !== "rework" || child === null) {
      // 独立目录：采用、接手 → 合回；丢弃 → 不收。合完（或不收）把目录收进分支。
      if (isolated(updated)) updated = await this.settleWorkspace(updated, input);
      return this.dto(updated);
    }
    const text = messagesFor(child.locale).acceptance;
    const parent = this.deps.sessions.getById(updated.parentSessionId);
    await this.unstow(updated);
    return this.dispatch(
      id,
      child.id,
      // 之前提了、还没返工处理过的问题一起发（人改成返工时，主理 Agent 列的那些也要让它看到）；「派工单没写清」是主理方的，不发。
      [{ type: "text", text: text.rework(updated.reworkRounds, [...earlier.filter((issue) => !issue.addressed && issue.category !== "brief_unclear"), ...issues].map((issue) => issueLine(issue, child.locale)), note) }],
      `delegation:${id}:rework:${String(updated.reworkRounds)}:${randomUUID()}`,
      parent?.locale ?? child.locale,
      oneLine(updated.task, 80),
    );
  }

  /**
   * 重新派（需求 4.17，R23）：一次新的委派，从主目录现在的样子开始，标「重派自」。默认沿用原派工单、附上上次的问题。
   */
  async redo(id: string, input: { agentId?: string; reuseBrief?: boolean; attachIssues?: boolean; note?: string | null }): Promise<DelegationDto> {
    const record = this.require(id);
    const parent = this.deps.sessions.getById(record.parentSessionId);
    const locale = parent?.locale ?? "zh-CN";
    const text = messagesFor(locale).acceptance;
    const note = typeof input.note === "string" && input.note.trim() !== "" ? input.note.trim().slice(0, 2000) : null;
    const issues = input.attachIssues === false ? [] : record.issues.filter((issue) => issue.category !== "brief_unclear");
    const extra = [
      ...(issues.length === 0 ? [] : [text.redoIssues, ...issues.map((issue) => `- ${issueLine(issue, locale)}`)]),
      ...(note === null ? [] : [note]),
    ];
    return this.start({
      parentSessionId: record.parentSessionId,
      agentId: input.agentId ?? record.agentId,
      task: record.task,
      autoHandback: record.autoHandback,
      origin: "user",
      ...(input.reuseBrief === false || record.brief === null ? {} : { brief: record.brief }),
      redoOf: record.id,
      ...(extra.length === 0 ? {} : { extra: extra.join("\n") }),
    });
  }

  /** 卡片上的「让它补交回单」「让它接着做」：往子会话发一条内置的话（按子会话的语言）。 */
  async nudge(id: string, kind: "submit" | "continue"): Promise<DelegationDto> {
    const record = this.require(id);
    const child = record.childSessionId === null ? null : this.deps.sessions.getById(record.childSessionId);
    if (child === null || child.state === "deleted") throw new ApiError(404, "NOT_FOUND", (t) => t.delegation.reply.childGone);
    const text = messagesFor(child.locale).acceptance;
    return this.send(id, kind === "submit" ? text.askSubmit : text.continueWork);
  }

  /**
   * 验收面板（需求 4.15）：逐文件的 diff、标记与挂在这个文件上的问题。
   * 同目录：diff 取运行时上报的（同一文件多次改动按先后接起来）；独立目录：取 git 的（起点到现在）。
   */
  async changes(id: string): Promise<DelegationChangesDto> {
    const record = this.require(id);
    const facts = (await this.measureNow(record)) ?? record.facts;
    if (facts === null) return { files: [] };
    const root = record.childSessionId === null ? null : (this.deps.workspaceRoot?.(record.childSessionId) ?? null);
    const diffs = new Map<string, string>();
    if (isolated(record) && this.deps.workspaces !== undefined) {
      for (const [path, diff] of await this.deps.workspaces.diffs(record.workspace!).catch(() => new Map<string, string>())) diffs.set(path, diff);
    } else if (record.childSessionId !== null && this.deps.sessions.getById(record.childSessionId) !== null) {
      const joined = new Map<string, string[]>();
      for (const file of this.deps.rounds(record.childSessionId).flatMap((round) => round.files)) {
        if (file.path === "") continue;
        const path = projectPath(file.path, root);
        joined.set(path, [...(joined.get(path) ?? []), file.diff]);
      }
      for (const [path, parts] of joined) diffs.set(path, parts.join("\n"));
    }
    return {
      files: facts.files.map((file) => ({
        ...file,
        diff: diffs.get(file.path) ?? "",
        issues: record.issues.filter((issue) => issue.file !== null && projectPath(issue.file, root) === file.path),
      })),
    };
  }

  /**
   * 子会话的「改动」面板：它的工作目录收进分支之后没有目录可比了（照常比会把所有文件都算成「已删除」），
   * 改按 git 给——起点到分支。不是这种情况返回 null，照常比目录。
   */
  async stowedChanges(childSessionId: string): Promise<{ items: Array<{ path: string; kind: "created" | "modified" | "deleted"; size: null; additions: number; deletions: number }>; additions: number; deletions: number } | null> {
    const workspace = this.stowedWorkspace(childSessionId);
    if (workspace === null) return null;
    const files = await this.deps.workspaces!.changes(workspace);
    const items = files.map((file) => ({ path: file.path, kind: PANEL_KIND[file.kind], size: null, additions: file.additions ?? 0, deletions: file.deletions ?? 0 }));
    return { items, additions: items.reduce((sum, item) => sum + item.additions, 0), deletions: items.reduce((sum, item) => sum + item.deletions, 0) };
  }

  /** 同上，单个文件的前后内容。二进制文件不给内容。 */
  async stowedDiff(childSessionId: string, path: string): Promise<{ path: string; kind: "created" | "modified" | "deleted"; before: string; after: string; truncated: boolean } | null> {
    const workspace = this.stowedWorkspace(childSessionId);
    if (workspace === null) return null;
    const versions = await this.deps.workspaces!.versions(workspace, path);
    if (versions === null || (versions.before === null && versions.after === null)) throw new ApiError(404, "NOT_FOUND", (t) => t.workspace.files.diffNotFound);
    const binary = [versions.before, versions.after].some((text) => text !== null && text.includes("\0"));
    return {
      path,
      kind: versions.before === null ? "created" : versions.after === null ? "deleted" : "modified",
      before: binary ? "" : (versions.before ?? ""),
      after: binary ? "" : (versions.after ?? ""),
      truncated: binary,
    };
  }

  private stowedWorkspace(childSessionId: string): DelegationWorkspaceRecord | null {
    const record = this.deps.delegations.getByChild(childSessionId);
    if (record === null || !isolated(record) || this.deps.workspaces === undefined) return null;
    const workspace = record.workspace!;
    return workspace.present || (workspace.path !== null && existsSync(workspace.path)) ? null : workspace;
  }

  /** 给主理 Agent 读的改动（`suduo_delegate_diff`）：逐文件的统一 diff，可以只要一个文件；太长就截断并说明。 */
  async diffText(id: string, file: string | null, t: ServerMessages): Promise<string> {
    const a = t.acceptance.reply;
    const changes = await this.changes(id);
    const files = file === null ? changes.files : changes.files.filter((item) => item.path === file || item.path.endsWith(`/${file}`));
    if (files.length === 0) return file === null ? a.noFiles : a.diffNoSuchFile(file);
    const lines: string[] = [];
    let used = 0;
    let skipped = 0;
    for (const item of files) {
      const header = a.diffFile(item.path, t.delegation.reply.fileKind[item.kind] ?? item.kind, item.additions, item.deletions, item.outOfScope);
      const body = item.diff.trim() === "" ? a.diffNoContent : item.diff.trimEnd();
      if (used + header.length + body.length > DIFF_TEXT_LIMIT && lines.length > 0) {
        skipped += 1;
        continue;
      }
      lines.push(header, body.length > DIFF_TEXT_LIMIT ? `${body.slice(0, DIFF_TEXT_LIMIT)}\n${a.diffCut}` : body, "");
      used += header.length + Math.min(body.length, DIFF_TEXT_LIMIT);
    }
    if (skipped > 0) lines.push(a.diffSkipped(skipped));
    return lines.join("\n").trimEnd();
  }

  /**
   * 撤回一次合回（人在委派卡上点的）：把那次的补丁反向应用，只撤这次合回，不碰之后别的改动。
   * 之后又改过同一处、撤不干净时一个文件都不动，告诉人是哪些文件。
   */
  async revertMerge(id: string): Promise<DelegationDto> {
    const record = this.require(id);
    const merge = record.merge;
    const workspace = record.workspace;
    if (merge === null || merge.state !== "merged" || merge.patchPath === null || workspace === null || workspace.root === null || this.deps.workspaces === undefined) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.acceptance.errors.nothingToRevert);
    }
    const reverted = await this.deps.workspaces.revert(workspace.root, merge.patchPath);
    if (!reverted.ok) throw new ApiError(400, "VALIDATION_ERROR", (t) => t.acceptance.errors.revertConflict(reverted.conflicts));
    this.deps.delegations.updateBranch(id, { merged: false }, this.now());
    return this.dto(this.update(id, { merge: { ...merge, state: "reverted", at: this.now() }, workspace: { ...workspace, mergedTip: merge.previousTip } }));
  }

  /** SuDuo 为委派建的分支（设置里统一看，R22）：没合回的改动都在这里。 */
  branches(): DelegationBranchDto[] {
    return this.deps.delegations.listBranches().map((branch) => ({
      id: branch.id,
      projectId: branch.projectId,
      projectName: this.deps.projectName?.(branch.projectId) ?? null,
      branch: branch.branch,
      agentId: branch.agentId,
      agentName: this.deps.agentName(branch.agentId),
      task: branch.task,
      merged: branch.merged,
      active: branch.state === "active" && this.inUse(branch.id),
      createdAt: branch.createdAt,
      updatedAt: branch.updatedAt,
    }));
  }

  /** 这次委派的工作目录还在用：委派还在、还没做完（排队、运行中）。做完了一直没人下结论的不算——不然它的目录永远清不掉。 */
  private inUse(id: string): boolean {
    const record = this.deps.delegations.getById(id);
    return record !== null && !FINISHED.has(record.status);
  }

  /**
   * 删分支（人在设置里勾选并确认过的，R7：没合回的改动会丢）。还在跑的不删——删了它正在干的活就没了。
   * 做完了还没收起来的（一直没人下结论），连同工作目录一起删。删不掉的（git 报错）记日志、留着。
   */
  async deleteBranches(ids: readonly string[]): Promise<DelegationBranchDto[]> {
    const workspaces = this.deps.workspaces;
    for (const id of ids) {
      const branch = this.deps.delegations.getBranch(id);
      if (branch === null || branch.state === "deleted" || workspaces === undefined || (branch.state === "active" && this.inUse(id))) continue;
      try {
        await workspaces.deleteBranch(branch);
        this.deps.delegations.updateBranch(id, { state: "deleted" }, this.now());
        // 委派还在：它不再有分支了（之后看改动、接着做、合回都会说明分支已经清掉）。
        const record = this.deps.delegations.getById(id);
        if (record !== null && record.workspace !== null) this.update(id, { workspace: { ...record.workspace, present: false, branch: null } });
      } catch (error) {
        this.log({ event: "suduo.delegation.branch_delete_failed", id, message: String(error) });
      }
    }
    return this.branches();
  }

  /**
   * 下了采用、丢弃、接手之后处置独立目录（需求 4.5，7.1 D7–D9）：
   * - 采用、接手：把改动合回发起会话的目录，算主理 Agent 自己的一次写入——自动档、完全访问档直接合；询问档、只读档不自动合，
   *   留下补丁由它用平常改文件的方式应用（照常问人）。人自己点的采用直接合。合回前按项目的设置存检查点。
   * - 对不上：发起会话的目录不动，记下是哪些文件，交给主理 Agent 处理；目录先留着。
   * - 丢弃，或合完了：把目录收进分支。
   */
  private async settleWorkspace(record: DelegationRecord, input: { verdict: DelegationVerdict; by: "agent" | "user"; merge?: boolean }): Promise<DelegationRecord> {
    // 同一个委派一个一个处置：人点采用的同时主理 Agent 也下了结论时，后一次看到的是前一次合完之后的样子，不会把同一段再合一遍。
    const previous = this.settling.get(record.id) ?? Promise.resolve();
    const run = previous.then(() => this.settleNow(this.deps.delegations.getById(record.id) ?? record, input));
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.settling.set(record.id, tail);
    try {
      return await run;
    } finally {
      if (this.settling.get(record.id) === tail) this.settling.delete(record.id);
    }
  }

  private async settleNow(record: DelegationRecord, input: { verdict: DelegationVerdict; by: "agent" | "user"; merge?: boolean }): Promise<DelegationRecord> {
    const workspaces = this.deps.workspaces;
    const workspace = record.workspace;
    if (workspaces === undefined || workspace === null) return record;
    let current = record;
    if (input.verdict === "adopt" || input.verdict === "takeover") {
      const parent = this.deps.sessions.getById(record.parentSessionId);
      const mode = parent === null ? "readonly" : sessionRuntimeApprovalMode(parent);
      const apply = input.merge !== false && (input.by === "user" || mode === "auto" || mode === "full");
      try {
        if (apply && parent !== null) await this.deps.checkpointBeforeMerge?.(parent).catch((error: unknown) => this.log({ event: "suduo.delegation.checkpoint_failed", id: record.id, message: String(error) }));
        const outcome = await workspaces.merge(workspace, record.id, { apply });
        // 已经合回过、这次没有新的改动（重复下了一次采用）：上一次合回的记录原样留着——它那份补丁还要用来撤回。
        const nothingNew = outcome !== null && outcome.ok && outcome.files === 0 && workspace.mergedTip !== null && record.merge?.state === "merged";
        if (outcome !== null && !nothingNew) {
          const merge: DelegationMergeRecord = {
            state: !apply ? "manual" : outcome.ok ? "merged" : "conflict",
            at: this.now(),
            files: outcome.files,
            conflicts: outcome.ok ? [] : outcome.conflicts,
            message: outcome.ok ? null : oneLine(outcome.message, 400),
            patchPath: outcome.patchPath,
            previousTip: workspace.mergedTip,
            ...(!outcome.ok && outcome.partial ? { partial: true } : {}),
          };
          const merged = merge.state === "merged";
          if (merged) this.deps.delegations.updateBranch(record.id, { merged: true }, this.now());
          current = this.update(record.id, { merge, ...(merged ? { workspace: { ...workspace, mergedTip: outcome.tip } } : {}) });
        }
      } catch (error) {
        this.log({ event: "suduo.delegation.merge_failed", id: record.id, message: String(error) });
        current = this.update(record.id, {
          merge: { state: "conflict", at: this.now(), files: 0, conflicts: [], message: oneLine(error instanceof Error ? error.message : String(error), 400), patchPath: null, previousTip: workspace.mergedTip },
        });
      }
      // 对不上：目录留着，主理 Agent 还要看、还可能让它重做。
      if (current.merge?.state === "conflict") return current;
    }
    return this.stow(current);
  }

  /** 按子会话现在的回合量一次核实结果；子会话没了（删了）就沿用上次量的。 */
  private measure(record: DelegationRecord): DelegationFactsDto | null {
    if (record.childSessionId === null || this.deps.sessions.getById(record.childSessionId) === null) return record.facts;
    const parent = this.deps.sessions.getById(record.parentSessionId);
    const a = messagesFor(parent?.locale ?? "zh-CN").acceptance.reply;
    return measureFacts({
      brief: record.brief,
      rounds: this.deps.rounds(record.childSessionId),
      submission: record.submission,
      workspaceRoot: this.deps.workspaceRoot?.(record.childSessionId) ?? null,
      text: { claimedPassed: a.claimedPassed, allDoneButFailed: a.allDoneButFailed },
    });
  }

  /**
   * 子会话实际用的模型（需求 4.6）：派工时记的是估计的（那时子会话还没开），运行时报过就改成它报的，
   * 委派记录与画像按这个算。
   */
  private actualModel(record: DelegationRecord): { modelKey?: string; reasoningEffort?: string | null } {
    const observed = record.childSessionId === null ? null : (this.deps.profiles?.observedModel?.(record.childSessionId) ?? null);
    return observed === null ? {} : { modelKey: observed.modelKey, reasoningEffort: observed.effort ?? record.reasoningEffort };
  }

  /**
   * 量核实结果。独立目录：改了哪些文件按 git 量（起点到现在的样子），不靠运行时上报——子会话用 shell 直接改的也算得进来。
   * 同目录：按运行时上报的。量不了（目录、分支都没了）就沿用上次量的。
   */
  private async measureNow(record: DelegationRecord): Promise<DelegationFactsDto | null> {
    if (!isolated(record) || this.deps.workspaces === undefined) return this.measure(record);
    let files: Array<{ path: string; kind: "add" | "delete" | "update"; additions: number; deletions: number }>;
    try {
      files = (await this.deps.workspaces.changes(record.workspace!)).map((file) => ({ path: file.path, kind: file.kind, additions: file.additions ?? 0, deletions: file.deletions ?? 0 }));
    } catch (error) {
      this.log({ event: "suduo.delegation.measure_failed", id: record.id, message: String(error) });
      return record.facts;
    }
    const parent = this.deps.sessions.getById(record.parentSessionId);
    const a = messagesFor(parent?.locale ?? "zh-CN").acceptance.reply;
    const child = record.childSessionId === null ? null : this.deps.sessions.getById(record.childSessionId);
    const facts = measureFacts({
      brief: record.brief,
      rounds: child === null ? [] : this.deps.rounds(child.id),
      submission: record.submission,
      workspaceRoot: null,
      files,
      text: { claimedPassed: a.claimedPassed, allDoneButFailed: a.allDoneButFailed },
    });
    // 被忽略的文件、嵌套仓库里的文件不在改动里、不会合回：告诉主理 Agent，要留哪样由它在下结论前搬过来。
    const left = await this.deps.workspaces.leftovers(record.workspace!).catch(() => null);
    return left === null ? facts : { ...facts, left: { dir: left.dir, ignored: left.ignored.slice(0, LEFT_LIMIT), nested: left.nested.slice(0, LEFT_LIMIT) } };
  }

  /** 下结论时写一行委派记录（需求 4.6，R9）：SuDuo 直接写，不经 AI。 */
  private writeRecord(record: DelegationRecord): void {
    if (this.deps.profiles === undefined || record.verdict === null || record.verdictBy === null) return;
    const parent = this.deps.sessions.getById(record.parentSessionId);
    const context = parent === null ? null : (this.deps.recordContext?.(parent) ?? null);
    this.deps.profiles.writeRecord({
      id: record.id,
      agentId: record.agentId,
      modelKey: record.modelKey ?? this.deps.profiles.modelKey(record.agentId).modelKey,
      reasoningEffort: record.reasoningEffort,
      agentVersion: record.agentVersion,
      projectId: parent?.projectId ?? null,
      projectName: context?.projectName ?? null,
      requirementLabel: context?.requirementLabel ?? null,
      sessionTitle: parent?.title ?? null,
      task: oneLine(record.task, 200),
      taskType: record.brief?.taskType ?? "other",
      dirMode: isolated(record) ? "worktree" : "shared",
      verdict: record.verdict,
      verdictBy: record.verdictBy,
      reworkRounds: record.reworkRounds,
      issues: record.issues,
      facts: factsSummary(record.facts),
      durationMs: record.finishedAt === null ? null : Math.max(0, record.finishedAt - record.createdAt),
      additions: record.facts?.additions ?? record.result?.additions ?? 0,
      deletions: record.facts?.deletions ?? record.result?.deletions ?? 0,
      redoOf: record.redoOf,
      createdAt: record.createdAt,
      decidedAt: record.verdictAt ?? this.now(),
    },
      { trial: record.brief?.trial === true, humanJoined: this.humanJoined(record) > 0 },
    );
  }

  /** 子会话里人自己发过几条消息（成员栏二期 R8）；子会话没了或没接时为 0。 */
  private humanJoined(record: DelegationRecord): number {
    if (record.childSessionId === null) return 0;
    return this.deps.humanMessages?.(record.childSessionId) ?? 0;
  }

  /** 核实结果的几行（SuDuo 量的）：改了哪些文件、超没超范围、依赖、核实命令、自述对不上的。没量过为空。 */
  private factsLines(record: DelegationRecord, t: ServerMessages): string[] {
    const r = t.delegation.reply;
    const a = t.acceptance.reply;
    const facts = record.facts;
    if (facts === null) return [];
    const apart = isolated(record);
    const lines: string[] = [];
    lines.push(apart ? a.factsHeaderGit : a.factsHeader);
    lines.push(facts.files.length === 0 ? a.noFiles : a.files(facts.files.length, facts.additions, facts.deletions));
    for (const file of facts.files.slice(0, 30)) lines.push(r.fileLine(file.path, r.fileKind[file.kind] ?? file.kind));
    if (!facts.scopeChecked) lines.push(a.scopeUnchecked);
    else lines.push(facts.outOfScope === 0 ? a.inScope : a.outOfScope(facts.files.filter((file) => file.outOfScope).map((file) => file.path)));
    const dependency = facts.files.filter((file) => file.dependency).map((file) => file.path);
    if (dependency.length > 0) lines.push(a.dependency(dependency));
    const left = apart && record.workspace?.present === true ? facts.left : undefined;
    if (left !== undefined && left.ignored.length > 0) lines.push(a.ignoredLeft(left.dir, left.ignored));
    if (left !== undefined && left.nested.length > 0) lines.push(a.nestedLeft(left.dir, left.nested));
    if (facts.commands.length === 0) lines.push(a.noCommands);
    for (const command of facts.commands) {
      const result =
        command.result === "passed"
          ? a.commandResult.passed
          : command.result === "failed"
            ? a.commandResult.failed(command.exitCode)
            : command.result === "unclear"
              ? a.commandResult.unclear
              : a.commandResult.notSeen;
      lines.push(a.command(command.command, result));
    }
    for (const mismatch of facts.mismatches) lines.push(a.mismatch(mismatch));
    return lines;
  }

  /**
   * 给评审者的材料（需求 4.14）：这次委派的任务、派工单、核实结果与改动。不是这个会话派的、或还没做完的为 null。
   */
  async reviewMaterial(parentSessionId: string, id: string, locale: Locale): Promise<string | null> {
    const record = this.deps.delegations.getById(id);
    if (record === null || record.parentSessionId !== parentSessionId || !FINISHED.has(record.status)) return null;
    const t = messagesFor(locale);
    const b = t.acceptance.brief;
    const m = t.acceptance.reviewMaterial;
    const sections: string[] = [m.header(this.deps.agentName(record.agentId), record.id), [m.task, record.task].join("\n")];
    const bullets = (heading: string, items: readonly string[]) => {
      if (items.length > 0) sections.push([heading, ...items.map((item) => `- ${item}`)].join("\n"));
    };
    const brief = record.brief;
    if (brief !== null) {
      if (brief.taskType !== "other") sections.push(b.taskType(t.acceptance.taskType[brief.taskType] ?? brief.taskType));
      bullets(b.scope, brief.scope);
      bullets(b.notDo, brief.notDo);
      if (brief.acceptance.length > 0) sections.push([b.acceptance, ...brief.acceptance.map((item, index) => `${index + 1}. ${item}`)].join("\n"));
      bullets(b.verify, brief.verify);
      bullets(b.references, brief.references);
    }
    // 重新量一次（独立目录按 git），再给改动。
    const facts = (await this.measureNow(record)) ?? record.facts;
    const measured = this.factsLines({ ...record, facts }, t);
    if (measured.length > 0) sections.push(measured.join("\n"));
    sections.push([m.changes, await this.diffText(id, null, t)].join("\n"));
    if (record.childSessionId !== null && this.deps.sessions.getById(record.childSessionId) !== null) sections.push(m.process(record.childSessionId));
    return sections.join("\n\n");
  }

  /** 指向这次委派的评审有变化：刷新委派卡。 */
  reviewChanged(id: string): void {
    const record = this.deps.delegations.getById(id);
    if (record !== null) this.emit(record);
  }

  /** 委派卡上的评审状态（没有评审就不带这个字段）。 */
  private reviewsDto(id: string): { reviews?: DelegationReviewDto[] } {
    const reviews = this.deps.reviews?.listByDelegation(id) ?? [];
    if (reviews.length === 0) return {};
    const rank: Record<string, number> = { high: 3, medium: 2, low: 1, info: 0 };
    return {
      reviews: reviews.map((review) => ({
        id: review.id,
        agentName: review.agentName,
        status: review.status,
        findings: review.findings.length,
        highest: review.findings.reduce<DelegationReviewDto["highest"]>((top, finding) => (top === null || (rank[finding.severity] ?? 0) > (rank[top] ?? 0) ? finding.severity : top), null),
      })),
    };
  }

  /** 这次委派有没有评审还在进行（排队、评审中）。 */
  private reviewPending(id: string): boolean {
    return (this.deps.reviews?.listByDelegation(id) ?? []).some((review) => review.status === "queued" || review.status === "running");
  }

  /**
   * 工具回包与交回消息里的结果正文（按发起会话的语言）。顺序（R2）：核实结果（SuDuo 量的）→ 交回单（自述）→ 最终回答。
   * 做完了还没有结论时末尾请发起 Agent 下结论；返工满 2 轮提示考虑接手（R16，只提示）。
   */
  resultText(record: DelegationRecord, t: ServerMessages): string {
    const r = t.delegation.reply;
    const a = t.acceptance.reply;
    const lines: string[] = [];
    if (record.error !== null) lines.push(r.error(record.error));
    // 人在子会话里插过话（成员栏二期 R8）：只告知，放在最前，主理验收时据此区分。
    const joined = this.humanJoined(record);
    if (joined > 0) lines.push(r.humanJoined(joined), "");
    // 人已经下了结论：写在最前，发起 Agent 以它为准（R6）。
    if (record.verdict !== null && record.verdictBy === "user") lines.push(a.userVerdict(t.acceptance.verdict[record.verdict] ?? record.verdict, record.verdictNote), "");
    const apart = isolated(record);
    if (apart && record.merge === null) lines.push(a.isolatedNote(record.workspace?.branch ?? ""), "");
    if (!apart && record.workspace?.note) lines.push(a.sharedNote(record.workspace.note), "");
    lines.push(...this.factsLines(record, t));
    const result = record.result;
    if (result !== null) {
      lines.push("", a.submissionHeader);
      const submission = record.submission;
      if (submission === null) lines.push(a.noSubmission);
      else {
        if (submission.summary !== "") lines.push(submission.summary);
        const acceptance = record.brief?.acceptance ?? [];
        if (acceptance.length === 0 && submission.criteria.length === 0) lines.push(a.noCriteria);
        const answered = new Set<number>();
        for (const item of submission.criteria) {
          answered.add(item.index);
          lines.push(a.criterion(item.index, a.criterionStatus[item.status] ?? item.status, acceptance[item.index - 1] ?? null, item.evidence));
        }
        acceptance.forEach((text, index) => {
          if (!answered.has(index + 1)) lines.push(a.unanswered(index + 1, text));
        });
        const list = (heading: string, items: readonly string[]) => {
          if (items.length > 0) lines.push(heading, ...items.map((item) => `- ${item}`));
        };
        list(a.notDone, submission.notDone);
        list(a.deviations, submission.deviations);
        list(a.assumptions, submission.assumptions);
      }
      lines.push("", r.finalMessage, result.finalMessage ?? r.noFinalMessage);
    }
    if (record.status === "completed" && record.verdict === null) {
      lines.push("", a.verdictHint);
      if (record.reworkRounds >= 2) lines.push(a.reworkHint(record.reworkRounds));
    }
    return lines.join("\n");
  }

  /** 没做完时的进度说明（等待到点时给发起 Agent）。 */
  progressText(record: DelegationRecord, t: ServerMessages): string {
    const r = t.delegation.reply;
    const lines: string[] = [];
    if (record.childSessionId !== null) {
      const position = this.deps.scheduler.queuePosition(record.childSessionId);
      if (record.status === "queued" && position !== null) lines.push(r.queuePosition(position));
      const round = this.deps.rounds(record.childSessionId).at(-1);
      if (round !== undefined) {
        const steps = round.commands.length + round.tools.length + round.files.length;
        const last = round.files.at(-1)?.path ?? round.commands.at(-1)?.command ?? round.tools.at(-1)?.name ?? null;
        lines.push(r.progress(steps, last === null ? null : oneLine(last, 80)));
      }
      const pending = this.deps.approvals.countPendingBySession(record.childSessionId);
      if (pending > 0) lines.push(r.pendingApprovals(pending));
    }
    lines.push(r.stillRunning);
    return lines.join("\n");
  }

  dto(record: DelegationRecord): DelegationDto {
    const child = record.childSessionId === null ? null : this.deps.sessions.getById(record.childSessionId);
    return {
      id: record.id,
      parentSessionId: record.parentSessionId,
      childSessionId: child === null || child.state === "deleted" ? null : record.childSessionId,
      childTitle: child?.title ?? null,
      agentId: record.agentId,
      agentName: this.deps.agentName(record.agentId),
      task: record.task,
      origin: record.origin,
      status: record.status,
      autoHandback: record.autoHandback,
      delivered: record.delivered,
      pendingApprovals: record.childSessionId === null || FINISHED.has(record.status) ? 0 : this.deps.approvals.countPendingBySession(record.childSessionId),
      stalled: this.stallOf(record),
      result: record.result,
      error: record.error,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      finishedAt: record.finishedAt,
      brief: record.brief,
      notice: record.notice,
      modelKey: record.modelKey,
      submission: record.submission,
      facts: record.facts,
      verdict: record.verdict,
      verdictBy: record.verdictBy,
      verdictAt: record.verdictAt,
      verdictNote: record.verdictNote,
      issues: record.issues,
      reworkRounds: record.reworkRounds,
      redoOf: record.redoOf,
      workspace: record.workspace === null ? null : { mode: record.workspace.mode, branch: record.workspace.branch, present: record.workspace.present, note: record.workspace.note },
      merge:
        record.merge === null
          ? null
          : { state: record.merge.state, at: record.merge.at, files: record.merge.files, conflicts: record.merge.conflicts, message: record.merge.message, ...(record.merge.partial === true ? { partial: true } : {}) },
      ...this.reviewsDto(record.id),
    };
  }

  /** 跟着子会话的回合：开始 → 运行中；结束 → 结果与交回；审批变化 → 刷新卡片。委派的消息都处理完就不再跟。 */
  private watch(id: string, childSessionId: string): void {
    if (this.watching.has(id)) return;
    const unsubscribe = this.deps.broker.subscribe(childSessionId, (event) => this.onChildEvent(id, event));
    this.watching.set(id, unsubscribe);
  }

  private unwatch(id: string): void {
    this.watching.get(id)?.();
    this.watching.delete(id);
    this.stalls.forget(id);
    this.pending.delete(id);
    this.unclaimed.delete(id);
    this.outcomes.delete(id);
    this.childBackground.delete(id);
  }

  /**
   * 只认委派自己发的消息（`pending`）以及子会话内部后台任务唤醒的延续回合（`trigger: "agent"`）：用户在子会话里直接接着聊
   * （需求 4.3）的回合不改委派的状态与结果，也不触发交回。委派的消息与子会话内部后台任务全部结束才算做完。
   * 停止子回合（卡片、运行面板、子会话页）记为已取消；叫停时还在开的回合，开起来就停掉。
   */
  private onChildEvent(id: string, event: EventEnvelope<string, JsonValue>): void {
    this.stalls.touch(id);
    const record = this.deps.delegations.getById(id);
    const list = this.pending.get(id) ?? [];
    const waitingBackground = this.childBackground.get(id) === true;
    if (record === null || (list.length === 0 && !waitingBackground)) return;
    const payload = objectOf(event.payload);
    const clientTurnId = typeof payload["clientTurnId"] === "string" ? payload["clientTurnId"] : null;
    const turnId = event.turnRef?.turnId ?? null;
    const byClient = clientTurnId === null ? undefined : list.find((entry) => entry.clientTurnId === clientTurnId);
    switch (event.type) {
      case "runtime.warning": {
        if (payload["code"] === "agent-background-tasks-ended") {
          const message = typeof payload["message"] === "string" ? payload["message"] : null;
          const outcomes = [...(this.outcomes.get(id) ?? []), { status: "failed" as const, error: message, authoritative: true }];
          this.outcomes.set(id, outcomes);
          if (!this.childBackground.get(id) && (this.pending.get(id) ?? []).length === 0) {
            this.finalizeOutcomes(id);
          }
        }
        return;
      }
      case "background.tasks-updated": {
        const tasks = Array.isArray(payload["tasks"]) ? payload["tasks"] : [];
        const open = tasks.length > 0 || payload["awaitingFollowup"] === true;
        this.childBackground.set(id, open);
        if (!open && waitingBackground && event.source === "suduo:api") {
          const outcomes = [...(this.outcomes.get(id) ?? []), { status: "cancelled" as const, error: null, authoritative: true }];
          this.outcomes.set(id, outcomes);
        }
        if (!open && (this.pending.get(id) ?? []).length === 0 && (this.outcomes.get(id) ?? []).length > 0) {
          this.finalizeOutcomes(id);
        }
        return;
      }
      case "turn.queued":
        if (byClient === undefined) return;
        if (typeof payload["queueItemId"] === "string" && byClient.turnId === null) byClient.queueItemId = payload["queueItemId"];
        if (record.status === "running" && this.allQueued(id)) this.update(id, { status: "queued" });
        return;
      case "turn.dequeued": {
        if (byClient === undefined) return;
        // 排上的那条开起来了：记下回合 ID（这时会话里没有别的回合在跑，开的是新回合）。
        if (payload["reason"] === "started") {
          if (typeof payload["turnId"] === "string") {
            this.bind(id, byClient, payload["turnId"], false);
            this.turnStarted(id, payload["turnId"]);
          }
          return;
        }
        this.settle(id, [byClient], { status: "cancelled", error: null });
        return;
      }
      case "turn.start-failed": {
        if (byClient === undefined) return;
        const error = objectOf(payload["error"])["message"];
        this.settle(id, [byClient], { status: "failed", error: typeof error === "string" ? error : null });
        return;
      }
      case "item.started":
      case "item.completed": {
        // 归属证据：这条消息被哪一轮收下（Codex 并入进行中的一轮时不会开新回合）。
        const item = objectOf(payload["item"]);
        if (turnId === null || typeof item["type"] !== "string" || !/^usermessage$/iu.test(item["type"])) return;
        const mine = list.find((entry) => entry.clientTurnId === item["clientId"]);
        if (mine !== undefined) this.bind(id, mine, turnId, true);
        return;
      }
      case "turn.started": {
        if (turnId === null) return;
        const turn = objectOf(payload["turn"]);
        if (turn["trigger"] === "agent" && !list.some((entry) => entry.turnId === turnId)) {
          const wakeupEntry: Tracked = {
            clientTurnId: `agent:${turnId}`,
            turnId,
            confirmed: true,
            openedTurnId: turnId,
            merging: false,
            queueItemId: null,
            wakeup: true,
          };
          this.pending.set(id, [...list, wakeupEntry]);
          this.turnStarted(id, turnId);
          return;
        }
        if (list.some((entry) => entry.turnId === turnId)) this.turnStarted(id, turnId);
        else this.remember(id, turnId, null);
        return;
      }
      case "approval.requested":
      case "approval.resolved":
        if (!FINISHED.has(record.status)) this.emit(record);
        return;
      case "turn.completed":
      case "turn.interrupted": {
        if (turnId === null) return;
        const turn = objectOf(payload["turn"]);
        const status = turn["status"];
        const error = objectOf(turn["error"])["message"];
        const outcome =
          event.type === "turn.interrupted" || status === "interrupted"
            ? { status: "cancelled" as const, error: null }
            : { status: status === "failed" ? ("failed" as const) : ("completed" as const), error: typeof error === "string" ? error : null };
        if (list.some((entry) => entry.turnId === turnId)) this.turnEnded(id, turnId, outcome);
        else this.remember(id, turnId, outcome);
        // 兜底：并入了进行中一轮、却一直没等到证据的（那一轮被停掉时 Codex 会丢掉还没取的输入、不再记条目），
        // 子会话空下来后按这一轮的结局一起收掉，免得委派永远停在运行中。
        const childSessionId = event.sessionId;
        queueMicrotask(() => this.sweepMerged(id, childSessionId, outcome));
        return;
      }
      default:
        return;
    }
  }

  /** 委派的回合开始了：叫停过就停掉它（只停委派自己开的），排队中的改为运行中。 */
  private turnStarted(id: string, turnId: string): void {
    const record = this.deps.delegations.getById(id);
    if (record === null) return;
    const mine = (this.pending.get(id) ?? []).some((entry) => entry.turnId === turnId && this.own(entry));
    if (record.status === "cancelled") {
      if (mine) void this.stopTurn(id, record.childSessionId ?? "", turnId);
    } else if (record.status === "queued") this.update(id, { status: "running" });
  }

  /** 委派的回合结束了：属于它的条目一并去掉（并入同一轮的几条一起结束）。 */
  private turnEnded(id: string, turnId: string, outcome: Outcome): void {
    const ended = (this.pending.get(id) ?? []).filter((entry) => entry.turnId === turnId);
    if (ended.length > 0) this.settle(id, ended, outcome);
  }

  private sweepMerged(id: string, childSessionId: string, outcome: Outcome): void {
    if (this.deps.scheduler.sessionRunning(childSessionId)) return;
    const orphans = (this.pending.get(id) ?? []).filter((entry) => entry.merging && !entry.confirmed);
    if (orphans.length > 0) this.settle(id, orphans, outcome);
  }

  /** 这几条结束了：记下结局；委派的消息与子会话内部后台任务都结束了就汇总——有做完的算做完，否则有失败的算失败，否则已取消。 */
  private settle(id: string, entries: readonly Tracked[], outcome: Outcome): void {
    const isWakeupAbort = entries.some((entry) => entry.wakeup === true) && outcome.status !== "completed";
    const recorded: Outcome = isWakeupAbort ? { ...outcome, authoritative: true } : outcome;
    const outcomes = [...(this.outcomes.get(id) ?? []), recorded];
    this.outcomes.set(id, outcomes);
    if (this.drop(id, entries) > 0) return;
    if (this.childBackground.get(id) === true) return;
    this.finalizeOutcomes(id);
  }

  private finalizeOutcomes(id: string): void {
    const outcomes = this.outcomes.get(id) ?? [];
    const authoritative = [...outcomes].reverse().find((item) => item.authoritative === true);
    if (authoritative !== undefined) {
      this.finish(id, authoritative.status, authoritative.error);
      return;
    }
    const completed = outcomes.find((item) => item.status === "completed");
    const failed = [...outcomes].reverse().find((item) => item.status === "failed");
    const final = completed ?? failed ?? { status: "cancelled" as const, error: null };
    this.finish(id, final.status, final.error);
  }

  /** 还没对上的回合先记着（最多 50 个），回执或证据来了再认。 */
  private remember(id: string, turnId: string, ended: Outcome | null): void {
    const seen = this.unclaimed.get(id) ?? new Map<string, { ended: Outcome | null }>();
    seen.set(turnId, { ended: ended ?? seen.get(turnId)?.ended ?? null });
    if (seen.size > 50) seen.delete(seen.keys().next().value!);
    this.unclaimed.set(id, seen);
  }

  private finish(id: string, status: DelegationStatus, error: string | null): void {
    this.unwatch(id);
    const record = this.require(id);
    if (!isolated(record)) {
      this.complete(id, status, error, this.measure(record));
      return;
    }
    // 独立目录：改动按 git 量，是异步的。量完再收尾（等结果的发起 Agent 拿到的就是量好的）；这期间又派出了新一轮就不收了。
    void this.measureNow(record)
      .catch(() => record.facts)
      .then((facts) => {
        if (this.watching.has(id)) return;
        this.complete(id, status, error, facts);
      })
      .catch((failure: unknown) => this.log({ event: "suduo.delegation.finish_failed", id, message: String(failure) }));
  }

  /** 这一轮结束了：记下结果与核实结果，叫醒等着的发起 Agent，安排交回。 */
  private complete(id: string, status: DelegationStatus, error: string | null, facts: DelegationFactsDto | null): void {
    const record = this.deps.delegations.getById(id);
    if (record === null) return;
    // 已取消的不再改回别的状态（中断事件晚到）。
    const finalStatus = record.status === "cancelled" ? "cancelled" : status;
    const result = record.childSessionId === null ? null : this.assemble(record.childSessionId);
    const updated = this.update(id, {
      status: finalStatus,
      result,
      error,
      finishedAt: this.now(),
      delivered: false,
      facts,
      ...this.actualModel(record),
      // 返工这一轮结束了：「返工」这个结论收掉，等新的。这一轮进行中下的结论（人先停下它再记的采用、丢弃、接手）留着——
      // 它们是对着停下来时的样子下的；更早的结论在派出这一轮时已经清过（见 dispatch）。
      ...(record.verdict === "rework" ? NO_VERDICT : {}),
      // 返工做完了，上一轮发回去的问题才算处理过（之后没再提就当改了）；被取消、失败的不算。
      issues: finalStatus === "completed" ? record.issues.map((issue) => (issue.round < record.reworkRounds && !issue.addressed ? { ...issue, addressed: true } : issue)) : record.issues,
    });
    this.resolveWaiters(id);
    if (finalStatus === "cancelled") return;
    this.deliverLater(updated);
  }

  /** 没人在等：勾了自动交回就在发起会话空下来时交回；没勾就等用户在卡片上点。 */
  private deliverLater(record: DelegationRecord): void {
    if (!record.autoHandback) return;
    const deliver = () => {
      const current = this.deps.delegations.getById(record.id);
      // 这期间又发回去做了一轮（返工、补充消息）：这一轮的结果不交了，等新一轮做完再交。
      if (current === null || current.delivered || !FINISHED.has(current.status) || current.finishedAt !== record.finishedAt) return;
      void this.handback(record.id).catch((error: unknown) => this.log({ event: "suduo.delegation.handback_failed", id: record.id, message: String(error) }));
    };
    // 交给等待中的发起 Agent 后 delivered 会变真；等事件循环走一轮再看。
    setTimeout(() => {
      if (!this.deps.scheduler.sessionRunning(record.parentSessionId)) {
        deliver();
        return;
      }
      const unsubscribe = this.deps.broker.subscribe(record.parentSessionId, (event) => {
        if (event.type !== "turn.completed" && event.type !== "turn.interrupted") return;
        unsubscribe();
        setTimeout(deliver, 0);
      });
    }, 0);
  }

  private assemble(childSessionId: string): DelegationResultDto {
    const rounds = this.deps.rounds(childSessionId);
    const answer = [...rounds].reverse().find((round) => round.answer !== null)?.answer ?? null;
    let additions = 0;
    let deletions = 0;
    for (const file of rounds.flatMap((round) => round.files)) {
      const counted = countDiff(file.diff, file.kind);
      additions += counted.additions;
      deletions += counted.deletions;
    }
    return {
      finalMessage: answer,
      changedFiles: [...changedPaths(rounds)].map(([path, kind]) => ({ path, kind })),
      additions,
      deletions,
    };
  }

  private resolveWaiters(id: string): void {
    for (const waiter of [...(this.waiters.get(id) ?? [])]) waiter();
  }

  private update(id: string, patch: Parameters<DelegationRepository["update"]>[1]): DelegationRecord {
    const record = this.deps.delegations.update(id, patch, this.now());
    this.emit(record);
    return record;
  }

  /** 发起会话的时间线上记一条：委派卡片取同一委派最新的一条。 */
  private emit(record: DelegationRecord): void {
    const binding = this.deps.threads.getPrimary(record.parentSessionId);
    if (binding === null || binding === undefined) return;
    const dto = this.dto(record);
    // 卡片显示的卡住与否以这一条为准（定时检查据此判断变没变，不重复写同样的事件）。
    this.stalls.changed(record.id, dto.stalled);
    this.deps.ledger.append({
      sessionId: record.parentSessionId,
      sessionThreadId: binding.id,
      event: {
        source: "suduo:delegation",
        type: "delegation.updated",
        payload: dto as unknown as JsonValue,
        threadRef: binding.threadRef,
        turnRef: null,
        ts: this.now(),
      },
    });
  }

  private require(id: string): DelegationRecord {
    const record = this.deps.delegations.getById(id);
    if (record === null) throw new ApiError(404, "NOT_FOUND", (t) => t.delegation.reply.notFound(id));
    return record;
  }

  private reason(error: unknown, locale: Locale): string {
    if (error instanceof ApiError) return error.render(messagesFor(locale));
    return error instanceof Error ? error.message : String(error);
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private log(line: Record<string, unknown>): void {
    (this.deps.log ?? ((value) => console.info(JSON.stringify(value))))(line);
  }
}

/** 时间线、队列里的一行说明。 */
export function oneLine(text: string, max: number): string {
  const flat = Array.from(text.replace(/\s+/gu, " ").trim());
  return flat.length <= max ? flat.join("") : `${flat.slice(0, max).join("")}…`;
}

function objectOf(value: JsonValue | undefined): Record<string, JsonValue> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, JsonValue>) : {};
}

/** 派工单：没给的字段为空，任务类型缺省「其他」；每项去空白、去空、限长。 */
export function normalizeBrief(input: DelegationBriefInput | undefined): DelegationBriefDto | null {
  if (input === undefined) return null;
  const list = (value: unknown, max: number): string[] =>
    Array.isArray(value)
      ? value
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim().slice(0, 1000))
          .filter((item) => item !== "")
          .slice(0, max)
      : [];
  const brief: DelegationBriefDto = {
    taskType: isTaskType(input.taskType) ? input.taskType : "other",
    scope: list(input.scope, 50),
    notDo: list(input.notDo, 30),
    acceptance: list(input.acceptance, 30),
    verify: list(input.verify, 10),
    references: list(input.references, 30),
    ...(input.trial === true ? { trial: true } : {}),
  };
  const empty = brief.trial !== true && brief.taskType === "other" && brief.scope.length + brief.notDo.length + brief.acceptance.length + brief.verify.length + brief.references.length === 0;
  return empty ? null : brief;
}

/**
 * 交给子会话的第一条消息（技术设计 4.1）：任务说明 → 派工单各段 → 「来自 SuDuo 的派工须知」→ 交回要求。
 * 没有派工单、也没有派工须知时与原来一样，只有任务说明与相关文件。
 */
function firstMessage(
  locale: Locale,
  task: string,
  files: readonly string[],
  brief: DelegationBriefDto | null,
  notice: readonly string[],
  extra: string | null,
  apart = false,
): string {
  const t = messagesFor(locale);
  const b = t.acceptance.brief;
  const sections: string[] = [t.delegation.firstMessage(task, files)];
  const bullets = (heading: string, items: readonly string[]) => {
    if (items.length > 0) sections.push([heading, ...items.map((item) => `- ${item}`)].join("\n"));
  };
  if (brief !== null) {
    if (brief.taskType !== "other") sections.push(b.taskType(t.acceptance.taskType[brief.taskType] ?? brief.taskType));
    if (brief.taskType === "investigate" || brief.taskType === "review") sections.push(b.readOnlyTask);
    bullets(b.scope, brief.scope);
    bullets(b.notDo, brief.notDo);
    if (brief.acceptance.length > 0) sections.push([b.acceptance, ...brief.acceptance.map((item, index) => `${index + 1}. ${item}`)].join("\n"));
    bullets(b.verify, brief.verify);
    bullets(b.references, brief.references);
  }
  if (extra !== null && extra !== "") sections.push(extra);
  if (apart) sections.push(b.isolated);
  bullets(b.notice, notice);
  if (brief !== null || notice.length > 0 || apart) sections.push(brief !== null && brief.acceptance.length > 0 ? b.submit : b.submitNoCriteria);
  return sections.join("\n\n");
}

/** 发回子会话、附进重派的一条问题。 */
function issueLine(issue: DelegationIssueDto, locale: Locale): string {
  const t = messagesFor(locale).acceptance;
  const where = issue.file === null ? null : issue.line === null ? issue.file : `${issue.file}:${issue.line}`;
  return t.issueLine(t.category[issue.category] ?? issue.category, where, issue.problem, issue.suggestion);
}

/** 这次委派是在独立工作目录里做的。 */
function isolated(record: DelegationRecord): boolean {
  return record.workspace !== null && record.workspace.mode === "isolated";
}
