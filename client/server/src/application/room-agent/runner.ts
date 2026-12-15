import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import type {
  CreateSessionRequest,
  EventEnvelope,
  InterruptRequest,
  JsonValue,
  LarkConnectionDto,
  LarkRecordDto,
  LarkRoomTaskNoticeDto,
  Locale,
  MessageRoomSourceDto,
  SendMessageAccepted,
  SendMessageRequest,
  SessionDto,
} from "@suduo/client-contracts";
import {
  ROOM_SSE_EVENT_NAME,
  agentRunProgressFallback,
  agentRunReasonFallback,
  type AgentDto,
  type AgentRunContextCode,
  type AgentRunContextFields,
  type AgentRunProgressCode,
  type AgentRunProgressParamMap,
  type AgentRunProgressRequest,
  type AgentRunReason,
  type AgentRunSummaryDto,
  type AgentRunTextParams,
  type FinishAgentRunRequest,
  type RoomDto,
  type RoomEventDto,
  type RoomMessageDto,
} from "@suduo/cloud-contracts";
import type { EventRecord, EventRepository } from "../../infrastructure/db/repositories/event-repository.js";
import type { ProjectRepository } from "../../infrastructure/db/repositories/project-repository.js";
import type {
  RoomSessionShareRecord,
  RoomSessionShareRepository,
} from "../../infrastructure/db/repositories/room-session-share-repository.js";
import type { RoomSessionThreadRepository } from "../../infrastructure/db/repositories/room-session-thread-repository.js";
import type {
  RoomTaskSessionRecord,
  RoomTaskSessionRepository,
} from "../../infrastructure/db/repositories/room-task-session-repository.js";
import type { SessionKind, SessionRepository } from "../../infrastructure/db/repositories/session-repository.js";
import type { WorkspaceMappingRepository } from "../../infrastructure/db/repositories/workspace-mapping-repository.js";
import type { RequirementsRemoteClient } from "../../infrastructure/requirements-v2/remote-client.js";
import { messagesFor, type ServerMessages } from "../../i18n/messages/index.js";
import { errorTextOf, renderText, type ErrorText } from "../api-error.js";
import type { RemoteEventsSignal } from "../remote-events-hub.js";
import { SchedulerCancelledError } from "../scheduler/turn-scheduler.js";
import { toolFormat } from "../session-tools/format.js";
import type { ExternalToolTarget } from "../session-tools/lark-tools.js";
import type { RoomExternalSetup, RoomSetupInput, ThreadSetup } from "../session-tools/session-context.js";
import { ApiError } from "../api-error.js";
import { buildRoomTurnInput, buildSessionRoomInput, rebuiltTopicSection, roomTaskTitle } from "./context.js";
import {
  RunProgressTracker,
  compactRunEvents,
  describeTurnFailure,
  summaryOf,
  withoutNul,
} from "./progress.js";

/**
 * 房间任务接收器（技术设计 4.2）：在所有者本机执行派给本机 Agent 的 @ 任务。
 *
 * 任务来源：上游推送的 `room.run`（agent = 本机 Agent）+ 登记 / 重连 / 每分钟定时拉 `GET /v2/agent-runs`；
 * 按远程的排队顺序取。不同话题的任务同时执行（用户 2026-10-23：不限同时运行的数量）；同一话题（同一家 Agent、
 * 同一讨论、同一串回复，对应同一个任务会话）一次一个，前一个结束再开下一个——同时开会重复建会话、回合输入也接不上。
 *
 * 执行：start（started=false 跳过）→ 找 / 建房间任务会话（一个话题一个 Codex 线程，只读 + 联网 + 不审批）→
 * 发回合输入 → 每 3 秒回写进度 → 回合结束回写回答与执行过程。收到 stopRequested 就中断本回合。
 *
 * 进度与原因只回写 code + 参数（文字列是英文兜底），房间里的人各按自己的语言看（中英双语技术设计 §4.3）；
 * 替 Agent 写进房间的固定文字（无文字回答的占位、回答超长的省略说明、执行过程的截断后缀）与原因里的报错原文
 * 按所有者的界面语言写。
 *
 * 每次同步都对一遍远程「执行中」的任务，任务不会卡在执行中 / 排队中：
 * - 本机正在跑的：顺带拿到停止请求（推送丢了也不至于等到判定卡死）；
 * - 本进程开始过、结果没回写成功的：重发结果；
 * - 不是本进程开始的：本机服务重启前中断的，标失败（执行中断）。
 * 开始失败（远程暂不可用）的任务仍是排队中，按退避安排下一次同步再取。
 */

export type RoomRunnerRemote = Pick<
  RequirementsRemoteClient,
  | "listAgentRuns"
  | "startAgentRun"
  | "getRoom"
  | "getProject"
  | "getRequirement"
  | "listRoomMessages"
  | "progressAgentRun"
  | "completeAgentRun"
  | "finishAgentRun"
>;

export interface RoomAgentRunnerDependencies {
  remote: RoomRunnerRemote;
  /** 本机登记了的 Agent（Codex 加上共享过的其他家，多 Agent S6）。 */
  presence: { currentAgents(): AgentDto[]; agentById(agentId: string): AgentDto | null };
  /**
   * 这一种 Agent 能不能在讨论里执行（配置表：接上了、做得到只读、没停用；ADR-0009 只读红线）。不能时返回原因，
   * 任务以「没能在本机开始执行」收尾。登记时已把关，这里是执行前的最后一道（配置表或设置之后可能改了）。
   */
  agentProblem?(kind: string): ErrorText | null;
  hub: { subscribe(listener: (signal: RemoteEventsSignal) => void): () => void };
  mappings: Pick<WorkspaceMappingRepository, "getByRemoteProjectId">;
  projects: Pick<ProjectRepository, "getById">;
  roomTasks: Pick<RoomTaskSessionRepository, "get" | "upsert" | "recordTrigger">;
  sessionRecords: Pick<SessionRepository, "getById">;
  sessions: {
    create(
      projectId: string,
      input: CreateSessionRequest,
      setup: ThreadSetup,
      options: { kind?: SessionKind; locale: Locale },
    ): Promise<SessionDto>;
  };
  messages: {
    send(
      sessionId: string,
      input: SendMessageRequest,
      idempotencyKey: string,
      options?: {
        source?: "room";
        label?: string;
        waitForTurn?: boolean;
        separateTurn?: boolean;
        roomSource?: MessageRoomSourceDto;
        onQueued?: (itemId: string, position: number) => void;
      },
    ): Promise<SendMessageAccepted>;
  };
  interrupts: { interrupt(sessionId: string, input: InterruptRequest): Promise<unknown> };
  /** 撤掉这个会话在本机队列里排着的回合（房间任务排队中被叫停时，S8）。 */
  cancelQueued?: (sessionId: string) => void;
  /** 按排队项取消（讨论与会话互通 S1b：共享会话路径只取消这一项，不动同一会话里的其他排队项）。 */
  cancelQueuedItem?: (itemId: string, reason?: string) => boolean;
  /** 查排队项在会话队列里的当前位置（不在队里返回 null）。 */
  queuePosition?: (itemId: string) => number | null;
  /** 本机共享会话记录（讨论与会话互通 S1b）。 */
  sessionShares?: Pick<RoomSessionShareRepository, "getByRemoteShareId">;
  /** 共享会话在房间话题里已经看过的最后一条消息序号（讨论与会话互通 S1b）。 */
  sessionThreads?: Pick<RoomSessionThreadRepository, "getLastSeenSeq" | "advance">;
  /** 当前连着的远程需求服务地址（用于按 server_origin 区分共享记录）。 */
  serverOrigin?: () => string | null;
  /** 会话主线程的工具清单里有没有指定工具（例如 S2 的 suduo_room_read）。 */
  sessionHasTool?: (sessionId: string, toolName: string) => boolean;
  /** 同步时顺带补关之前关闭失败的已归档 / 已删除会话的共享。 */
  reconcileClosedShares?: () => Promise<void>;
  events: Pick<EventRepository, "maxSeq" | "listAfter" | "hasTurnTerminal" | "getBySeq">;
  broker: { subscribe(sessionId: string, listener: (event: EventEnvelope<string, JsonValue>) => void): () => void };
  context: {
    roomSetup(input: RoomSetupInput): Promise<ThreadSetup>;
    /** 外部讨论续接时这一次重新读到的需求卡（X5 复核 M1：任务卡上的读取说明与 Agent 这次看到的一致）。 */
    roomExternalRefresh?(input: RoomExternalSetup, ownerName: string, locale: Locale): string;
  };
  /**
   * 外部讨论（挂在 Lark 的一行上，X5）：以所有者本人的 Lark 身份读这一行（ADR-0022 读的有限例外）、连接状态、所有者那边的提醒。
   * 不传时外部讨论按「读不到」执行（需求卡只有标题与链接）。
   */
  lark?: RoomRunnerLark;
  /** 所有者的界面语言（本机记下的界面语言，没记下过时用中文）；每次写文字时现取。 */
  ownerLocale(): Locale;
  /** 进度回写间隔，默认 3 秒。 */
  progressIntervalMs?: number;
  /** 每几次进度回写顺带一次执行过程（执行中也能看详情），默认 5（约 15 秒）。 */
  eventsEveryTicks?: number;
  /** 本会话多久没有任何新事件就判定卡死（运行时连接丢了等），默认 20 分钟。 */
  stallMs?: number;
  /** 发出中断后等终态的最长时间，默认 30 秒。 */
  stopGraceMs?: number;
  /** 回写失败的重试间隔。 */
  reportRetryMs?: readonly number[];
  /** 定时同步的间隔（对账执行中 / 补拉排队），默认 60 秒；0 = 不定时。 */
  syncIntervalMs?: number;
  /** 开始任务失败后安排同步重取的退避间隔。 */
  startRetryMs?: readonly number[];
  /** 单次扫描账本事件的最大条数，默认 20000（测试可注入更小值验证扫描起点）。 */
  eventsMax?: number;
  now?(): number;
  log?(line: Record<string, unknown>): void;
}

/** 房间任务读 Lark 要用到的（本机服务组装时接上）。 */
export interface RoomRunnerLark {
  record(remoteProjectId: string, recordId: string, location: { baseToken: string; tableId: string }): Promise<LarkRecordDto>;
  /**
   * 这一行在不在读取范围里（ADR-0022：只读本项目接着的或接过的表里的行；锚点谁都能建，不能拿它当范围，X5 复核 H1）。
   * 不在范围里时不读，按读不到处理。
   */
  inScope(remoteProjectId: string, location: { baseToken: string; tableId: string }): Promise<boolean>;
  connection(): Pick<LarkConnectionDto, "kind">;
  /** 所有者这边的提醒（需求 11.2）：读不到时记下原因，读到了传 null 清掉。 */
  noteRoomTaskRead(outcome: { reason: LarkRoomTaskNoticeDto["reason"]; roomName: string | null; url: string | null } | null): void;
}

/** 外部讨论这一次读到的（需求卡与任务卡上的读取说明共用）。 */
interface ExternalRead extends RoomExternalSetup {
  context: AgentRunContextFields;
}

type ReportResult = "delivered" | "rejected" | "unavailable";

type Outcome =
  /** 本机服务在执行中退出：不回写，下次启动时把它标失败（执行中断）。 */
  | { kind: "abandoned" }
  | { kind: "completed"; reply: string; events: Array<EventEnvelope<string, JsonValue>> }
  | { kind: "failed"; reason: AgentRunReason; events?: Array<EventEnvelope<string, JsonValue>> }
  | { kind: "stopped"; reason: AgentRunReason; events?: Array<EventEnvelope<string, JsonValue>> };

interface ActiveRun {
  run: AgentRunSummaryDto;
  /** 外部讨论的读取说明（任务卡上的「需求内容来自 X 的 Lark 权限」），进度、完成、收尾时一并回写；其余房间为空。 */
  context: AgentRunContextFields;
  sessionId: string | null;
  turnId: string | null;
  /** 共享会话路径：排队项 ID（停止时按项取消，不调 cancelSession）。 */
  queueItemId: string | null;
  /** 本次任务是否走共享会话路径。 */
  isSessionPath: boolean;
  stopRequested: boolean;
  interruptSent: boolean;
  /** 执行中收到停止时唤醒等待（还没发回合时直接以「已停止」收尾）。 */
  onStop: (() => void) | null;
  /** 本机服务退出：放弃等待。 */
  abandon: (() => void) | null;
}

const EVENTS_PAGE = 500;
/** 远程单条消息正文上限（契约 ROOM_MESSAGE_BODY_MAX_LENGTH）与原因 / 进度的上限。 */
const REPLY_MAX = 100_000;
const REASON_MAX = 2_000;
const EVENTS_MAX = 20_000;

/** 讨论来的消息记在 payload.source.request 里的触发消息正文上限（界面显示用，模型拿到的是整段输入）。 */
const ROOM_SOURCE_REQUEST_MAX = 4000;

export class RoomAgentRunner {
  private readonly queue = new Map<string, AgentRunSummaryDto>();
  /** 正在执行的任务（任务 id → 执行状态）；不同话题可以同时有好几个。 */
  private readonly actives = new Map<string, ActiveRun>();
  /** 已经取出、正在开始或执行的任务的话题（见 topicKey）：同一话题一次一个。 */
  private readonly busyTopics = new Set<string>();
  private syncing: Promise<void> | null = null;
  private syncAgain = false;
  /** 本进程开始过的任务：远程仍是执行中却不在本机跑的，按此区分「没回写成功」与「重启前中断」。 */
  private readonly startedHere = new Set<string>();
  /** 本进程发过 start 的任务（含响应丢了、不知道远程是否已开始的）。 */
  private readonly startAttempted = new Set<string>();
  /** 正在 start 的任务：start 已在远程生效、响应还没回来时，同步不能把它当成重启前中断的。 */
  private readonly starting = new Set<string>();
  /** 本进程已经回写收尾的任务：同步拿到的「执行中」列表是旧快照，不能再给它们补一次失败。 */
  private readonly settled = new Set<string>();
  /** 结果没回写成功的任务（不带执行过程），下次同步再发。 */
  private readonly unreported = new Map<string, { outcome: Exclude<Outcome, { kind: "abandoned" }>; context: AgentRunContextFields }>();
  /**
   * 外部讨论所属的那一行在 Lark 的位置（外部条目 id → 目标）：执行时从云端的房间取来记下，任务会话的工具上下文按它找
   * （本机库只记了外部条目 id，toolContext 是同步的）。
   */
  private readonly externalTargets = new Map<string, ExternalToolTarget>();
  private unsubscribe: (() => void) | null = null;
  private syncTimer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private startFailures = 0;
  private stopped = false;
  private readonly progressIntervalMs: number;
  private readonly eventsEveryTicks: number;
  private readonly stallMs: number;
  private readonly stopGraceMs: number;
  private readonly reportRetryMs: readonly number[];
  private readonly syncIntervalMs: number;
  private readonly startRetryMs: readonly number[];
  private readonly eventsMax: number;
  private readonly now: () => number;

  constructor(private readonly deps: RoomAgentRunnerDependencies) {
    this.progressIntervalMs = deps.progressIntervalMs ?? 3_000;
    this.eventsEveryTicks = deps.eventsEveryTicks ?? 5;
    this.stallMs = deps.stallMs ?? 20 * 60_000;
    this.stopGraceMs = deps.stopGraceMs ?? 30_000;
    this.reportRetryMs = deps.reportRetryMs ?? [2_000, 5_000];
    this.syncIntervalMs = deps.syncIntervalMs ?? 60_000;
    this.startRetryMs = deps.startRetryMs ?? [5_000, 15_000, 30_000, 60_000];
    this.eventsMax = deps.eventsMax ?? EVENTS_MAX;
    this.now = deps.now ?? Date.now;
  }

  start(): void {
    this.stopped = false;
    this.unsubscribe ??= this.deps.hub.subscribe((signal) => this.onSignal(signal));
    if (this.syncTimer === null && this.syncIntervalMs > 0) {
      this.syncTimer = setInterval(() => void this.sync(), this.syncIntervalMs);
      this.syncTimer.unref();
    }
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.syncTimer !== null) clearInterval(this.syncTimer);
    this.syncTimer = null;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.queue.clear();
    for (const active of this.actives.values()) active.abandon?.();
  }

  /** 外部讨论所属那一行在 Lark 的位置（任务会话的工具上下文用，X5）；还没执行过这个讨论的任务时为 null。 */
  externalTarget(externalItemId: string): ExternalToolTarget | null {
    return this.externalTargets.get(externalItemId) ?? null;
  }

  /** 这个任务会话正在执行的那次任务（改动提案挂在它上面，X6）；不在执行时为 null。 */
  activeRunId(sessionId: string): string | null {
    for (const active of this.actives.values()) if (active.sessionId === sessionId) return active.run.id;
    return null;
  }

  /** 所有者视角（`GET /api/v2/agents/self`）：正在执行的任务（activeRun 是最早开始的那个，给旧界面）与排队数。 */
  status(): { activeRun: AgentRunSummaryDto | null; activeRuns: AgentRunSummaryDto[]; queuedRuns: number } {
    const runs = [...this.actives.values()].map((active) => active.run);
    return { activeRun: runs[0] ?? null, activeRuns: runs, queuedRuns: this.queue.size };
  }

  /** 本机 Agent 登记成功 / 上游重连后 / 定时：对账执行中的任务，拉排队任务。 */
  sync(): Promise<void> {
    if (this.syncing !== null) {
      this.syncAgain = true;
      return this.syncing;
    }
    const run = async () => {
      do {
        this.syncAgain = false;
        await this.syncOnce();
      } while (this.syncAgain && !this.stopped);
    };
    this.syncing = run().finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }

  private async syncOnce(): Promise<void> {
    const agents = this.deps.presence.currentAgents();
    if (agents.length === 0 || this.stopped) {
      return;
    }
    try {
      await this.deps.reconcileClosedShares?.();
    } catch (error) {
      this.log({ event: "suduo.room_run.reconcile_shares_failed", message: logMessageOf(error) });
    }
    try {
      // 先重发没回写成功的结果（远程 complete / finish 是合并语义：已完成的原样返回，
      // 被远程判离线收尾的也会改成本机的真实结果）。
      for (const [runId, pending] of [...this.unreported]) {
        if (this.stopped) return;
        const result = await this.deliver(runId, pending.outcome, { retry: false }, pending.context);
        if (result !== "unavailable") {
          this.unreported.delete(runId);
          this.settled.add(runId);
        }
        this.log({ event: "suduo.room_run.report_retried", runId, result });
      }
    } catch (error) {
      this.log({ event: "suduo.room_run.sync_failed", message: logMessageOf(error) });
    }
    // 各家各自对账：一家失败不挡后面的。
    for (const agent of agents) {
      if (this.stopped) return;
      try {
        await this.syncAgent(agent);
      } catch (error) {
        this.log({ event: "suduo.room_run.sync_failed", agentId: agent.id, message: logMessageOf(error) });
      }
    }
    this.pump();
  }

  /** 一家 Agent 的对账：执行中的任务本机没在跑就收尾，排队的入队（本机共享了几家就各对一遍，多 Agent S6）。 */
  private async syncAgent(agent: AgentDto): Promise<void> {
    const running = await this.deps.remote.listAgentRuns({ agentId: agent.id, status: "running" });
    for (const run of running.items) {
      if (this.stopped) return;
      if (
        run.agent.id !== agent.id ||
        this.starting.has(run.id) ||
        this.unreported.has(run.id) ||
        this.settled.has(run.id)
      ) {
        continue;
      }
      if (this.actives.has(run.id)) {
        // 推送丢了也能拿到停止请求。
        this.accept(run, agent.id);
        continue;
      }
      const reason: AgentRunReason = {
        code: this.startedHere.has(run.id)
          ? "result_not_delivered"
          : this.startAttempted.has(run.id)
            ? "start_connection_lost"
            : "local_service_restarted",
        params: {},
      };
      const result = await this.deliver(run.id, { kind: "failed", reason }, { retry: false });
      if (result !== "unavailable") this.settled.add(run.id);
      this.log({ event: "suduo.room_run.failed", runId: run.id, roomId: run.roomId, reason: reason.code, result });
    }
    const queued = await this.deps.remote.listAgentRuns({ agentId: agent.id, status: "queued" });
    for (const run of queued.items) {
      this.accept(run, agent.id);
    }
  }

  private onSignal(signal: RemoteEventsSignal): void {
    if (signal.type === "connected") {
      // 断线期间的 room.run 可能漏了：按 REST 补拉排队任务。
      void this.sync();
      return;
    }
    if (signal.event.event !== ROOM_SSE_EVENT_NAME) {
      return;
    }
    let event: RoomEventDto;
    try {
      event = JSON.parse(signal.event.data) as RoomEventDto;
    } catch {
      return;
    }
    if (event.type !== "room.run" || event.run === undefined) {
      return;
    }
    const agent = this.deps.presence.agentById(event.run.agent.id);
    if (agent === null) {
      return;
    }
    this.accept(event.run, agent.id);
    this.pump();
  }

  /** 一条任务的最新状态：排队中入队；不再排队就出队；执行中的收到停止就中断。 */
  private accept(run: AgentRunSummaryDto, agentId: string): void {
    if (run.agent.id !== agentId) {
      return;
    }
    const active = this.actives.get(run.id);
    if (active !== undefined) {
      active.run = run;
      if (run.stopRequested || run.status === "stopped") {
        this.requestStop(active);
      }
      return;
    }
    if (run.status === "queued" && !run.stopRequested) {
      this.queue.set(run.id, run);
    } else {
      this.queue.delete(run.id);
    }
  }

  /**
   * 按远程的排队顺序取出能开的都开起来（不等前一个做完）：同一话题已有任务在开始或执行的先留在队里，等它结束再取。
   */
  private pump(): void {
    if (this.stopped) {
      return;
    }
    for (;;) {
      const next = this.nextQueued();
      if (next === null) break;
      this.queue.delete(next.id);
      const topic = this.concurrencyKey(next);
      this.busyTopics.add(topic);
      void this.execute(next)
        .catch((error: unknown) => {
          this.log({ event: "suduo.room_run.unexpected", runId: next.id, message: logMessageOf(error) });
        })
        .finally(() => {
          this.busyTopics.delete(topic);
          if (!this.stopped && this.queue.size > 0) this.pump();
        });
    }
  }

  /** 按远程的排队顺序（前面还有几个）取下一个能开的（话题 / 共享会话没被占着）；同位置按创建时间。 */
  private nextQueued(): AgentRunSummaryDto | null {
    let best: AgentRunSummaryDto | null = null;
    for (const run of this.queue.values()) {
      if (this.busyTopics.has(this.concurrencyKey(run))) continue;
      if (best === null || compareQueued(run, best) < 0) {
        best = run;
      }
    }
    return best;
  }

  /** 并发键：共享会话按 session:<sessionId>（查不到本机记录时用 share:<id>）；房间任务按话题键。 */
  private concurrencyKey(run: AgentRunSummaryDto): string {
    const share = run.sessionShare ?? null;
    if (share !== null) {
      const local = this.lookupSessionShare(share.id);
      return local !== null ? `session:${local.sessionId}` : `share:${share.id}`;
    }
    return topicKey(run);
  }

  private lookupSessionShare(remoteShareId: string): RoomSessionShareRecord | null {
    const shares = this.deps.sessionShares;
    if (shares === undefined) return null;
    const origin = this.deps.serverOrigin?.() ?? null;
    return shares.getByRemoteShareId(remoteShareId, origin);
  }

  private async execute(queued: AgentRunSummaryDto): Promise<void> {
    const agent = this.deps.presence.agentById(queued.agent.id);
    if (agent === null) {
      return;
    }
    let started;
    this.starting.add(queued.id);
    this.startAttempted.add(queued.id);
    try {
      started = await this.deps.remote.startAgentRun(queued.id);
    } catch (error) {
      // 开始不了（远程暂不可用）：任务仍是排队中，按退避安排一次同步再取。
      this.log({ event: "suduo.room_run.start_failed", runId: queued.id, message: logMessageOf(error) });
      this.scheduleRetrySync();
      return;
    } finally {
      this.starting.delete(queued.id);
    }
    this.startFailures = 0;
    if (started.started) {
      this.startedHere.add(queued.id);
      // 同一任务被重试后又开始了：上一次没回写成功的旧结果作废，不能拿来覆盖这一次。
      this.unreported.delete(queued.id);
      this.settled.delete(queued.id);
    }
    if (!started.started) {
      // 已不是排队中（被停止、重试合并或别处开始了）：合并语义，跳过。
      this.log({ event: "suduo.room_run.skipped", runId: queued.id, status: started.run.status });
      return;
    }
    const startedAt = this.now();
    const active: ActiveRun = {
      run: started.run,
      context: {},
      sessionId: null,
      turnId: null,
      queueItemId: null,
      isSessionPath: started.run.sessionShare != null,
      stopRequested: started.run.stopRequested,
      interruptSent: false,
      onStop: null,
      abandon: null,
    };
    this.actives.set(active.run.id, active);
    this.log({ event: "suduo.room_run.started", runId: queued.id, roomId: queued.roomId, running: this.actives.size });
    let outcome: Outcome;
    try {
      outcome = await this.runTurn(active, agent);
    } catch (error) {
      outcome = { kind: "failed", reason: { code: "run_error", params: { detail: this.errorDetail(error) } } };
    }
    if (outcome.kind === "abandoned" || this.stopped) {
      this.actives.delete(active.run.id);
      this.log({ event: "suduo.room_run.abandoned", runId: active.run.id });
      return;
    }
    try {
      await this.report(active.run.id, outcome, active.context);
    } finally {
      this.actives.delete(active.run.id);
    }
    this.log({
      event: `suduo.room_run.${outcome.kind}`,
      runId: active.run.id,
      roomId: active.run.roomId,
      sessionId: active.sessionId,
      durationMs: this.now() - startedAt,
      ...(outcome.kind === "failed" || outcome.kind === "stopped" ? { reason: outcome.reason.code } : {}),
    });
  }

  private async runTurn(active: ActiveRun, agent: AgentDto): Promise<Outcome> {
    if (active.run.sessionShare != null) {
      return this.runSessionTurn(active, agent);
    }
    const run = active.run;
    if (active.stopRequested) {
      return { kind: "stopped", reason: { code: "stopped_before_start", params: {} } };
    }
    const problem = this.deps.agentProblem?.(agent.kind) ?? null;
    if (problem !== null) {
      return { kind: "failed", reason: { code: "local_start_failed", params: { detail: renderText(problem, this.ownerMessages()) } } };
    }
    const room = await this.deps.remote.getRoom(run.roomId);
    const mapping = this.deps.mappings.getByRemoteProjectId(room.projectId);
    const project = mapping === null ? null : this.deps.projects.getById(mapping.localProjectId);
    if (project === null || project.state !== "active") {
      return { kind: "failed", reason: { code: "no_local_folder", params: {} } };
    }
    const rootOk = await stat(project.rootPath).then((info) => info.isDirectory(), () => false);
    if (!rootOk) {
      return { kind: "failed", reason: { code: "local_folder_unavailable", params: { path: project.rootPath } } };
    }

    const thread = await this.loadThread(room.id, run.threadRootId);
    const trigger = thread.find((message) => message.id === run.triggerMessageId) ?? null;
    if (trigger === null) {
      return { kind: "failed", reason: { code: "trigger_message_missing", params: {} } };
    }

    // 外部讨论（X5）：每次任务都以所有者的 Lark 身份读一次这一行（新话题的需求卡用它；续接的话题也据此在任务卡上注明读到多少），
    // 并马上回写读取说明，房间里的人在执行中就看得到「需求内容来自 X 的 Lark 权限」。
    const external = room.kind === "external" && room.externalItem != null ? await this.readExternal(room, agent) : null;
    if (external !== null) {
      active.context = external.context;
      void this.deps.remote
        .progressAgentRun(run.id, { ...progressFields(new RunProgressTracker()), ...external.context })
        .catch((error: unknown) => this.log({ event: "suduo.room_run.progress_failed", runId: run.id, message: logMessageOf(error) }));
    }
    const record = await this.ensureSession(room, run, agent, project, thread, trigger, external);
    active.sessionId = record.sessionId;
    if (active.stopRequested) {
      return { kind: "stopped", reason: { code: "stopped_before_start", params: {} } };
    }
    // 回合输入里 SuDuo 的框架文字按任务会话记下的语言（与固定层一致）。
    const locale = this.deps.sessionRecords.getById(record.sessionId)?.locale ?? this.deps.ownerLocale();

    const mode = record.lastTriggerSeq > 0 ? "continue" : "new";
    let neighbors: RoomMessageDto[] = [];
    let neighborsUnavailable: string | undefined;
    if (mode === "new") {
      try {
        neighbors = (await this.deps.remote.listRoomMessages(room.id, { before: trigger.seq, limit: 20 })).items;
      } catch (error) {
        neighborsUnavailable = toolFormat(locale).reasonOf(error);
      }
    }
    const input = buildRoomTurnInput({
      locale,
      mode,
      trigger,
      threadBefore: thread.filter((message) => message.seq < trigger.seq),
      neighbors,
      ...(neighborsUnavailable === undefined ? {} : { neighborsUnavailable }),
      lastTriggerSeq: record.lastTriggerSeq,
      selfAgentId: agent.id,
    });
    // 外部讨论续接（开场里的需求卡是建会话时读的）：把这一次重新读到的放在回合输入前面，以它为准（X5 复核 M1）。
    const refresh =
      external !== null && mode === "continue"
        ? (this.deps.context.roomExternalRefresh?.(external, agent.owner.displayName, locale) ?? null)
        : null;
    return this.executeTurn(active, record.sessionId, refresh === null ? input.text : `${refresh}\n\n${input.text}`, trigger.seq, room.name);
  }

  /**
   * 共享会话路径（讨论与会话互通 S1b，技术设计 4.3）：
   * - 按 remote_share_id 查本机记录与主会话；不做只读检查，不建房间任务会话，不碰 room_task_sessions；
   * - 拼装带来源、未看过话题消息的输入，以 separateTurn + roomSource 放进主会话队列；
   * - 排队期回写 queued_in_session，执行中跟踪 approval.requested 回写 awaiting_owner_approval，
   *   停止时按排队项取消或按 turnId 中断；结束后更新 room_session_threads.last_seen_seq。
   */
  private async runSessionTurn(active: ActiveRun, agent: AgentDto): Promise<Outcome> {
    const run = active.run;
    if (active.stopRequested) {
      return { kind: "stopped", reason: { code: "stopped_before_start", params: {} } };
    }
    const shareRef = run.sessionShare!;
    const shareRecord = this.lookupSessionShare(shareRef.id);
    if (shareRecord === null) {
      return { kind: "failed", reason: { code: "session_missing", params: {} } };
    }
    const session = this.deps.sessionRecords.getById(shareRecord.sessionId);
    if (session === null) {
      return { kind: "failed", reason: { code: "session_missing", params: {} } };
    }
    if (session.state === "archived" || session.state === "deleted") {
      return { kind: "failed", reason: { code: "session_gone", params: {} } };
    }
    const room = await this.deps.remote.getRoom(run.roomId);
    const thread = await this.loadThread(room.id, run.threadRootId);
    const trigger = thread.find((message) => message.id === run.triggerMessageId) ?? null;
    if (trigger === null) {
      return { kind: "failed", reason: { code: "trigger_message_missing", params: {} } };
    }
    if (active.stopRequested) {
      return { kind: "stopped", reason: { code: "stopped_before_start", params: {} } };
    }
    active.sessionId = session.id;
    const root = thread.find((message) => message.id === run.threadRootId) ?? trigger;
    const author = trigger.author ?? run.triggeredBy;
    const byOwner = author.id === agent.owner.id;
    const lastSeenSeq = this.deps.sessionThreads?.getLastSeenSeq(session.id, room.id, run.threadRootId) ?? 0;
    const hasRoomRead = this.deps.sessionHasTool?.(session.id, "suduo_room_read") ?? false;
    const input = buildSessionRoomInput({
      locale: session.locale,
      roomId: room.id,
      roomName: room.name,
      threadRootId: run.threadRootId,
      topicBody: root.body,
      authorName: author.displayName,
      byOwner,
      thread,
      trigger,
      lastSeenSeq,
      selfShareId: shareRef.id,
      hasRoomRead,
    });
    const roomSource: MessageRoomSourceDto = {
      kind: "room",
      roomId: room.id,
      roomName: room.name,
      threadRootId: run.threadRootId,
      messageId: trigger.id,
      runId: run.id,
      author: { id: author.id, displayName: author.displayName },
      byOwner,
      request: Array.from(trigger.body).slice(0, ROOM_SOURCE_REQUEST_MAX).join(""),
    };
    return this.executeSessionTurn(
      active,
      session.id,
      input.text,
      room.id,
      room.name,
      author.displayName,
      roomSource,
      trigger.seq,
    );
  }

  /** 找这个话题的房间任务会话；没有（或已删除 / 归档）就新建一个隐藏会话。 */
  private async ensureSession(
    room: RoomDto,
    run: AgentRunSummaryDto,
    agent: AgentDto,
    project: { id: string; name: string; rootPath: string },
    thread: readonly RoomMessageDto[],
    trigger: RoomMessageDto,
    external: ExternalRead | null,
  ): Promise<RoomTaskSessionRecord> {
    const existing = this.deps.roomTasks.get(agent.id, room.id, run.threadRootId);
    // 外部讨论：老版本建的任务会话没记外部条目（工具与开场都是项目讨论的）——新建一个，免得读取说明与实际不符（X5 复核）。
    const sameTarget = room.kind !== "external" || (existing?.externalItemId ?? null) === (room.externalItem?.id ?? null);
    if (existing !== null && sameTarget && this.deps.sessionRecords.getById(existing.sessionId)?.state === "active") {
      return existing;
    }
    // 任务会话的语言 = 所有者此刻的界面语言：固定层与工具说明按它写，记进会话，重建线程时沿用。
    const locale = this.deps.ownerLocale();
    const { setup, requirementVersion } = await this.buildSetup(room, agent, agent.kind, project, locale, external);
    const root = thread.find((message) => message.id === run.threadRootId) ?? trigger;
    // 用被 @ 的那家 Agent 开房间任务会话（云端的种类就是本机配置表的 Agent id，多 Agent S6）。
    const session = await this.deps.sessions.create(
      project.id,
      // 显式要只读档：做不到只读的 Agent 在建会话时就被拒（room_task 运行时本来也固定只读）。
      { title: roomTaskTitle(room.name, root.body, locale), purpose: "general", agentId: agent.kind, approvalMode: "readonly" },
      setup,
      { kind: "room_task", locale },
    );
    return this.deps.roomTasks.upsert({
      agentId: agent.id,
      roomId: room.id,
      threadRootId: run.threadRootId,
      sessionId: session.id,
      remoteProjectId: room.projectId,
      roomName: room.name,
      requirementId: room.requirement?.id ?? null,
      externalItemId: room.kind === "external" ? (room.externalItem?.id ?? null) : null,
      requirementVersion,
      lastTriggerSeq: 0,
      lastRunId: null,
      createdAt: this.now(),
    });
  }

  /**
   * 固定层（developerInstructions）与工具清单；需求房间取需求卡（查不到给最小的说明，工具照挂）；外部讨论用所有者以自己的
   * Lark 身份读到的这一行（X5；读不到只有标题与链接）。外部讨论绝不调 `/v2/requirements/*`（技术设计 K9）。
   */
  private async buildSetup(
    room: RoomDto,
    agent: Pick<AgentDto, "owner" | "deviceName"> | null,
    agentKind: string,
    project: { name: string; rootPath: string },
    locale: Locale,
    external: ExternalRead | null = null,
  ): Promise<{ setup: ThreadSetup; requirementVersion: number | null }> {
    let requirement: RoomSetupInput["requirement"] = null;
    let requirementVersion: number | null = null;
    if (room.kind !== "external" && room.requirement !== null) {
      try {
        const detail = await this.deps.remote.getRequirement(room.requirement.id);
        requirement = { detail };
        requirementVersion = detail.version;
      } catch (error) {
        requirement = { ref: room.requirement, error };
      }
    }
    const projectName =
      room.kind === "project_default"
        ? room.name
        : await this.deps.remote.getProject(room.projectId).then((value) => value.name, () => project.name);
    const setup = await this.deps.context.roomSetup({
      locale,
      projectRoot: project.rootPath,
      remoteProjectId: room.projectId,
      ownerName: agent?.owner.displayName ?? messagesFor(locale).roomPrompt.setup.ownerFallback,
      agentKind,
      deviceName: agent?.deviceName ?? messagesFor(locale).roomPrompt.setup.deviceFallback,
      projectName,
      roomName: room.name,
      requirement,
      ...(external === null ? {} : { external: { target: external.target, record: external.record, readError: external.readError, url: external.url } }),
    });
    return { setup, requirementVersion };
  }

  /**
   * 以所有者的 Lark 身份读外部讨论所属的那一行（ADR-0022 读的有限例外）：读到了是「需求内容来自 X 的 Lark 权限」；
   * 没设置 / 没登录 / 要重新登录是「X 的 Lark 未登录，只读到标题」；没权限、行没了是「X 在 Lark 里打不开这一行」；
   * 其他原因（连不上、限流、应用有问题）是「X 这次没读到 Lark 内容」。前两种在所有者这边记一个提醒（需求 11.2）。
   * 读不到不挡执行（需求卡只有标题与链接）。
   */
  private async readExternal(room: RoomDto, agent: Pick<AgentDto, "owner"> | null): Promise<ExternalRead> {
    const ref = room.externalItem!;
    const target: ExternalToolTarget = {
      externalItemId: ref.id,
      number: ref.number,
      title: ref.title,
      site: ref.site,
      baseToken: ref.baseToken,
      tableId: ref.tableId,
      recordId: ref.recordId,
    };
    const owner = agent?.owner.displayName ?? "";
    let record: LarkRecordDto | null = null;
    let readError: unknown = null;
    const lark = this.deps.lark;
    try {
      if (lark === undefined) throw new ApiError(409, "LARK_NOT_CONFIGURED", (t) => t.lark.notConfigured);
      if (!(await lark.inScope(room.projectId, { baseToken: ref.baseToken, tableId: ref.tableId }))) {
        throw new ApiError(403, "LARK_PERMISSION", (t) => t.larkTools.reply.room.outOfScope, { reason: OUT_OF_SCOPE });
      }
      record = await lark.record(room.projectId, ref.recordId, { baseToken: ref.baseToken, tableId: ref.tableId });
      if (record.title.trim() !== "") target.title = record.title;
    } catch (error) {
      readError = error;
    }
    this.externalTargets.set(ref.id, target);
    const code = record !== null ? "owner_lark_read" : externalReadCode(readError, lark?.connection().kind ?? "no_app");
    const url = record?.sharedUrl ?? ref.url;
    // 所有者这边的提醒：读到了清掉；未登录、打不开这一行记下；其他一时的原因（连不上、限流）不动它。
    if (code === "owner_lark_read") lark?.noteRoomTaskRead(null);
    else if (code === "owner_lark_signed_out" || code === "owner_lark_no_access") {
      lark?.noteRoomTaskRead({ reason: code === "owner_lark_signed_out" ? "signed_out" : "no_access", roomName: room.name, url });
    }
    this.log({ event: "suduo.room_run.external_read", roomId: room.id, outcome: code });
    return {
      target,
      record,
      readError,
      url,
      context: owner === "" ? {} : { contextCode: code, contextParams: { owner: clipText(withoutNul(owner), 200) } },
    };
  }

  /**
   * 房间任务会话的线程续接失败、要重建全新线程时（SessionContextService.rebuildSetup 调用）：
   * 重新生成固定层与工具。房间查不到返回 null，由调用方给最小开场。
   */
  async rebuildSetup(record: RoomTaskSessionRecord): Promise<ThreadSetup | null> {
    const session = this.deps.sessionRecords.getById(record.sessionId);
    const project = session === null ? null : this.deps.projects.getById(session.projectId);
    if (project === null) {
      return null;
    }
    const room = await this.deps.remote.getRoom(record.roomId).catch(() => null);
    if (room === null) {
      return null;
    }
    const locale = session?.locale ?? this.deps.ownerLocale();
    const agent = this.deps.presence.agentById(record.agentId);
    // 外部讨论（X5）：重建时再以所有者的身份读一次这一行。
    const external = room.kind === "external" && room.externalItem != null ? await this.readExternal(room, agent) : null;
    const { setup } = await this.buildSetup(room, agent, session?.agentId ?? "codex", project, locale, external);
    if (record.lastTriggerSeq <= 0) {
      return setup;
    }
    // 这一回合已按「续接」组装（只有上次被 @ 之后的新消息）：把之前的话题消息补进新线程的固定层。
    const history = await this.loadThread(room.id, record.threadRootId).catch(
      (error: unknown) => ({ unavailable: toolFormat(locale).reasonOf(error) }),
    );
    return {
      ...setup,
      developerInstructions: `${setup.developerInstructions}\n\n${rebuiltTopicSection(history, record.lastTriggerSeq, record.agentId, locale)}`,
    };
  }

  /** 话题全部消息（根 + 回复），按序号升序；最多往前翻 3 页。 */
  private async loadThread(roomId: string, threadRootId: string): Promise<RoomMessageDto[]> {
    const collected = new Map<string, RoomMessageDto>();
    let before: number | undefined;
    for (let page = 0; page < 3; page += 1) {
      const response = await this.deps.remote.listRoomMessages(roomId, {
        threadRootId,
        limit: 200,
        ...(before === undefined ? {} : { before }),
      });
      for (const message of response.items) {
        collected.set(message.id, message);
      }
      if (!response.hasMoreBefore || response.items.length === 0) {
        break;
      }
      before = Math.min(...response.items.map((message) => message.seq));
    }
    return [...collected.values()].sort((a, b) => a.seq - b.seq);
  }

  private async executeTurn(
    active: ActiveRun,
    sessionId: string,
    text: string,
    triggerSeq: number,
    roomName: string,
  ): Promise<Outcome> {
    const runId = active.run.id;
    const tracker = new RunProgressTracker();
    const buffered: Array<EventEnvelope<string, JsonValue>> = [];
    let turnId: string | null = null;
    let clientTurnId: string | null = null;
    let lastEventAt = this.now();
    let resolveTerminal: (event: EventEnvelope<string, JsonValue> | null) => void = () => undefined;
    const terminal = new Promise<EventEnvelope<string, JsonValue> | null>((resolve) => {
      resolveTerminal = resolve;
    });
    active.abandon = () => resolveTerminal(null);
    const consider = (event: EventEnvelope<string, JsonValue>) => {
      if (event.turnRef?.turnId !== turnId) return;
      tracker.observe(event);
      if (isTerminal(event.type)) resolveTerminal(event);
    };
    // 先订阅再发：回合的事件可能比 send 返回还早到。
    const unsubscribe = this.deps.broker.subscribe(sessionId, (event) => {
      lastEventAt = this.now();
      if (turnId === null) {
        buffered.push(event);
      } else {
        consider(event);
      }
    });
    const startSeq = this.deps.events.maxSeq(sessionId);
    let stopTimer: NodeJS.Timeout | null = null;
    let ticker: NodeJS.Timeout | null = null;
    try {
      let accepted: SendMessageAccepted;
      try {
        // 房间任务也经本机调度（需求 4.11）：这个任务会话上一轮还在跑时在这里等它结束（同一话题一次一个由本执行器保证）。
        accepted = await this.deps.messages.send(
          sessionId,
          { content: [{ type: "text", text }] },
          `room-run:${runId}:${randomUUID()}`,
          { source: "room", label: roomName, waitForTurn: true },
        );
      } catch (error) {
        // 排队中被叫停：回合没开起来。
        if (active.stopRequested) return { kind: "stopped", reason: { code: "stopped_before_start", params: {} } };
        return { kind: "failed", reason: { code: "local_start_failed", params: { detail: this.errorDetail(error) } } };
      }
      if (accepted.turnRef === null) {
        return { kind: "failed", reason: { code: "local_start_failed", params: { detail: "turn was not started" } } };
      }
      turnId = accepted.turnRef.turnId;
      clientTurnId = accepted.clientTurnId ?? null;
      active.turnId = turnId;
      this.deps.roomTasks.recordTrigger(sessionId, { triggerSeq, runId, roomName });
      for (const event of buffered.splice(0)) consider(event);

      // 停止：发中断；等不到终态也按「已停止」收尾。
      active.onStop = () => {
        if (stopTimer !== null) return;
        stopTimer = setTimeout(() => resolveTerminal(null), this.stopGraceMs);
        stopTimer.unref();
      };
      if (active.stopRequested) {
        this.requestStop(active);
      }

      let ticks = 0;
      let lastProgress: string | null = null;
      let lastEventsCount = -1;
      ticker = setInterval(() => {
        if (this.stopped) {
          resolveTerminal(null);
          return;
        }
        try {
          tick();
        } catch (error) {
          this.log({ event: "suduo.room_run.tick_failed", runId, message: logMessageOf(error) });
        }
      }, this.progressIntervalMs);
      ticker.unref();
      const tick = () => {
        ticks += 1;
        // 兜底：broker 漏了终态就从账本里认。
        if (turnId !== null && this.deps.events.hasTurnTerminal(sessionId, turnId)) {
          const found = this.turnEvents(sessionId, startSeq).find(
            (event) => event.turnRef?.turnId === turnId && isTerminal(event.type),
          );
          if (found) resolveTerminal(found);
        }
        if (this.now() - lastEventAt > this.stallMs) {
          this.log({ event: "suduo.room_run.stalled", runId, sessionId });
          resolveTerminal(null);
          return;
        }
        const progress = progressFields(tracker);
        const withEvents = ticks % this.eventsEveryTicks === 0;
        const events = withEvents ? this.collectEvents(sessionId, startSeq, { turnId, clientTurnId }) : null;
        const eventsChanged = events !== null && events.length !== lastEventsCount;
        if (progress.progress === lastProgress && !eventsChanged) return;
        lastProgress = progress.progress;
        if (events !== null) lastEventsCount = events.length;
        void this.deps.remote
          .progressAgentRun(runId, { ...progress, ...active.context, ...(eventsChanged && events !== null ? { events } : {}) })
          .then((run) => {
            if (this.actives.get(active.run.id) === active && (run.stopRequested || run.status === "stopped")) {
              this.requestStop(active);
            }
          })
          .catch((error: unknown) => {
            this.log({ event: "suduo.room_run.progress_failed", runId, message: logMessageOf(error) });
          });
      };

      const ended = await terminal;
      if (this.stopped) {
        return { kind: "abandoned" };
      }
      const events = this.collectEvents(sessionId, startSeq, { turnId, clientTurnId });
      if (ended === null) {
        if (active.stopRequested) {
          return { kind: "stopped", reason: { code: "stopped_while_running", params: {} }, events };
        }
        await this.interruptQuietly(sessionId, turnId);
        return {
          kind: "failed",
          reason: { code: "stalled", params: { minutes: Math.round(this.stallMs / 60_000) } },
          events,
        };
      }
      if (ended.type === "turn.interrupted") {
        return {
          kind: "stopped",
          reason: { code: active.stopRequested ? "stopped_while_running" : "interrupted_locally", params: {} },
          events,
        };
      }
      if (ended.type === "turn.start-failed" || turnStatus(ended.payload) === "failed") {
        return { kind: "failed", reason: describeTurnFailure(ended.payload), events };
      }
      const reply = lastAgentMessage(this.turnEvents(sessionId, startSeq), turnId);
      return {
        kind: "completed",
        reply: reply.trim() === "" ? this.ownerMessages().room.noTextReply : reply,
        events,
      };
    } finally {
      unsubscribe();
      active.onStop = null;
      active.abandon = null;
      if (ticker !== null) clearInterval(ticker);
      if (stopTimer !== null) clearTimeout(stopTimer);
    }
  }

  private async executeSessionTurn(
    active: ActiveRun,
    sessionId: string,
    text: string,
    roomId: string,
    roomName: string,
    authorName: string,
    roomSource: MessageRoomSourceDto,
    triggerSeq: number,
  ): Promise<Outcome> {
    const run = active.run;
    const runId = run.id;
    const tracker = new RunProgressTracker({ trackApprovals: true });
    const buffered: Array<EventEnvelope<string, JsonValue>> = [];
    let turnId: string | null = null;
    let clientTurnId: string | null = null;
    let lastEventAt = this.now();
    let resolveTerminal: (event: EventEnvelope<string, JsonValue> | null) => void = () => undefined;
    const terminal = new Promise<EventEnvelope<string, JsonValue> | null>((resolve) => {
      resolveTerminal = resolve;
    });
    active.abandon = () => resolveTerminal(null);

    const consider = (event: EventEnvelope<string, JsonValue>, live: boolean) => {
      const matchesTurn = event.turnRef?.turnId === turnId;
      const untaggedApproval =
        live && (event.turnRef === null || event.turnRef === undefined) && isApprovalEvent(event.type);
      if (!matchesTurn && !untaggedApproval) return;
      lastEventAt = this.now();
      tracker.observe(event);
      if (matchesTurn && isTerminal(event.type)) resolveTerminal(event);
    };

    const unsubscribe = this.deps.broker.subscribe(sessionId, (event) => {
      if (turnId === null) {
        buffered.push(event);
      } else {
        consider(event, true);
      }
    });

    let stopTimer: NodeJS.Timeout | null = null;
    let ticker: NodeJS.Timeout | null = null;
    let queueTicker: NodeJS.Timeout | null = null;
    let lastReportedQueuePos: number | null = null;

    const reportQueuePosition = (position: number) => {
      if (lastReportedQueuePos === position || this.stopped) return;
      lastReportedQueuePos = position;
      const progress = customProgressFields("queued_in_session", { position });
      void this.deps.remote
        .progressAgentRun(runId, { ...progress, ...active.context })
        .then((updated) => {
          if (this.actives.get(active.run.id) === active && (updated.stopRequested || updated.status === "stopped")) {
            this.requestStop(active);
          }
        })
        .catch((error: unknown) => {
          this.log({ event: "suduo.room_run.progress_failed", runId, message: logMessageOf(error) });
        });
    };

    try {
      let accepted: SendMessageAccepted;
      try {
        // 幂等键由任务 ID 和这一次的开始时间决定（不含随机数）：同一次派发重复送达会合并，重试后 startedAt 变了就是新的一条。
        accepted = await this.deps.messages.send(
          sessionId,
          { content: [{ type: "text", text }] },
          `room-run:${runId}:${run.startedAt ?? ""}`,
          {
            source: "room",
            label: `${authorName} · ${roomName}`,
            waitForTurn: true,
            separateTurn: true,
            roomSource,
            onQueued: (itemId, position) => {
              active.queueItemId = itemId;
              if (active.stopRequested) {
                this.deps.cancelQueuedItem?.(itemId, "stopped");
                return;
              }
              reportQueuePosition(position);
              if (this.deps.queuePosition !== undefined && queueTicker === null) {
                queueTicker = setInterval(() => {
                  if (this.stopped || active.turnId !== null || active.queueItemId === null) return;
                  const pos = this.deps.queuePosition?.(active.queueItemId) ?? null;
                  if (pos !== null) reportQueuePosition(pos);
                }, this.progressIntervalMs);
                queueTicker.unref();
              }
            },
          },
        );
      } catch (error) {
        if (queueTicker !== null) {
          clearInterval(queueTicker);
          queueTicker = null;
        }
        active.queueItemId = null;
        if (active.stopRequested) {
          return { kind: "stopped", reason: { code: "stopped_before_start", params: {} } };
        }
        if (error instanceof SchedulerCancelledError) {
          if (error.reason === "archived" || error.reason === "deleted") {
            return { kind: "failed", reason: { code: "session_gone", params: {} } };
          }
          return { kind: "stopped", reason: { code: "owner_cancelled", params: {} } };
        }
        if (
          error instanceof ApiError &&
          error.code === "VERSION_CONFLICT" &&
          (error.details?.["state"] === "archived" || error.details?.["state"] === "deleted")
        ) {
          return { kind: "failed", reason: { code: "session_gone", params: {} } };
        }
        return { kind: "failed", reason: { code: "local_start_failed", params: { detail: this.errorDetail(error) } } };
      }

      if (queueTicker !== null) {
        clearInterval(queueTicker);
        queueTicker = null;
      }
      active.queueItemId = null;

      if (accepted.turnRef === null) {
        return { kind: "failed", reason: { code: "local_start_failed", params: { detail: "turn was not started" } } };
      }
      turnId = accepted.turnRef.turnId;
      clientTurnId = accepted.clientTurnId ?? null;
      active.turnId = turnId;
      // 回合真正开起来后再定扫描起点，避免排队期间前一回合成千上万条事件占满扫描上限；
      // 本回合提交消息在排队前写入，单独按 messageEventSeq 取出来补进执行过程。
      let earliestTurnSeq: number | null = null;
      for (const event of buffered) {
        if (event.turnRef?.turnId !== turnId) continue;
        earliestTurnSeq = earliestTurnSeq === null ? event.seq : Math.min(earliestTurnSeq, event.seq);
      }
      const startSeq =
        earliestTurnSeq !== null ? Math.max(0, earliestTurnSeq - 1) : this.deps.events.maxSeq(sessionId);
      const submittedRecord = this.deps.events.getBySeq(accepted.messageEventSeq);
      const submittedEvent =
        submittedRecord !== null && submittedRecord.sessionId === sessionId ? toEventEnvelope(submittedRecord) : null;
      // 卡死计时从回合真正开始时才算（排队等待的时间不算）。
      lastEventAt = this.now();
      for (const event of buffered.splice(0)) consider(event, false);

      active.onStop = () => {
        if (stopTimer !== null) return;
        stopTimer = setTimeout(() => resolveTerminal(null), this.stopGraceMs);
        stopTimer.unref();
      };
      if (active.stopRequested) {
        this.requestStop(active);
      }

      let ticks = 0;
      let lastProgress: string | null = null;
      let lastEventsCount = -1;
      ticker = setInterval(() => {
        if (this.stopped) {
          resolveTerminal(null);
          return;
        }
        try {
          tick();
        } catch (error) {
          this.log({ event: "suduo.room_run.tick_failed", runId, message: logMessageOf(error) });
        }
      }, this.progressIntervalMs);
      ticker.unref();
      const tick = () => {
        ticks += 1;
        if (turnId !== null && this.deps.events.hasTurnTerminal(sessionId, turnId)) {
          const found = this.turnEvents(sessionId, startSeq).find(
            (event) => event.turnRef?.turnId === turnId && isTerminal(event.type),
          );
          if (found) resolveTerminal(found);
        }
        if (tracker.hasPendingApproval()) {
          // 等主人确认期间不做卡死判定（ADR-0017：卡住只提醒、不自动终止）；审批处理完后从那一刻重新计时。
          lastEventAt = this.now();
        } else if (this.now() - lastEventAt > this.stallMs) {
          this.log({ event: "suduo.room_run.stalled", runId, sessionId });
          resolveTerminal(null);
          return;
        }
        const progress = progressFields(tracker);
        const withEvents = ticks % this.eventsEveryTicks === 0;
        const events = withEvents
          ? this.collectEvents(sessionId, startSeq, { turnId, clientTurnId, submittedEvent })
          : null;
        const eventsChanged = events !== null && events.length !== lastEventsCount;
        if (progress.progress === lastProgress && !eventsChanged) return;
        lastProgress = progress.progress;
        if (events !== null) lastEventsCount = events.length;
        void this.deps.remote
          .progressAgentRun(runId, { ...progress, ...active.context, ...(eventsChanged && events !== null ? { events } : {}) })
          .then((updated) => {
            if (this.actives.get(active.run.id) === active && (updated.stopRequested || updated.status === "stopped")) {
              this.requestStop(active);
            }
          })
          .catch((error: unknown) => {
            this.log({ event: "suduo.room_run.progress_failed", runId, message: logMessageOf(error) });
          });
      };

      const ended = await terminal;
      if (this.stopped) {
        return { kind: "abandoned" };
      }
      const events = this.collectEvents(sessionId, startSeq, { turnId, clientTurnId, submittedEvent });
      if (ended === null) {
        if (active.stopRequested) {
          return { kind: "stopped", reason: { code: "stopped_while_running", params: {} }, events };
        }
        await this.interruptQuietly(sessionId, turnId);
        return {
          kind: "failed",
          reason: { code: "stalled", params: { minutes: Math.round(this.stallMs / 60_000) } },
          events,
        };
      }
      if (ended.type === "turn.interrupted") {
        return {
          kind: "stopped",
          reason: { code: active.stopRequested ? "stopped_while_running" : "interrupted_locally", params: {} },
          events,
        };
      }
      if (ended.type === "turn.start-failed" || turnStatus(ended.payload) === "failed") {
        return { kind: "failed", reason: describeTurnFailure(ended.payload), events };
      }
      // 只在回合正常完成时推进 last_seen_seq，且只推进到本回合实际看到的触发消息。
      if (ended.type === "turn.completed" && turnStatus(ended.payload) !== "failed") {
        this.deps.sessionThreads?.advance(sessionId, roomId, run.threadRootId, triggerSeq);
      }
      const reply = lastAgentMessage(this.turnEvents(sessionId, startSeq), turnId);
      return {
        kind: "completed",
        reply: reply.trim() === "" ? this.ownerMessages().room.noTextReply : reply,
        events,
      };
    } finally {
      unsubscribe();
      active.onStop = null;
      active.abandon = null;
      active.queueItemId = null;
      if (queueTicker !== null) clearInterval(queueTicker);
      if (ticker !== null) clearInterval(ticker);
      if (stopTimer !== null) clearTimeout(stopTimer);
    }
  }

  private requestStop(active: ActiveRun): void {
    active.stopRequested = true;
    if (active.isSessionPath) {
      if (active.turnId === null) {
        // 共享会话路径还在本机队列里等：按排队项取消，不取消同一会话里主人的其他排队项。
        if (active.queueItemId !== null) {
          this.deps.cancelQueuedItem?.(active.queueItemId, "stopped");
        }
        return;
      }
      if (active.sessionId === null || active.interruptSent) {
        return;
      }
      active.interruptSent = true;
      active.onStop?.();
      void this.interruptQuietly(active.sessionId, active.turnId);
      return;
    }
    if (active.sessionId !== null && active.turnId === null) {
      // 还在本机队列里等（这个会话上一轮没结束）：撤掉，不用等轮到再开、再中断。
      this.deps.cancelQueued?.(active.sessionId);
      return;
    }
    if (active.sessionId === null || active.turnId === null || active.interruptSent) {
      return;
    }
    active.interruptSent = true;
    active.onStop?.();
    void this.interruptQuietly(active.sessionId, active.turnId);
  }

  private async interruptQuietly(sessionId: string, turnId: string): Promise<void> {
    try {
      await this.deps.interrupts.interrupt(sessionId, { turnId });
    } catch (error) {
      this.log({ event: "suduo.room_run.interrupt_failed", sessionId, message: logMessageOf(error) });
    }
  }

  private turnEvents(sessionId: string, startSeq: number): Array<EventEnvelope<string, JsonValue>> {
    const events: Array<EventEnvelope<string, JsonValue>> = [];
    let after = startSeq;
    while (events.length < this.eventsMax) {
      const pageSize = Math.min(EVENTS_PAGE, this.eventsMax - events.length);
      const page = this.deps.events.listAfter(sessionId, after, pageSize);
      if (page.length === 0) break;
      for (const record of page) {
        events.push(toEventEnvelope(record));
      }
      after = page.at(-1)!.seq;
      if (page.length < pageSize) break;
    }
    return events;
  }

  /**
   * 本回合的执行过程：只取 turnId 对得上的事件。房间任务会话里所有者自己发的消息（会话页只读，
   * 但旧版本 / 别的入口仍可能发）不属于这次任务，不能传到房间（ADR-0009「私有部分不变」）。
   */
  private collectEvents(
    sessionId: string,
    startSeq: number,
    turn: {
      turnId: string | null;
      clientTurnId: string | null;
      submittedEvent?: EventEnvelope<string, JsonValue> | null;
    },
  ): Array<EventEnvelope<string, JsonValue>> {
    const matched = this.turnEvents(sessionId, startSeq).filter((event) => belongsToTurn(event, turn));
    const submitted = turn.submittedEvent ?? null;
    if (submitted !== null && belongsToTurn(submitted, turn) && !matched.some((event) => event.seq === submitted.seq)) {
      matched.unshift(submitted);
    }
    return compactRunEvents(matched, this.ownerMessages());
  }

  /** 所有者的界面语言的字典：替 Agent 写进房间的固定文字、原因里的报错原文用它。 */
  private ownerMessages(): ServerMessages {
    return messagesFor(this.deps.ownerLocale());
  }

  /** 原因里嵌的报错原文：本机服务的报错按所有者的界面语言，其它（系统、第三方）用原文。 */
  private errorDetail(error: unknown): string {
    return errorTextOf(error)(this.ownerMessages());
  }

  /**
   * 回写结果。带执行过程发不出去时退一步不带执行过程再发一次（完整过程本机会话里有）；
   * 仍因远程暂不可用失败就记下来，下次同步再发——任务不会一直停在执行中。
   */
  private async report(runId: string, outcome: Exclude<Outcome, { kind: "abandoned" }>, context: AgentRunContextFields = {}): Promise<void> {
    let result = await this.deliver(runId, outcome, { retry: true }, context);
    const bare = withoutEvents(outcome);
    if (result !== "delivered" && bare !== outcome) {
      result = await this.deliver(runId, bare, { retry: false }, context);
    }
    if (result === "unavailable") {
      this.unreported.set(runId, { outcome: bare, context });
      this.scheduleRetrySync();
    } else {
      this.settled.add(runId);
    }
  }

  /**
   * 发一次结果；`retry` 时远程暂不可用按间隔重试。
   * unavailable = 远程暂不可用，或本机登录失效 / 服务地址变了（重新登录后能发）：记下来重发；
   * rejected = 远程不收（400 / 404 / 413 等：任务不存在、格式不符），重发也没用。
   */
  private async deliver(
    runId: string,
    outcome: Exclude<Outcome, { kind: "abandoned" }>,
    options: { retry: boolean },
    /** 外部讨论的读取说明（只有外部讨论有：老云端不认识这两项，其余房间不带）。 */
    context: AgentRunContextFields = {},
  ): Promise<ReportResult> {
    const attempt = () =>
      outcome.kind === "completed"
        ? this.deps.remote.completeAgentRun(runId, {
            replyBody: clipReply(withoutNul(outcome.reply), this.ownerMessages()),
            summary: withoutNul(summaryOf(outcome.reply)),
            events: outcome.events,
            ...context,
          })
        : this.deps.remote.finishAgentRun(runId, {
            status: outcome.kind,
            ...reasonFields(outcome.reason),
            ...(outcome.events === undefined ? {} : { events: outcome.events }),
            ...context,
          });
    const waits = options.retry ? this.reportRetryMs : [];
    for (let index = 0; ; index += 1) {
      try {
        await attempt();
        return "delivered";
      } catch (error) {
        const wait = waits[index];
        const rejected = isRejected(error);
        if (wait === undefined || rejected) {
          this.log({ event: "suduo.room_run.report_failed", runId, kind: outcome.kind, message: logMessageOf(error) });
          if (!rejected) {
            return "unavailable";
          }
          if (outcome.kind === "completed" && !isNotFound(error)) {
            // 远程不收这个回答（例如格式不符）：改成失败收尾，任务不至于一直停在执行中。
            return this.deliver(
              runId,
              {
                kind: "failed",
                reason: { code: "reply_rejected", params: { detail: this.errorDetail(error) } },
                events: outcome.events,
              },
              options,
              context,
            );
          }
          return "rejected";
        }
        await new Promise((resolve) => setTimeout(resolve, wait).unref());
      }
    }
  }

  /** 开始 / 回写失败后按退避安排一次同步（定时同步之外更快地重取）；已安排过就不重复。 */
  private scheduleRetrySync(): void {
    if (this.retryTimer !== null || this.stopped) {
      return;
    }
    const wait = this.startRetryMs[Math.min(this.startFailures, this.startRetryMs.length - 1)] ?? 60_000;
    this.startFailures += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.sync();
    }, wait);
    this.retryTimer.unref();
  }

  private log(line: Record<string, unknown>): void {
    (this.deps.log ?? ((value) => console.info(JSON.stringify(value))))(line);
  }
}

function toEventEnvelope(record: EventRecord): EventEnvelope<string, JsonValue> {
  return {
    schemaVersion: 1,
    seq: record.seq,
    eventId: record.eventId,
    sessionId: record.sessionId,
    source: record.source,
    type: record.type,
    payload: record.payload,
    threadRef: record.threadRef,
    turnRef: record.turnRef,
    ts: record.ts,
  };
}

function clipText(text: string, limit: number): string {
  const characters = Array.from(text);
  return characters.length > limit ? characters.slice(0, limit - 1).join("") + "…" : text;
}

function clipReply(reply: string, t: ServerMessages): string {
  if (reply.length <= REPLY_MAX) return reply;
  const note = t.room.replyClipped;
  return reply.slice(0, REPLY_MAX - note.length) + note;
}

/** 进度回写的字段：英文兜底文字 + code + 计数（没有计数时不带参数）。 */
function progressFields(tracker: RunProgressTracker): AgentRunProgressRequest {
  const { code, params } = tracker.progress();
  return {
    progress: withoutNul(agentRunProgressFallback(code, params)),
    progressCode: code,
    ...(Object.keys(params).length === 0 ? {} : { progressParams: params }),
  };
}

function customProgressFields<C extends AgentRunProgressCode>(
  code: C,
  params: AgentRunProgressParamMap[C],
): AgentRunProgressRequest {
  const values = params as AgentRunTextParams;
  return {
    progress: withoutNul(agentRunProgressFallback(code, params)),
    progressCode: code,
    ...(Object.keys(values).length === 0 ? {} : { progressParams: values }),
  };
}

function isApprovalEvent(type: string): boolean {
  return (
    type === "approval.requested" ||
    type === "approval.resolved" ||
    type === "approval.decided" ||
    type === "approval.withdrawn" ||
    type === "approval.orphaned" ||
    type === "approval.delivery-failed"
  );
}

/**
 * 原因回写的字段：code + 参数 + 英文兜底文字（中英双语技术设计 §4.3）。
 * 参数里的字符串（报错原文、路径）去掉 NUL、截到远程的上限；兜底文字按截过的参数生成，再截到上限。
 */
function reasonFields(reason: AgentRunReason): Pick<FinishAgentRunRequest, "reason" | "reasonCode" | "reasonParams"> {
  const params: AgentRunTextParams = {};
  for (const [key, value] of Object.entries(reason.params as AgentRunTextParams)) {
    params[key] = typeof value === "string" ? clipText(withoutNul(value), REASON_MAX) : value;
  }
  const clipped = { ...reason, params } as AgentRunReason;
  return {
    reason: clipText(withoutNul(agentRunReasonFallback(clipped.code, clipped.params)), REASON_MAX),
    reasonCode: reason.code,
    ...(Object.keys(params).length === 0 ? {} : { reasonParams: params }),
  };
}

/** 读取范围外（不是本项目接着的或接过的表）的标记：任务卡上单独说明，不算「打不开这一行」。 */
const OUT_OF_SCOPE = "out_of_scope";

/** 读不到外部讨论所属那一行时，任务卡上怎么说（需求 11.2「讨论任务里 Agent 所有者的状态」）。 */
function externalReadCode(error: unknown, connection: LarkConnectionDto["kind"]): AgentRunContextCode {
  if (error instanceof ApiError && error.details?.["reason"] === OUT_OF_SCOPE) return "owner_lark_not_in_board";
  const code = error instanceof ApiError ? error.code : null;
  if (code === "LARK_NOT_CONFIGURED" || code === "LARK_NOT_LOGGED_IN" || code === "LARK_NEEDS_RELOGIN") return "owner_lark_signed_out";
  if (code === "LARK_PERMISSION" || code === "LARK_NOT_FOUND" || code === "LARK_SITE_MISMATCH") return "owner_lark_no_access";
  if (code === null && (connection === "no_app" || connection === "signed_out" || connection === "needs_relogin")) return "owner_lark_signed_out";
  return "owner_lark_unavailable";
}

/** 话题：同一家 Agent、同一讨论、同一串回复（对应同一个房间任务会话）。 */
function topicKey(run: Pick<AgentRunSummaryDto, "agent" | "roomId" | "threadRootId">): string {
  return `${run.agent.id}\u0000${run.roomId}\u0000${run.threadRootId}`;
}

function compareQueued(a: AgentRunSummaryDto, b: AgentRunSummaryDto): number {
  const pa = a.queuePosition ?? Number.MAX_SAFE_INTEGER;
  const pb = b.queuePosition ?? Number.MAX_SAFE_INTEGER;
  if (pa !== pb) return pa - pb;
  return Date.parse(a.createdAt) - Date.parse(b.createdAt);
}

function isTerminal(type: string): boolean {
  return type === "turn.completed" || type === "turn.interrupted" || type === "turn.start-failed";
}

function turnStatus(payload: JsonValue): string | null {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const turn = payload["turn"];
  if (turn === null || typeof turn !== "object" || Array.isArray(turn)) return null;
  return typeof turn["status"] === "string" ? turn["status"] : null;
}

/** 本回合最后一条完整的助手消息（item.completed 里的 agentMessage）。 */
function lastAgentMessage(events: ReadonlyArray<EventEnvelope<string, JsonValue>>, turnId: string | null): string {
  let reply = "";
  for (const event of events) {
    if (event.type !== "item.completed" || event.turnRef?.turnId !== turnId) continue;
    const payload = event.payload;
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) continue;
    const item = payload["item"];
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    if (item["type"] === "agentMessage" && typeof item["text"] === "string" && item["text"].trim() !== "") {
      reply = item["text"];
    }
  }
  return reply;
}

/** 本回合的事件；用户消息（message.submitted）还没有 turnRef，按 clientTurnId 认。 */
function belongsToTurn(
  event: EventEnvelope<string, JsonValue>,
  turn: { turnId: string | null; clientTurnId: string | null },
): boolean {
  if (event.turnRef !== null && event.turnRef !== undefined) {
    return event.turnRef.turnId === turn.turnId;
  }
  const payload = event.payload;
  return (
    event.type === "message.submitted" &&
    turn.clientTurnId !== null &&
    payload !== null &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    payload["clientTurnId"] === turn.clientTurnId
  );
}

function withoutEvents(outcome: Exclude<Outcome, { kind: "abandoned" }>): Exclude<Outcome, { kind: "abandoned" }> {
  if (outcome.events === undefined || outcome.events.length === 0) return outcome;
  return outcome.kind === "completed" ? { ...outcome, events: [] } : { kind: outcome.kind, reason: outcome.reason };
}

/** 远程没有这条任务（或已不归本机 Agent）：结果不用再发。 */
function isNotFound(error: unknown): boolean {
  return (error as { statusCode?: unknown }).statusCode === 404;
}

/**
 * 远程明确不收（重发也没用）。登录失效（401 / 403）与本机报的「未配置 / 服务地址已变更」（409）
 * 不算：重新登录后能发，按暂不可用记下来重发。
 */
function isRejected(error: unknown): boolean {
  const { statusCode: status, code } = error as { statusCode?: unknown; code?: unknown };
  if (code === "AUTH_INVALID" || code === "REMOTE_SERVICE_NOT_CONFIGURED") return false;
  return (
    typeof status === "number" &&
    status >= 400 &&
    status < 500 &&
    status !== 401 &&
    status !== 403 &&
    status !== 408 &&
    status !== 409 &&
    status !== 429
  );
}

/** 日志里的报错说明：本机日志不翻译，`ApiError` 等按字典生成的取英文，其它用原文。 */
function logMessageOf(error: unknown): string {
  return errorTextOf(error)(messagesFor("en"));
}
