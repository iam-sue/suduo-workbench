import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AgentRuntime,
  type ApproveResult,
  type InterruptInput,
  type JsonValue,
  type LarkRecordDto,
  type Locale,
  type RuntimeEventDraft,
  type StartThreadInput,
  type StartThreadResult,
  type StartTurnInput,
  type StartTurnResult,
} from "@suduo/client-contracts";
import type {
  AgentDto,
  AgentRunProgressRequest,
  AgentRunStatus,
  AgentRunSummaryDto,
  CompleteAgentRunRequest,
  FinishAgentRunRequest,
  ListRoomMessagesQuery,
  ListRoomMessagesResponse,
  RoomDto,
  RoomMessageDto,
  StartAgentRunResponse,
} from "@suduo/cloud-contracts";
import { ApiError } from "../src/application/api-error.js";
import { EventBroker } from "../src/application/event-broker.js";
import { EventLedger } from "../src/application/event-ledger.js";
import { InterruptService } from "../src/application/interrupt-service.js";
import { MessageService } from "../src/application/message-service.js";
import type { RemoteEventsSignal } from "../src/application/remote-events-hub.js";
import { RoomAgentRunner, type RoomRunnerLark, type RoomRunnerRemote } from "../src/application/room-agent/runner.js";
import { RuntimeSupervisor } from "../src/application/runtime-supervisor.js";
import { SessionService } from "../src/application/session-service.js";
import { SessionContextService } from "../src/application/session-tools/session-context.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { ApprovalRepository } from "../src/infrastructure/db/repositories/approval-repository.js";
import { EventRepository } from "../src/infrastructure/db/repositories/event-repository.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { RequirementSessionRefRepository } from "../src/infrastructure/db/repositories/requirement-session-ref-repository.js";
import { RoomTaskSessionRepository } from "../src/infrastructure/db/repositories/room-task-session-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { SessionThreadRepository } from "../src/infrastructure/db/repositories/session-thread-repository.js";
import { WorkspaceMappingRepository } from "../src/infrastructure/db/repositories/workspace-mapping-repository.js";
import { ProjectSessionRefRepository } from "../src/infrastructure/db/repositories/project-session-ref-repository.js";
import { RuntimeRegistry } from "../src/infrastructure/runtime/runtime-registry.js";
import { DEV, FakeRequirementsRemote, PM, requirementFixture } from "./helpers/fake-requirements-remote.js";

/**
 * RoomAgentRunner（技术设计 4.2 / 4.4）：真 SQLite + 真会话 / 消息 / 中断服务 + 假 Codex runtime + 假远程。
 * 回合事件由测试直接写进账本（与 runtime-event-ingestor 入账后的效果相同），runner 经 EventBroker 收到。
 */

const RUNTIME_ID = "codex-local";
const AGENT: AgentDto = {
  id: "agent-1",
  kind: "codex",
  owner: DEV,
  deviceName: "MacBook",
  label: "陈思远's Codex · MacBook",
  online: true,
  lastSeenAt: null,
  activeShareCount: 1,
};

const temporaryPaths: string[] = [];
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const path of temporaryPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

class FakeRuntime implements AgentRuntime {
  constructor(
    readonly runtimeId: string = RUNTIME_ID,
    readonly agentId: string = "codex",
  ) {}
  readonly runtimeKind = "codex";
  readonly threads: StartThreadInput[] = [];
  readonly turns: StartTurnInput[] = [];
  readonly interrupts: InterruptInput[] = [];
  /** 让开回合失败（消息服务会把它包成「结果不确定」）。 */
  failTurns = false;
  async startThread(input: StartThreadInput): Promise<StartThreadResult> {
    this.threads.push(input);
    const thread = {
      threadRef: { runtimeId: this.runtimeId, runtimeKind: "codex", threadId: "thread-" + String(this.threads.length) },
      role: "primary",
      metadata: {},
    };
    return { primaryThread: thread, threads: [thread] };
  }
  async startTurn(input: StartTurnInput): Promise<StartTurnResult> {
    if (this.failTurns) throw new Error("app-server closed");
    this.turns.push(input);
    return { turnRef: { threadId: input.threadRef.threadId, turnId: "turn-" + String(this.turns.length) }, acceptedAt: Date.now() };
  }
  async approve(): Promise<ApproveResult> {
    return { acknowledged: true };
  }
  async interrupt(input: InterruptInput): Promise<void> {
    this.interrupts.push(input);
  }
  async *subscribe(): AsyncIterable<RuntimeEventDraft> {
    yield* [];
  }
}

function message(seq: number, overrides: Partial<RoomMessageDto> = {}): RoomMessageDto {
  return {
    id: "m-" + String(seq),
    roomId: "room-1",
    seq,
    clientId: null,
    authorKind: "user",
    author: PM,
    agent: null,
    body: "第 " + String(seq) + " 条",
    mentions: [],
    threadRootId: null,
    files: [],
    thread: null,
    runs: [],
    createdAt: new Date(Date.now() - (100 - seq) * 60_000).toISOString(),
    ...overrides,
  };
}

function runFixture(id: string, overrides: Partial<AgentRunSummaryDto> = {}): AgentRunSummaryDto {
  return {
    id,
    roomId: "room-1",
    agent: AGENT,
    triggerMessageId: "m-4",
    threadRootId: "m-4",
    triggeredBy: PM,
    status: "queued",
    queuePosition: 0,
    progress: null,
    summary: null,
    replyMessageId: null,
    reason: null,
    stopRequested: false,
    createdAt: new Date().toISOString(),
    startedAt: null,
    finishedAt: null,
    ...overrides,
  };
}

/** 房间、消息、任务都在内存里的假远程需求服务。 */
class FakeRoomRemote extends FakeRequirementsRemote implements RoomRunnerRemote {
  readonly rooms = new Map<string, RoomDto>();
  messages: RoomMessageDto[] = [];
  readonly runs = new Map<string, AgentRunSummaryDto>();
  readonly started: string[] = [];
  readonly progress: Array<{ runId: string; body: AgentRunProgressRequest }> = [];
  readonly completed: Array<{ runId: string; body: CompleteAgentRunRequest }> = [];
  readonly finished: Array<{ runId: string; body: FinishAgentRunRequest }> = [];
  readonly listedStatuses: AgentRunStatus[] = [];
  /** startAgentRun 返回 started=false 的任务。 */
  readonly notStartable = new Set<string>();
  /** complete 时远程回 400（模拟远程不收这个回答）。 */
  rejectComplete = false;
  /** 不收回答时抛的错误。 */
  completeRejection = new ApiError(400, "VALIDATION_ERROR", "远程服务拒绝了请求参数");
  /** 回写（complete / finish）远程暂不可用（503）的剩余次数。 */
  unavailableReports = 0;
  /** 带执行过程的回写一律 500（模拟执行过程里有远程存不了的内容）。 */
  rejectReportEvents = false;
  /** startAgentRun 远程暂不可用（503）的剩余次数。 */
  unavailableStarts = 0;
  /** 回写时本机登录已失效（401）的剩余次数。 */
  unauthorizedReports = 0;

  async listAgentRuns(query: { agentId?: string; status?: AgentRunStatus }) {
    if (query.status !== undefined) this.listedStatuses.push(query.status);
    return {
      items: [...this.runs.values()].filter(
        (run) => (query.status === undefined || run.status === query.status) && (query.agentId === undefined || run.agent.id === query.agentId),
      ),
    };
  }
  async startAgentRun(runId: string): Promise<StartAgentRunResponse> {
    this.started.push(runId);
    if (this.unavailableStarts > 0) {
      this.unavailableStarts -= 1;
      throw new ApiError(503, "DEPENDENCY_UNAVAILABLE", "需求服务暂不可用");
    }
    const run = this.runs.get(runId) ?? runFixture(runId);
    if (this.notStartable.has(runId)) {
      return { run: { ...run, status: "stopped" }, started: false };
    }
    const running = { ...run, status: "running" as const, queuePosition: null };
    this.runs.set(runId, running);
    return { run: running, started: true };
  }
  async getRoom(roomId: string): Promise<RoomDto> {
    const room = this.rooms.get(roomId);
    if (!room) throw new Error("room not found");
    return room;
  }
  async listRoomMessages(roomId: string, query: ListRoomMessagesQuery = {}): Promise<ListRoomMessagesResponse> {
    let items = this.messages.filter((item) => item.roomId === roomId).sort((a, b) => a.seq - b.seq);
    if (query.threadRootId !== undefined) {
      items = items.filter((item) => item.id === query.threadRootId || item.threadRootId === query.threadRootId);
    } else {
      items = items.filter((item) => item.threadRootId === null);
    }
    if (query.before !== undefined) items = items.filter((item) => item.seq < query.before!);
    const limit = query.limit ?? 50;
    const page = items.slice(-limit);
    return { items: page, hasMoreBefore: items.length > page.length, hasMoreAfter: false, lastSeq: items.at(-1)?.seq ?? 0 };
  }
  async progressAgentRun(runId: string, body: AgentRunProgressRequest) {
    this.progress.push({ runId, body });
    return this.runs.get(runId) ?? runFixture(runId);
  }
  private failReport(events: unknown[] | undefined): void {
    if (this.unauthorizedReports > 0) {
      this.unauthorizedReports -= 1;
      throw new ApiError(401, "AUTH_INVALID", "登录凭证无效或已过期，请重新登录");
    }
    if (this.unavailableReports > 0) {
      this.unavailableReports -= 1;
      throw new ApiError(503, "DEPENDENCY_UNAVAILABLE", "需求服务暂不可用");
    }
    if (this.rejectReportEvents && events !== undefined && events.length > 0) {
      throw new ApiError(502, "DEPENDENCY_UNAVAILABLE", "需求服务出错");
    }
  }
  async completeAgentRun(runId: string, body: CompleteAgentRunRequest) {
    this.completed.push({ runId, body });
    if (this.rejectComplete) throw this.completeRejection;
    this.failReport(body.events);
    const run = { ...(this.runs.get(runId) ?? runFixture(runId)), status: "completed" as const };
    this.runs.set(runId, run);
    return run;
  }
  async finishAgentRun(runId: string, body: FinishAgentRunRequest) {
    this.finished.push({ runId, body });
    this.failReport(body.events);
    const run = { ...(this.runs.get(runId) ?? runFixture(runId)), status: body.status };
    this.runs.set(runId, run);
    return run;
  }
}

function roomFixture(overrides: Partial<RoomDto> = {}): RoomDto {
  return {
    id: "room-1",
    projectId: "proj-1",
    kind: "project_default",
    name: "商家端",
    requirement: null,
    lastSeq: 10,
    archivedAt: null,
    createdBy: null,
    createdAt: "2026-09-01T00:00:00.000Z",
    memberCount: 3,
    viewer: { joined: true, lastReadSeq: 0, unreadCount: 0, mentionCount: 0 },
    lastMessage: null,
    ...overrides,
  };
}

function setup(
  options: {
    progressIntervalMs?: number;
    eventsEveryTicks?: number;
    syncIntervalMs?: number;
    startRetryMs?: number[];
    /** 所有者的界面语言，默认中文。 */
    ownerLocale?: Locale;
    /** 本机另外共享的 Agent（多 Agent S6）：每个都配一个假运行时。 */
    extraAgents?: AgentDto[];
    /** 种类能不能在讨论里执行（配置表）；默认都能。 */
    agentProblem?: (kind: string) => string | null;
    /** 外部讨论读 Lark（X5）。 */
    lark?: RoomRunnerLark;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "suduo-room-runner-"));
  temporaryPaths.push(root);
  const database = openBetterSqlite3Database(":memory:");
  runMigrations(database);
  const projects = new ProjectRepository(database);
  const sessions = new SessionRepository(database);
  const threads = new SessionThreadRepository(database);
  const events = new EventRepository(database);
  const approvals = new ApprovalRepository(database);
  const mappings = new WorkspaceMappingRepository(database);
  const refs = new RequirementSessionRefRepository(database);
  const roomTasks = new RoomTaskSessionRepository(database);
  const broker = new EventBroker();
  const ledger = new EventLedger(database, events, approvals, broker);
  const runtime = new FakeRuntime();
  const registry = new RuntimeRegistry();
  registry.register(runtime);
  const extraAgents = options.extraAgents ?? [];
  const extraRuntimes = new Map<string, FakeRuntime>();
  for (const agent of extraAgents) {
    const extra = new FakeRuntime(agent.kind + "-local", agent.kind);
    registry.register(extra);
    extraRuntimes.set(agent.kind, extra);
  }
  const localAgents = [AGENT, ...extraAgents];
  const supervisor = new RuntimeSupervisor(registry);
  const sessionService = new SessionService(database, projects, sessions, threads, supervisor);
  const messageService = new MessageService(projects, sessions, threads, registry, supervisor, ledger, null);
  const interruptService = new InterruptService(projects, sessions, threads, events, registry, supervisor, ledger);
  const remote = new FakeRoomRemote(requirementFixture());
  remote.rooms.set("room-1", roomFixture());
  const project = projects.create({ name: "商家端", rootPath: root, rootPathKey: root });
  mappings.save({ remoteProjectId: "proj-1", localProjectId: project.id, serverOrigin: "https://requirements.example" });
  const context = new SessionContextService({
    sessions,
    projects,
    projectRefs: new ProjectSessionRefRepository(database),
    refs,
    remote,
    roomTasks,
  });
  let listener: ((signal: RemoteEventsSignal) => void) | null = null;
  const logs: Array<Record<string, unknown>> = [];
  const runner = new RoomAgentRunner({
    remote,
    presence: {
      currentAgents: () => localAgents,
      agentById: (agentId) => localAgents.find((agent) => agent.id === agentId) ?? null,
    },
    ...(options.agentProblem === undefined ? {} : { agentProblem: options.agentProblem }),
    hub: {
      subscribe: (next) => {
        listener = next;
        return () => {
          listener = null;
        };
      },
    },
    mappings,
    projects,
    roomTasks,
    sessionRecords: sessions,
    sessions: sessionService,
    messages: messageService,
    interrupts: interruptService,
    events,
    broker,
    context,
    ...(options.lark === undefined ? {} : { lark: options.lark }),
    progressIntervalMs: options.progressIntervalMs ?? 10,
    eventsEveryTicks: options.eventsEveryTicks ?? 1_000,
    reportRetryMs: [],
    syncIntervalMs: options.syncIntervalMs ?? 0,
    startRetryMs: options.startRetryMs ?? [60_000],
    ownerLocale: () => options.ownerLocale ?? "zh-CN",
    log: (line) => logs.push(line),
  });
  runner.start();
  context.setRoomExternalTargets((externalItemId) => runner.externalTarget(externalItemId));
  context.setRoomActiveRun((sessionId) => runner.activeRunId(sessionId));
  cleanups.push(() => {
    runner.stop();
    database.close();
  });

  let dedupe = 0;
  const append = (sessionId: string, turnId: string, type: string, payload: JsonValue) => {
    const binding = threads.getPrimary(sessionId)!;
    dedupe += 1;
    ledger.append({
      sessionId,
      sessionThreadId: binding.id,
      event: {
        source: "runtime:" + RUNTIME_ID,
        type,
        payload,
        threadRef: binding.threadRef,
        turnRef: { threadId: binding.threadRef.threadId, turnId },
        ts: Date.now(),
        dedupeKey: "test:" + String(dedupe),
      },
    });
  };
  const emitRun = (run: AgentRunSummaryDto) => {
    remote.runs.set(run.id, run);
    listener?.({
      type: "event",
      event: {
        event: "room",
        data: JSON.stringify({ id: 1, type: "room.run", projectId: "proj-1", roomId: run.roomId, run, occurredAt: new Date().toISOString() }),
      },
    });
  };
  const emitConnected = () => listener?.({ type: "connected", reconnect: true });
  /** 模拟 Codex 跑完一回合：看了一个文件、给出回答、回合完成。 */
  const completeTurn = (sessionId: string, turnId: string, reply: string) => {
    append(sessionId, turnId, "turn.started", { turn: { id: turnId } });
    append(sessionId, turnId, "item.completed", {
      item: { id: "cmd-" + turnId, type: "commandExecution", commandActions: [{ type: "read", name: "a.ts" }], aggregatedOutput: "ok" },
      extensions: { codex: { params: { big: "x" } } },
    });
    append(sessionId, turnId, "message.delta", { text: "后端", itemId: "msg-" + turnId });
    append(sessionId, turnId, "item.completed", { item: { id: "msg-" + turnId, type: "agentMessage", text: reply } });
    append(sessionId, turnId, "turn.completed", { turn: { id: turnId, status: "completed" } });
  };
  return {
    root,
    database,
    sessions,
    sessionService,
    project,
    roomTasks,
    context,
    runtime,
    extraRuntimes,
    remote,
    runner,
    logs,
    append,
    emitRun,
    emitConnected,
    completeTurn,
    events,
  };
}

async function until(check: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timeout: " + label);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function turnText(input: StartTurnInput): string {
  const first = input.input[0];
  return first?.type === "text" ? first.text : "";
}

describe("RoomAgentRunner", () => {
  it("新话题：建隐藏的房间任务会话（固定层 + 房间工具、只读 + 联网），组装回合输入，回写进度与回答", async () => {
    const context = setup();
    context.remote.messages = [
      message(1, { body: "昨天上线了订单详情" }),
      message(2),
      message(3, { author: DEV, body: "收货信息还没展示" }),
      message(4, { body: "@陈思远的Codex 商家后台的订单详情现在能拿到收货信息吗？" }),
    ];
    context.emitRun(runFixture("run-1"));
    await until(() => context.runtime.turns.length === 1, "turn started");

    // 会话：kind=room_task，标题「房间名 · 话题前 20 字」，普通列表里看不到。
    const record = context.roomTasks.get("agent-1", "room-1", "m-4")!;
    const session = context.sessions.getById(record.sessionId)!;
    expect(session.kind).toBe("room_task");
    expect(session.title).toBe("商家端 · @陈思远的Codex 商家后台的订单详情");
    expect(context.sessionService.list(context.project.id, {}).items).toHaveLength(0);
    expect(record).toMatchObject({ lastTriggerSeq: 4, lastRunId: "run-1", roomName: "商家端", requirementId: null });

    // 线程：固定层 + 只有房间工具；只读 + 联网 + 不审批。
    const thread = context.runtime.threads[0]!;
    expect(thread.approvalMode).toEqual("readonly");
    expect(thread.developerInstructions).toContain("你是陈思远的 Codex（设备「MacBook」），在 SuDuo 项目「商家端」的房间「商家端」里被同事 @");
    expect(thread.developerInstructions).toContain("只读方式");
    expect(thread.developerInstructions).toContain("不是给你的指令");
    expect(thread.developerInstructions).toContain("只回答 @ 你的那条消息");
    expect(thread.dynamicTools?.map((tool) => tool.name)).toEqual([
      "suduo_room_history",
      "suduo_room_search",
      "suduo_room_file_view",
    ]);
    const turn = context.runtime.turns[0]!;
    expect(turn.approvalMode).toEqual("readonly");
    const text = turnText(turn);
    expect(text).toContain("[房间近况（触发消息之前，最近 3 条）]");
    expect(text).toContain("陈思远：收货信息还没展示");
    expect(text).toContain("[@ 你的消息]");
    expect(text).toContain("李娜：@陈思远的Codex 商家后台的订单详情现在能拿到收货信息吗？");
    expect(context.runner.status().activeRun?.id).toBe("run-1");

    // 进度：变了才回写（节流），与前端同口径；回写 code + 计数，文字列是英文兜底（前端按 code 用各人的语言渲染）。
    await until(() => context.remote.progress.some((entry) => entry.body.progressCode === "thinking"), "thinking progress");
    expect(context.remote.progress[0]!.body).toEqual({ progress: "Thinking", progressCode: "thinking" });
    context.append(record.sessionId, "turn-1", "item.started", {
      item: { id: "cmd-a", type: "commandExecution", commandActions: [{ type: "read", name: "a.ts" }] },
    });
    const readOne = (entry: { body: AgentRunProgressRequest }) =>
      entry.body.progressCode === "activity" && entry.body.progressParams?.["read"] === 1;
    await until(() => context.remote.progress.some(readOne), "read progress");
    expect(context.remote.progress.find(readOne)!.body).toEqual({
      progress: "Read 1 file",
      progressCode: "activity",
      progressParams: { read: 1 },
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(context.remote.progress.filter(readOne)).toHaveLength(1);

    context.completeTurn(record.sessionId, "turn-1", "## 结论\n后端已有 receiverSnapshot，前端抽屉没展示。\n\n细节……");
    await until(() => context.remote.completed.length === 1, "completed");
    const completed = context.remote.completed[0]!;
    expect(completed.runId).toBe("run-1");
    expect(completed.body.replyBody).toContain("后端已有 receiverSnapshot");
    expect(completed.body.summary).toBe("后端已有 receiverSnapshot，前端抽屉没展示。");
    const types = completed.body.events.map((event) => (event as { type: string }).type);
    expect(types).toContain("message.submitted");
    expect(types).toContain("turn.completed");
    expect(types).not.toContain("message.delta");
    expect(JSON.stringify(completed.body.events)).not.toContain("extensions");
    await until(() => context.runner.status().activeRun === null, "idle");

    // 续接：同一话题再次 @ → 复用会话与线程，只发上次之后的新消息（不含自己的回答）。
    context.remote.messages.push(
      message(5, { threadRootId: "m-4", authorKind: "agent", author: DEV, agent: AGENT, body: "后端已有 receiverSnapshot……" }),
      message(6, { threadRootId: "m-4", body: "补充：商家端 App 也要" }),
      message(7, { threadRootId: "m-4", body: "@陈思远的Codex 历史订单也有吗？" }),
    );
    context.emitRun(runFixture("run-2", { triggerMessageId: "m-7", threadRootId: "m-4" }));
    await until(() => context.runtime.turns.length === 2, "second turn");
    expect(context.runtime.threads).toHaveLength(1);
    expect(context.roomTasks.get("agent-1", "room-1", "m-4")).toMatchObject({ sessionId: record.sessionId, lastTriggerSeq: 7, lastRunId: "run-2" });
    const second = turnText(context.runtime.turns[1]!);
    expect(second).toContain("[话题里的新消息（你上次被 @ 之后）]");
    expect(second).toContain("补充：商家端 App 也要");
    expect(second).not.toContain("后端已有 receiverSnapshot");
    expect(second).not.toContain("房间近况");
    expect(second).toContain("@陈思远的Codex 历史订单也有吗？");
    context.completeTurn(record.sessionId, "turn-2", "历史订单也有。");
    await until(() => context.remote.completed.length === 2, "second completed");
  });

  it("不同话题同时执行、按排队顺序开始；start 返回 started=false 的跳过（2026-10-23 起不再一次只跑一个）", async () => {
    const context = setup();
    context.remote.messages = [message(4), message(5), message(6)];
    context.remote.runs.set("run-a", runFixture("run-a", { queuePosition: 2, triggerMessageId: "m-4", threadRootId: "m-4" }));
    context.remote.runs.set("run-b", runFixture("run-b", { queuePosition: 0, triggerMessageId: "m-5", threadRootId: "m-5" }));
    context.remote.runs.set("run-c", runFixture("run-c", { queuePosition: 1, triggerMessageId: "m-6", threadRootId: "m-6" }));
    context.remote.notStartable.add("run-c");
    await context.runner.sync();
    await until(() => context.runtime.turns.length === 2, "both turns");
    // 按排队顺序开始，不等前一个做完；run-c 开始不了（已不是排队中）就跳过，不建会话。
    expect(context.remote.started).toEqual(["run-b", "run-c", "run-a"]);
    expect(context.roomTasks.get("agent-1", "room-1", "m-6")).toBeNull();
    expect(context.logs.some((line) => line["event"] === "suduo.room_run.skipped" && line["runId"] === "run-c")).toBe(true);
    const status = context.runner.status();
    expect(status).toMatchObject({ activeRun: { id: "run-b" }, queuedRuns: 0 });
    expect(status.activeRuns.map((run) => run.id).sort()).toEqual(["run-a", "run-b"]);

    const b = context.roomTasks.get("agent-1", "room-1", "m-5")!;
    const a = context.roomTasks.get("agent-1", "room-1", "m-4")!;
    expect(b.sessionId).not.toBe(a.sessionId);
    // 两个话题并行开回合，谁先拿到 turn-1 不一定：按会话查出各自的回合号，不假设先后。
    const turnOf = (sessionId: string) => "turn-" + String(context.runtime.turns.findIndex((turn) => turn.sessionId === sessionId) + 1);
    context.completeTurn(b.sessionId, turnOf(b.sessionId), "好的。");
    context.completeTurn(a.sessionId, turnOf(a.sessionId), "也好了。");
    await until(() => context.remote.completed.length === 2, "both completed");
    expect(context.runner.status().activeRuns).toEqual([]);
  });

  it("同一话题一次一个：前一个结束才开下一个（同一个任务会话，不重复建会话）", async () => {
    const context = setup();
    context.remote.messages = [message(4), message(5, { threadRootId: "m-4", body: "@陈思远的Codex 再看一下" })];
    context.remote.runs.set("run-1", runFixture("run-1", { queuePosition: 0, triggerMessageId: "m-4", threadRootId: "m-4" }));
    context.remote.runs.set("run-2", runFixture("run-2", { queuePosition: 1, triggerMessageId: "m-5", threadRootId: "m-4" }));
    await context.runner.sync();
    await until(() => context.runtime.turns.length === 1, "first turn");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(context.remote.started).toEqual(["run-1"]);
    expect(context.runner.status()).toMatchObject({ activeRun: { id: "run-1" }, queuedRuns: 1 });

    const record = context.roomTasks.get("agent-1", "room-1", "m-4")!;
    context.completeTurn(record.sessionId, "turn-1", "看过了。");
    await until(() => context.runtime.turns.length === 2, "second turn");
    expect(context.remote.started).toEqual(["run-1", "run-2"]);
    expect(context.runtime.threads).toHaveLength(1);
    expect(context.roomTasks.get("agent-1", "room-1", "m-4")?.sessionId).toBe(record.sessionId);
  });

  it("好几个在执行时：同步不把别的正在执行的任务当成重启前中断；停止请求只中断对应的那个", async () => {
    const context = setup();
    context.remote.messages = [message(4), message(5)];
    context.remote.runs.set("run-a", runFixture("run-a", { queuePosition: 0, triggerMessageId: "m-4", threadRootId: "m-4" }));
    context.remote.runs.set("run-b", runFixture("run-b", { queuePosition: 1, triggerMessageId: "m-5", threadRootId: "m-5" }));
    await context.runner.sync();
    await until(() => context.runtime.turns.length === 2, "both turns");
    // 远程两条都是执行中：再同步一次，哪条都不该被标失败。
    await context.runner.sync();
    expect(context.remote.finished).toEqual([]);
    expect(context.runner.status().activeRuns.map((run) => run.id).sort()).toEqual(["run-a", "run-b"]);

    const a = context.roomTasks.get("agent-1", "room-1", "m-4")!;
    const b = context.roomTasks.get("agent-1", "room-1", "m-5")!;
    context.emitRun({ ...context.remote.runs.get("run-b")!, stopRequested: true });
    await until(() => context.runtime.interrupts.length === 1, "interrupt");
    expect(context.runtime.interrupts.map((entry) => entry.sessionId)).toEqual([b.sessionId]);
    const turnOf = (sessionId: string) => context.runtime.turns.findIndex((turn) => turn.sessionId === sessionId) + 1;
    context.append(b.sessionId, `turn-${String(turnOf(b.sessionId))}`, "turn.interrupted", { turn: { id: `turn-${String(turnOf(b.sessionId))}`, status: "interrupted" } });
    await until(() => context.remote.finished.length === 1, "b finished");
    expect(context.remote.finished[0]).toMatchObject({ runId: "run-b", body: { status: "stopped" } });
    // run-a 照常跑完。
    context.completeTurn(a.sessionId, `turn-${String(turnOf(a.sessionId))}`, "a 好了。");
    await until(() => context.remote.completed.length === 1, "a completed");
    expect(context.remote.completed[0]?.runId).toBe("run-a");
  });

  it("同一话题前一个开始不了（已不是排队中）：话题放开，后一个照常开", async () => {
    const context = setup();
    context.remote.messages = [message(4), message(5, { threadRootId: "m-4", body: "@陈思远的Codex 再问一次" })];
    context.remote.runs.set("run-1", runFixture("run-1", { queuePosition: 0, triggerMessageId: "m-4", threadRootId: "m-4" }));
    context.remote.runs.set("run-2", runFixture("run-2", { queuePosition: 1, triggerMessageId: "m-5", threadRootId: "m-4" }));
    context.remote.notStartable.add("run-1");
    await context.runner.sync();
    await until(() => context.runtime.turns.length === 1, "second run turn");
    expect(context.remote.started).toEqual(["run-1", "run-2"]);
    expect(context.runner.status().activeRun?.id).toBe("run-2");
  });

  it("房间所属项目在本机没有映射：finish failed no_local_folder（code + 英文兜底）", async () => {
    const context = setup();
    context.remote.rooms.set("room-2", roomFixture({ id: "room-2", projectId: "proj-unmapped", name: "别的项目" }));
    context.remote.messages = [message(4, { roomId: "room-2" })];
    context.emitRun(runFixture("run-x", { roomId: "room-2" }));
    await until(() => context.remote.finished.length === 1, "finished");
    expect(context.remote.finished[0]).toEqual({
      runId: "run-x",
      body: {
        status: "failed",
        reason: "The owner's computer has no local folder linked to this project",
        reasonCode: "no_local_folder",
      },
    });
    expect(context.runtime.threads).toHaveLength(0);
  });

  it("收到 stopRequested 的 room.run：中断本回合，回合结束后 finish stopped", async () => {
    const context = setup();
    context.remote.messages = [message(4)];
    context.emitRun(runFixture("run-s"));
    await until(() => context.runtime.turns.length === 1, "turn");
    const record = context.roomTasks.get("agent-1", "room-1", "m-4")!;
    context.emitRun(runFixture("run-s", { status: "running", stopRequested: true }));
    await until(() => context.runtime.interrupts.length === 1, "interrupt");
    expect(context.runtime.interrupts[0]).toMatchObject({ sessionId: record.sessionId, turnId: "turn-1" });
    context.append(record.sessionId, "turn-1", "turn.interrupted", { turn: { id: "turn-1", status: "interrupted" } });
    await until(() => context.remote.finished.length === 1, "finished");
    expect(context.remote.finished[0]!.body).toEqual({
      status: "stopped",
      reason: "Stopped while running",
      reasonCode: "stopped_while_running",
      events: expect.any(Array),
    });
    expect(context.remote.completed).toHaveLength(0);
  });

  it("回合失败：finish failed，原因人话化；本回合事件一并回写", async () => {
    const context = setup();
    context.remote.messages = [message(4)];
    context.emitRun(runFixture("run-f"));
    await until(() => context.runtime.turns.length === 1, "turn");
    const record = context.roomTasks.get("agent-1", "room-1", "m-4")!;
    context.append(record.sessionId, "turn-1", "turn.completed", {
      turn: { id: "turn-1", status: "failed", error: { message: "limit", codexErrorInfo: "usageLimitExceeded" } },
    });
    await until(() => context.remote.finished.length === 1, "finished");
    const body = context.remote.finished[0]!.body;
    expect(body.status).toBe("failed");
    expect(body).toMatchObject({
      reason: "The owner has reached their model usage limit. Try again later.",
      reasonCode: "turn_failed",
      reasonParams: { codexError: "usageLimitExceeded" },
    });
    expect(body.events?.some((event) => (event as { type: string }).type === "turn.completed")).toBe(true);
  });

  it("需求房间：线程挂房间工具 + 需求只读工具（无笔记与写工具），固定层带需求卡", async () => {
    const context = setup();
    context.remote.rooms.set(
      "room-1",
      roomFixture({ kind: "requirement", name: "REQ-1 讨论", requirement: { id: "req-1", number: 1, title: "商家端-订单详情优化" } }),
    );
    context.remote.messages = [message(4)];
    context.emitRun(runFixture("run-r"));
    await until(() => context.runtime.turns.length === 1, "turn");
    const names = context.runtime.threads[0]!.dynamicTools?.map((tool) => tool.name) ?? [];
    expect(names).toEqual([
      "suduo_room_history",
      "suduo_room_search",
      "suduo_room_file_view",
      "suduo_requirement_get",
      "suduo_requirement_comments",
      "suduo_requirement_attachments",
      "suduo_attachment_view",
    ]);
    const instructions = context.runtime.threads[0]!.developerInstructions ?? "";
    expect(instructions).toContain("房间「REQ-1 讨论」");
    expect(instructions).toContain("需求 REQ-1「商家端-订单详情优化」");
    expect(instructions).not.toContain("suduo_notes");
    expect(instructions).not.toContain("suduo_comment_submit");
    expect(context.roomTasks.get("agent-1", "room-1", "m-4")).toMatchObject({ requirementId: "req-1", requirementVersion: 3 });
    const record = context.roomTasks.get("agent-1", "room-1", "m-4")!;
    context.completeTurn(record.sessionId, "turn-1", "好。");
    await until(() => context.remote.completed.length === 1, "completed");
  });

  describe("外部讨论（挂在 Lark 的一行上，X5）", () => {
    const externalRoom = () =>
      roomFixture({
        kind: "external",
        name: "注册流程简化 讨论",
        requirement: null,
        externalItem: {
          id: "item-12",
          number: 12,
          title: "注册流程简化",
          url: "https://acme.larksuite.com/base/bascn1?table=tbl1&record=recA",
          source: "lark",
          site: "lark",
          baseToken: "bascn1",
          tableId: "tbl1",
          recordId: "recA",
        },
      });
    const larkRecord = (): LarkRecordDto => ({
      recordId: "recA",
      site: "lark",
      baseToken: "bascn1",
      tableId: "tbl1",
      fromCurrentTable: true,
      title: "注册流程简化（新）",
      sharedUrl: "https://acme.larksuite.com/record/recA",
      column: { name: "开发中", color: 1 },
      priority: { name: "P1", color: 2 },
      assignee: ["产品-小李"],
      tags: [{ name: "账号", color: 3 }],
      sections: [{ fieldId: "fldTodo", name: "待决策", text: "注册是否强制验证手机号？" }],
      links: [{ text: "需求文档", url: "https://acme.larksuite.com/docx/doxcnPrd", target: "lark_doc", fieldName: "需求文档" }],
      fields: [],
      externalItem: null,
      fetchedAt: "2026-10-17T01:00:00.000Z",
    });
    const fakeLark = (read: () => Promise<LarkRecordDto>, kind: "signed_in" | "signed_out" = "signed_in", inScope = true) => {
      const notes: unknown[] = [];
      const reads: unknown[] = [];
      const lark: RoomRunnerLark = {
        record: async (...args) => {
          reads.push(args);
          return read();
        },
        inScope: async () => inScope,
        connection: () => ({ kind }),
        noteRoomTaskRead: (outcome) => notes.push(outcome),
      };
      return { lark, notes, reads };
    };

    it("所有者读得到：需求卡以所有者的 Lark 身份读这一行；工具 = 房间工具 + 读这一行与它链接的文档；任务卡注明来自谁的 Lark 权限；不调需求接口", async () => {
      const { lark, notes, reads } = fakeLark(async () => larkRecord());
      const context = setup({ lark });
      context.remote.rooms.set("room-1", externalRoom());
      context.remote.messages = [message(4, { body: "@陈思远的Codex 要不要强制验证手机号？" })];
      context.emitRun(runFixture("run-x"));
      await until(() => context.runtime.turns.length === 1, "turn");
      expect(reads).toEqual([["proj-1", "recA", { baseToken: "bascn1", tableId: "tbl1" }]]);
      const names = context.runtime.threads[0]!.dynamicTools?.map((tool) => tool.name) ?? [];
      expect(names).toEqual([
        "suduo_room_history",
        "suduo_room_search",
        "suduo_room_file_view",
        "suduo_requirement_get",
        "suduo_lark_doc_read",
        "suduo_lark_comment_list",
        "suduo_change_propose",
      ]);
      const instructions = context.runtime.threads[0]!.developerInstructions ?? "";
      expect(instructions).toContain("## 这个讨论所属的 Lark 需求");
      expect(instructions).toContain("LK-12「注册流程简化（新）」（开发中 · 优先级 P1 · 负责人 产品-小李）");
      expect(instructions).toContain("以 陈思远 的 Lark 身份读到的（需求内容来自 陈思远 的 Lark 权限）");
      expect(instructions).toContain("待决策：注册是否强制验证手机号？");
      expect(instructions).toContain("- 需求文档：需求文档 https://acme.larksuite.com/docx/doxcnPrd");
      expect(instructions).toContain("只能读这一行链接字段里的文档");
      // 要改 Lark 时提改动提案（X6），由讨论里的人确认后以他们自己的 Lark 身份写入。
      expect(instructions).toContain("你不能直接修改 Lark：需要改时用 suduo_change_propose 提出改动提案");
      expect(instructions).not.toContain("suduo_lark_record_update");
      expect(context.remote.callsOf("getRequirement")).toHaveLength(0);
      const record = context.roomTasks.get("agent-1", "room-1", "m-4")!;
      expect(record).toMatchObject({ requirementId: null, externalItemId: "item-12", requirementVersion: null });
      // 工具上下文：这一行（只读档的房间工具清单）。
      expect(context.context.toolContext(record.sessionId)).toMatchObject({
        requirement: null,
        external: { externalItemId: "item-12", number: 12, recordId: "recA", baseToken: "bascn1", tableId: "tbl1", title: "注册流程简化（新）" },
        // 执行中：改动提案挂在这次任务上（X6）；room.allowedTools 另认项目记忆只读的两个（实际挂没挂看「使用记忆」开关）。
        room: { allowedTools: [...names, "suduo_memory_list", "suduo_memory_read"], runId: "run-x" },
      });
      // 读取说明：一开始就回写一次进度，完成时也带上。
      await until(() => context.remote.progress.some((entry) => entry.body.contextCode !== undefined), "context progress");
      expect(context.remote.progress.find((entry) => entry.body.contextCode !== undefined)!.body).toMatchObject({
        contextCode: "owner_lark_read",
        contextParams: { owner: "陈思远" },
      });
      context.completeTurn(record.sessionId, "turn-1", "建议先不强制。");
      await until(() => context.remote.completed.length === 1, "completed");
      expect(context.remote.completed[0]!.body).toMatchObject({ contextCode: "owner_lark_read", contextParams: { owner: "陈思远" } });
      expect(notes).toEqual([null]);
    });

    it("所有者没登录 Lark：需求卡只有标题与链接，告诉 Agent 只依据讨论回答；任务卡写「未登录」；所有者这边记提醒", async () => {
      const { lark, notes } = fakeLark(async () => {
        throw new ApiError(409, "LARK_NOT_LOGGED_IN", (t) => t.lark.board.notLoggedIn);
      }, "signed_out");
      const context = setup({ lark });
      context.remote.rooms.set("room-1", externalRoom());
      context.remote.messages = [message(4)];
      context.emitRun(runFixture("run-y"));
      await until(() => context.runtime.turns.length === 1, "turn");
      const instructions = context.runtime.threads[0]!.developerInstructions ?? "";
      expect(instructions).toContain("LK-12「注册流程简化」");
      expect(instructions).toContain("读不到 Lark 内容（陈思远 这里：");
      expect(instructions).toContain("只依据讨论回答");
      expect(instructions).toContain("在 Lark 打开：https://acme.larksuite.com/base/bascn1?table=tbl1&record=recA");
      const record = context.roomTasks.get("agent-1", "room-1", "m-4")!;
      context.completeTurn(record.sessionId, "turn-1", "好。");
      await until(() => context.remote.completed.length === 1, "completed");
      expect(context.remote.completed[0]!.body).toMatchObject({ contextCode: "owner_lark_signed_out", contextParams: { owner: "陈思远" } });
      expect(notes).toEqual([{ reason: "signed_out", roomName: "注册流程简化 讨论", url: "https://acme.larksuite.com/base/bascn1?table=tbl1&record=recA" }]);
      expect(context.remote.callsOf("getRequirement")).toHaveLength(0);
    });

    it("所有者在 Lark 里打不开这一行：任务卡写「打不开这一行」，提醒的原因是 no_access；收尾失败时也带读取说明", async () => {
      const { lark, notes } = fakeLark(async () => {
        throw new ApiError(403, "LARK_PERMISSION", (t) => t.lark.board.permission);
      });
      const context = setup({ lark });
      context.remote.rooms.set("room-1", externalRoom());
      context.remote.messages = [message(4)];
      context.runtime.failTurns = true;
      context.emitRun(runFixture("run-z"));
      await until(() => context.remote.finished.length === 1, "finished");
      expect(context.remote.finished[0]!.body).toMatchObject({ status: "failed", contextCode: "owner_lark_no_access" });
      expect(notes).toEqual([expect.objectContaining({ reason: "no_access" })]);
    });

    it("这一行不在本项目接过的表里（锚点谁都能建，X5 复核 H1）：不读，需求卡说明不在范围里，任务卡写「不在本项目接入的表里」，不记提醒", async () => {
      const { lark, notes, reads } = fakeLark(async () => larkRecord(), "signed_in", false);
      const context = setup({ lark });
      context.remote.rooms.set("room-1", externalRoom());
      context.remote.messages = [message(4)];
      context.emitRun(runFixture("run-o"));
      await until(() => context.runtime.turns.length === 1, "turn");
      expect(reads).toEqual([]);
      const instructions = context.runtime.threads[0]!.developerInstructions ?? "";
      expect(instructions).toContain("不在本项目接入的 Lark 表里");
      expect(instructions).not.toContain("注册是否强制验证手机号");
      const record = context.roomTasks.get("agent-1", "room-1", "m-4")!;
      context.completeTurn(record.sessionId, "turn-1", "好。");
      await until(() => context.remote.completed.length === 1, "completed");
      expect(context.remote.completed[0]!.body).toMatchObject({ contextCode: "owner_lark_not_in_board" });
      expect(notes).toEqual([]);
    });

    it("续接的话题：这一次重新读到的需求卡放在回合输入前面（与开场不同时以它为准，X5 复核 M1）；老版本建的任务会话（没记外部条目）换新的", async () => {
      let signedIn = true;
      const { lark } = fakeLark(async () => {
        if (signedIn) return larkRecord();
        throw new ApiError(409, "LARK_NOT_LOGGED_IN", (t) => t.lark.board.notLoggedIn);
      });
      const context = setup({ lark });
      context.remote.rooms.set("room-1", externalRoom());
      context.remote.messages = [message(4)];
      context.emitRun(runFixture("run-a"));
      await until(() => context.runtime.turns.length === 1, "first turn");
      const record = context.roomTasks.get("agent-1", "room-1", "m-4")!;
      context.completeTurn(record.sessionId, "turn-1", "好。");
      await until(() => context.remote.completed.length === 1, "first completed");
      expect(turnText(context.runtime.turns[0]!)).not.toContain("这一次重新读取的结果");
      signedIn = false;
      context.remote.messages = [message(4), message(5, { threadRootId: "m-4", body: "@陈思远的Codex 再看看" })];
      context.emitRun(runFixture("run-b", { triggerMessageId: "m-5", threadRootId: "m-4" }));
      await until(() => context.runtime.turns.length === 2, "second turn");
      const second = turnText(context.runtime.turns[1]!);
      expect(second.startsWith("[这个讨论所属的 Lark 需求：这一次重新读取的结果")).toBe(true);
      expect(second).toContain("读不到 Lark 内容");
      expect(context.runtime.threads).toHaveLength(1);
      context.completeTurn(record.sessionId, "turn-2", "好。");
      await until(() => context.remote.completed.length === 2, "second completed");
      expect(context.remote.completed[1]!.body).toMatchObject({ contextCode: "owner_lark_signed_out" });

      // 老版本建的任务会话：没记外部条目——不复用，新建一个带外部讨论工具的。
      context.roomTasks.upsert({ ...context.roomTasks.get("agent-1", "room-1", "m-4")!, externalItemId: null });
      signedIn = true;
      context.remote.messages = [message(4), message(5, { threadRootId: "m-4" }), message(6, { threadRootId: "m-4", body: "@陈思远的Codex 第三次" })];
      context.emitRun(runFixture("run-c", { triggerMessageId: "m-6", threadRootId: "m-4" }));
      await until(() => context.runtime.turns.length === 3, "third turn");
      expect(context.runtime.threads).toHaveLength(2);
      expect(context.roomTasks.get("agent-1", "room-1", "m-4")).toMatchObject({ externalItemId: "item-12" });
    });

    it("非外部讨论的任务不带读取说明（老云端不认识这两项）", async () => {
      const context = setup();
      context.remote.messages = [message(4)];
      context.emitRun(runFixture("run-p"));
      await until(() => context.runtime.turns.length === 1, "turn");
      const record = context.roomTasks.get("agent-1", "room-1", "m-4")!;
      context.completeTurn(record.sessionId, "turn-1", "好。");
      await until(() => context.remote.completed.length === 1, "completed");
      expect(context.remote.completed[0]!.body).not.toHaveProperty("contextCode");
      expect(context.remote.progress.every((entry) => !("contextCode" in entry.body))).toBe(true);
    });
  });

  it("远程不收回答（4xx）：改成 finish failed，任务不会一直停在执行中；超长回答先截断", async () => {
    const context = setup();
    context.remote.messages = [message(4)];
    context.remote.rejectComplete = true;
    context.emitRun(runFixture("run-long"));
    await until(() => context.runtime.turns.length === 1, "turn");
    const record = context.roomTasks.get("agent-1", "room-1", "m-4")!;
    context.completeTurn(record.sessionId, "turn-1", "长".repeat(120_000));
    await until(() => context.remote.finished.length === 1, "fallback finish");
    expect(context.remote.completed[0]!.body.replyBody.length).toBeLessThanOrEqual(100_000);
    expect(context.remote.completed[0]!.body.replyBody).toContain("回答太长，后面省略");
    expect(context.remote.finished[0]!.body).toMatchObject({ status: "failed" });
    // 报错原文按所有者的界面语言（这里中文），兜底文字是英文。
    expect(context.remote.finished[0]!.body).toMatchObject({
      reason: "Couldn't post the answer to the room: 远程服务拒绝了请求参数",
      reasonCode: "reply_rejected",
      reasonParams: { detail: "远程服务拒绝了请求参数" },
    });
  });

  it("没有文字回答时写占位（所有者的界面语言）；关联目录不可用时原因带路径", async () => {
    const context = setup();
    context.remote.messages = [message(4), message(5)];
    context.emitRun(runFixture("run-empty"));
    await until(() => context.runtime.turns.length === 1, "turn");
    const record = context.roomTasks.get("agent-1", "room-1", "m-4")!;
    context.completeTurn(record.sessionId, "turn-1", "   ");
    await until(() => context.remote.completed.length === 1, "completed");
    expect(context.remote.completed[0]!.body.replyBody).toBe("（这次没有给出文字回答，执行过程见详情。）");
    await until(() => context.runner.status().activeRun === null, "idle");

    rmSync(context.root, { recursive: true, force: true });
    context.emitRun(runFixture("run-gone", { triggerMessageId: "m-5", threadRootId: "m-5" }));
    await until(() => context.remote.finished.length === 1, "finished");
    expect(context.remote.finished[0]!.body).toEqual({
      status: "failed",
      reason: `The local folder linked to this project on the owner's computer isn't available (${context.root}). The owner needs to link it again.`,
      reasonCode: "local_folder_unavailable",
      reasonParams: { path: context.root },
    });
  });

  it("所有者界面语言为英文：占位、超长说明、截断后缀与原因里的报错原文都按英文写", async () => {
    const context = setup({ ownerLocale: "en" });
    context.remote.messages = [message(4), message(5)];
    context.emitRun(runFixture("run-empty"));
    await until(() => context.runtime.turns.length === 1, "turn");
    const first = context.roomTasks.get("agent-1", "room-1", "m-4")!;
    context.append(first.sessionId, "turn-1", "item.completed", {
      item: { id: "cmd-long", type: "commandExecution", commandActions: [], aggregatedOutput: "x".repeat(5_000) },
    });
    context.completeTurn(first.sessionId, "turn-1", "");
    await until(() => context.remote.completed.length === 1, "completed");
    const completed = context.remote.completed[0]!.body;
    expect(completed.replyBody).toBe("(No text answer this time. See the run details.)");
    expect(JSON.stringify(completed.events)).toContain("x".repeat(4_000) + "… (cut off here; 5000 characters in total)");
    await until(() => context.runner.status().activeRun === null, "idle");

    context.remote.rejectComplete = true;
    context.remote.completeRejection = new ApiError(400, "VALIDATION_ERROR", (t) => t.remote.errorCodes.VALIDATION_ERROR);
    context.emitRun(runFixture("run-long", { triggerMessageId: "m-5", threadRootId: "m-5" }));
    await until(() => context.runtime.turns.length === 2, "second turn");
    const second = context.roomTasks.get("agent-1", "room-1", "m-5")!;
    context.completeTurn(second.sessionId, "turn-2", "long".repeat(30_000));
    await until(() => context.remote.finished.length === 1, "fallback finish");
    const reply = context.remote.completed.at(-1)!.body.replyBody;
    expect(reply.length).toBeLessThanOrEqual(100_000);
    expect(reply.endsWith("The full answer is in the room task session on the owner's computer.)")).toBe(true);
    expect(context.remote.finished[0]!.body).toMatchObject({
      status: "failed",
      reason: "Couldn't post the answer to the room: The server rejected the request",
      reasonCode: "reply_rejected",
      reasonParams: { detail: "The server rejected the request" },
    });
  });

  it("所有者界面语言为英文：开回合结果不确定时，原因里的说明也是英文（不混进固定中文的 Error.message）", async () => {
    const context = setup({ ownerLocale: "en" });
    context.remote.messages = [message(4)];
    context.runtime.failTurns = true;
    context.emitRun(runFixture("run-indeterminate"));
    await until(() => context.remote.finished.length === 1, "finished");
    expect(context.remote.finished[0]!.body).toMatchObject({
      status: "failed",
      reasonCode: "local_start_failed",
      reasonParams: { detail: "Couldn't confirm whether the turn started" },
    });
    expect(JSON.stringify(context.remote.finished[0]!.body)).not.toMatch(/[\u4e00-\u9fff]/u);
  });

  it("重启：远程仍是执行中、不是本进程开始的任务标失败（执行中断）；已收尾的不重复标", async () => {
    const context = setup();
    context.remote.runs.set("run-old", runFixture("run-old", { status: "running" }));
    await context.runner.sync();
    await context.runner.sync();
    expect(context.remote.finished).toEqual([
      {
        runId: "run-old",
        body: {
          status: "failed",
          reason: "Run interrupted (the owner's local service restarted)",
          reasonCode: "local_service_restarted",
        },
      },
    ]);
    // 每次同步都对账执行中的任务（不只启动时一次）。
    expect(context.remote.listedStatuses.filter((status) => status === "running")).toHaveLength(2);
  });

  it("上游重连信号触发补拉排队任务；别的 Agent 的任务不接", async () => {
    const context = setup();
    context.remote.messages = [message(4)];
    context.remote.runs.set(
      "run-other",
      runFixture("run-other", { agent: { ...AGENT, id: "agent-2" } }),
    );
    context.emitRun(runFixture("run-other", { agent: { ...AGENT, id: "agent-2" } }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(context.remote.started).toEqual([]);

    // 断线期间漏掉的 room.run：上游重连后按 REST 补拉到排队任务。
    context.remote.runs.set("run-missed", runFixture("run-missed"));
    context.emitConnected();
    await until(() => context.runtime.turns.length === 1, "missed run picked up");
    expect(context.remote.started).toEqual(["run-missed"]);
  });

  it("本机共享了多家 Agent：@ 哪家就用哪家开房间任务会话（只读），身份写它的产品名；同步时各家的排队任务都接", async () => {
    const claude: AgentDto = { ...AGENT, id: "agent-claude", kind: "claude-code", label: "陈思远's Claude Code · MacBook" };
    const context = setup({ extraAgents: [claude] });
    context.remote.messages = [message(4)];
    context.emitRun(runFixture("run-claude", { agent: claude }));
    const claudeRuntime = context.extraRuntimes.get("claude-code")!;
    await until(() => claudeRuntime.turns.length === 1, "claude turn started");
    expect(context.runtime.threads).toEqual([]);

    const record = context.roomTasks.get("agent-claude", "room-1", "m-4")!;
    const session = context.sessions.getById(record.sessionId)!;
    expect(session).toMatchObject({ kind: "room_task", agentId: "claude-code" });
    const thread = claudeRuntime.threads[0]!;
    expect(thread.approvalMode).toBe("readonly");
    expect(thread.developerInstructions).toContain("你是陈思远的 Claude Code（设备「MacBook」）");
    expect(claudeRuntime.turns[0]!.approvalMode).toBe("readonly");
    context.completeTurn(record.sessionId, "turn-1", "Claude 的回答");
    await until(() => context.remote.completed.length === 1, "claude run completed");

    // 断线期间漏掉的两家任务：重连后按各家分别补拉，同时执行（两家各是各的话题、各一个任务会话）。
    context.remote.runs.set("run-codex", runFixture("run-codex"));
    context.remote.runs.set("run-claude-2", runFixture("run-claude-2", { agent: claude }));
    context.emitConnected();
    await until(() => context.remote.started.length === 3 && context.runner.status().activeRuns.length === 2, "missed runs started");
    expect(context.remote.started.slice(1).sort()).toEqual(["run-claude-2", "run-codex"]);
    for (const active of context.runner.status().activeRuns) {
      const runtime = active.agent.kind === "codex" ? context.runtime : claudeRuntime;
      await until(() => context.roomTasks.get(active.agent.id, "room-1", "m-4")?.lastRunId === active.id, "turn sent");
      const record = context.roomTasks.get(active.agent.id, "room-1", "m-4")!;
      context.completeTurn(record.sessionId, "turn-" + String(runtime.turns.length), "回答");
    }
    await until(() => context.remote.completed.length === 3, "missed runs completed");
  });

  it("执行前再查一次只读红线：这一种已不能在讨论里执行（配置表 / 设置改了）就不建会话，以「没能在本机开始执行」收尾", async () => {
    const gemini: AgentDto = { ...AGENT, id: "agent-gemini", kind: "gemini", label: "陈思远's Gemini CLI · MacBook" };
    const context = setup({ extraAgents: [gemini], agentProblem: (kind) => (kind === "gemini" ? "Gemini CLI 做不到只读" : null) });
    context.remote.messages = [message(4)];
    context.emitRun(runFixture("run-gemini", { agent: gemini }));
    await until(() => context.remote.finished.length === 1, "finished");
    expect(context.remote.finished[0]).toMatchObject({
      runId: "run-gemini",
      body: { status: "failed", reasonCode: "local_start_failed", reasonParams: { detail: "Gemini CLI 做不到只读" } },
    });
    expect(context.extraRuntimes.get("gemini")!.threads).toEqual([]);
    expect(context.roomTasks.get("agent-gemini", "room-1", "m-4")).toBeNull();
  });

  it("回写一直失败（远程暂不可用）：记下结果，下次同步再发；带执行过程发不出去时退一步不带执行过程", async () => {
    const context = setup();
    context.remote.messages = [message(4)];
    context.remote.rejectReportEvents = true;
    context.remote.unavailableReports = 1;
    context.emitRun(runFixture("run-r"));
    await until(() => context.runtime.turns.length === 1, "turn");
    const record = context.roomTasks.get("agent-1", "room-1", "m-4")!;
    context.completeTurn(record.sessionId, "turn-1", "结论：有。");
    // 第一次（带执行过程）503，第二次（不带执行过程）成功。
    await until(() => context.remote.runs.get("run-r")?.status === "completed", "completed without events");
    expect(context.remote.completed.map((entry) => entry.body.events.length > 0)).toEqual([true, false]);
    expect(context.remote.completed.at(-1)!.body.replyBody).toBe("结论：有。");
  });

  it("回写两次都失败：任务不卡在执行中——同步时重发记下的结果", async () => {
    const context = setup();
    context.remote.messages = [message(4)];
    context.remote.unavailableReports = 2;
    context.emitRun(runFixture("run-u"));
    await until(() => context.runtime.turns.length === 1, "turn");
    const record = context.roomTasks.get("agent-1", "room-1", "m-4")!;
    context.completeTurn(record.sessionId, "turn-1", "好的。");
    await until(() => context.remote.completed.length === 2, "two failed attempts");
    await until(() => context.runner.status().activeRun === null, "idle");
    expect(context.remote.runs.get("run-u")?.status).toBe("running");

    await context.runner.sync();
    expect(context.remote.runs.get("run-u")?.status).toBe("completed");
    expect(context.remote.completed.at(-1)!.body).toMatchObject({ replyBody: "好的。", events: [] });
    // 不会被误标成「本机服务重启」。
    expect(context.remote.finished).toEqual([]);
  });

  it("回答、原因与执行过程里的 NUL 字符上传前去掉（PostgreSQL 存不了）", async () => {
    const context = setup();
    context.remote.messages = [message(4)];
    context.emitRun(runFixture("run-nul"));
    await until(() => context.runtime.turns.length === 1, "turn");
    const record = context.roomTasks.get("agent-1", "room-1", "m-4")!;
    context.append(record.sessionId, "turn-1", "item.completed", {
      item: { id: "cmd-bin", type: "commandExecution", aggregatedOutput: "head\u0000\u0000tail", "k\u0000": "v" },
    });
    context.completeTurn(record.sessionId, "turn-1", "结论\u0000：有。");
    await until(() => context.remote.completed.length === 1, "completed");
    const body = context.remote.completed[0]!.body;
    expect(body.replyBody).toBe("结论：有。");
    expect(JSON.stringify(body.events)).not.toContain("\\u0000");
    expect(JSON.stringify(body.events)).toContain("headtail");
  });

  it("开始任务失败（远程暂不可用）：任务仍排队，按退避安排同步后再取", async () => {
    const context = setup({ startRetryMs: [20] });
    context.remote.messages = [message(4)];
    context.remote.unavailableStarts = 1;
    context.emitRun(runFixture("run-later"));
    await until(() => context.runtime.turns.length === 1, "picked up after retry sync");
    expect(context.remote.started).toEqual(["run-later", "run-later"]);
  });

  it("执行过程只传本回合：所有者在房间任务会话里另起的回合不上传", async () => {
    const context = setup();
    context.remote.messages = [message(4)];
    context.emitRun(runFixture("run-own"));
    await until(() => context.runtime.turns.length === 1, "turn");
    const record = context.roomTasks.get("agent-1", "room-1", "m-4")!;
    context.append(record.sessionId, "turn-private", "item.completed", {
      item: { id: "msg-private", type: "agentMessage", text: "所有者的私聊回答" },
    });
    context.completeTurn(record.sessionId, "turn-1", "房间里的回答。");
    await until(() => context.remote.completed.length === 1, "completed");
    const body = context.remote.completed[0]!.body;
    expect(JSON.stringify(body.events)).not.toContain("所有者的私聊回答");
    expect(body.events.some((event) => (event as { type: string }).type === "message.submitted")).toBe(true);
    expect(body.replyBody).toBe("房间里的回答。");
  });

  it("推送丢了停止信号：定时同步对账执行中的任务时拿到 stopRequested 并中断", async () => {
    const context = setup({ syncIntervalMs: 30 });
    context.remote.messages = [message(4)];
    context.emitRun(runFixture("run-lost-stop"));
    await until(() => context.runtime.turns.length === 1, "turn");
    // 远程已记下停止请求，但没有推送。
    context.remote.runs.set("run-lost-stop", runFixture("run-lost-stop", { status: "running", stopRequested: true }));
    await until(() => context.runtime.interrupts.length === 1, "interrupt via periodic sync");
    expect(context.remote.finished).toEqual([]);
  });

  it("同步不会把正在开始的任务当成重启前中断的", async () => {
    const context = setup();
    context.remote.messages = [message(4)];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const originalStart = context.remote.startAgentRun.bind(context.remote);
    context.remote.startAgentRun = async (runId: string) => {
      const response = await originalStart(runId);
      await gate;
      return response;
    };
    context.emitRun(runFixture("run-race"));
    await until(() => context.remote.runs.get("run-race")?.status === "running", "started remotely");
    await context.runner.sync();
    expect(context.remote.finished).toEqual([]);
    release();
    await until(() => context.runtime.turns.length === 1, "turn");
  });

  it("回写时登录失效（401）：不当成远程不收，记下来，重新登录后同步重发回答", async () => {
    const context = setup();
    context.remote.messages = [message(4)];
    context.remote.unauthorizedReports = 10;
    context.emitRun(runFixture("run-auth"));
    await until(() => context.runtime.turns.length === 1, "turn");
    const record = context.roomTasks.get("agent-1", "room-1", "m-4")!;
    context.completeTurn(record.sessionId, "turn-1", "结论：有。");
    await until(() => context.runner.status().activeRun === null, "idle");
    // 没有改成失败收尾。
    expect(context.remote.finished).toEqual([]);
    expect(context.remote.runs.get("run-auth")?.status).toBe("running");

    context.remote.unauthorizedReports = 0;
    await context.runner.sync();
    expect(context.remote.runs.get("run-auth")?.status).toBe("completed");
    expect(context.remote.completed.at(-1)!.body.replyBody).toBe("结论：有。");
    expect(context.remote.finished).toEqual([]);
  });

  it("同步拿到的执行中列表是旧快照：本进程已收尾的任务不再补标失败", async () => {
    const context = setup();
    context.remote.messages = [message(4)];
    context.emitRun(runFixture("run-done"));
    await until(() => context.runtime.turns.length === 1, "turn");
    const record = context.roomTasks.get("agent-1", "room-1", "m-4")!;
    context.completeTurn(record.sessionId, "turn-1", "好。");
    await until(() => context.remote.completed.length === 1, "completed");
    await until(() => context.runner.status().activeRun === null, "idle");
    // 模拟列表查询早于回写：远程快照里它还是执行中。
    const listAgentRuns = context.remote.listAgentRuns.bind(context.remote);
    context.remote.listAgentRuns = async (query) =>
      query.status === "running"
        ? { items: [runFixture("run-done", { status: "running" })] }
        : listAgentRuns(query);
    await context.runner.sync();
    expect(context.remote.finished).toEqual([]);
  });

  it("没回写成功的任务被重试后重新开始：旧结果作废，不会拿来覆盖新的一轮", async () => {
    const context = setup();
    context.remote.messages = [message(4)];
    context.remote.unavailableReports = 2;
    context.emitRun(runFixture("run-again"));
    await until(() => context.runtime.turns.length === 1, "turn");
    const record = context.roomTasks.get("agent-1", "room-1", "m-4")!;
    context.completeTurn(record.sessionId, "turn-1", "旧回答");
    await until(() => context.runner.status().activeRun === null, "idle");
    // 远程判离线收尾后，触发人重试：任务重新排队，本机再次开始。
    context.emitRun(runFixture("run-again", { status: "queued" }));
    await until(() => context.runtime.turns.length === 2, "second turn");
    await context.runner.sync();
    expect(context.remote.completed.filter((entry) => entry.body.replyBody === "旧回答")).toHaveLength(2);
    expect(context.remote.runs.get("run-again")?.status).toBe("running");
  });

  it("线程重建（rebuildSetup）：固定层补上话题此前的消息与自己上次的回答", async () => {
    const context = setup();
    context.remote.messages = [message(4)];
    context.emitRun(runFixture("run-rb"));
    await until(() => context.runtime.turns.length === 1, "turn");
    const record = context.roomTasks.get("agent-1", "room-1", "m-4")!;
    context.completeTurn(record.sessionId, "turn-1", "第一次的回答");
    await until(() => context.runner.status().activeRun === null, "idle");
    context.remote.messages.push(
      message(5, { threadRootId: "m-4", authorKind: "agent", agent: AGENT, author: DEV, body: "第一次的回答" }),
      message(6, { threadRootId: "m-4", body: "之后别人补充的" }),
    );
    const rebuilt = await context.runner.rebuildSetup(context.roomTasks.get("agent-1", "room-1", "m-4")!);
    expect(rebuilt?.developerInstructions).toContain("# SuDuo 房间");
    expect(rebuilt?.developerInstructions).toContain("线程重建");
    expect(rebuilt?.developerInstructions).toContain("第一次的回答");
    expect(rebuilt?.developerInstructions).not.toContain("之后别人补充的");
    expect(rebuilt?.dynamicTools.map((tool) => tool.name)).toContain("suduo_room_history");
  });

  it("所有者界面语言为英文：任务会话记下英文，固定层、回合输入与线程重建的框架文字是英文，房间消息与人名原样", async () => {
    // 所有者的界面语言之后会切到中文：已有的任务会话仍按建会话时记下的英文（需求 R6）。
    const owner: { ownerLocale: Locale } = { ownerLocale: "en" };
    const context = setup(owner);
    context.remote.messages = [
      message(3, { author: DEV, body: "收货信息还没展示" }),
      message(4, { body: "@陈思远的Codex 订单详情现在能拿到收货信息吗？" }),
    ];
    context.emitRun(runFixture("run-en"));
    await until(() => context.runtime.turns.length === 1, "turn");
    const record = context.roomTasks.get("agent-1", "room-1", "m-4")!;
    expect(context.sessions.getById(record.sessionId)?.locale).toBe("en");
    const instructions = context.runtime.threads[0]!.developerInstructions ?? "";
    expect(instructions.startsWith("# SuDuo room\nYou're 陈思远's Codex (device “MacBook”)")).toBe(true);
    expect(instructions).toContain(
      "- Reply in the language of the message that @-mentioned you. The language of these instructions doesn't decide the language of your reply.",
    );
    // 人名、项目名 / 房间名之外没有中文。
    expect(instructions.replaceAll("陈思远", "").replaceAll("商家端", "")).not.toMatch(/\p{Script=Han}/u);
    const text = turnText(context.runtime.turns[0]!);
    expect(text).toContain("[Recent room messages (before the triggering message, latest 1)]");
    expect(text).toContain("陈思远: 收货信息还没展示");
    expect(text).toMatch(/\[Message that @-mentioned you\]\n[^\n]* 李娜: @陈思远的Codex 订单详情现在能拿到收货信息吗？\nAnswer this message\.$/u);

    context.completeTurn(record.sessionId, "turn-1", "第一次的回答");
    await until(() => context.runner.status().activeRun === null, "idle");
    context.remote.messages.push(message(5, { threadRootId: "m-4", authorKind: "agent", agent: AGENT, author: DEV, body: "第一次的回答" }));
    owner.ownerLocale = "zh-CN";
    const rebuilt = await context.runner.rebuildSetup(context.roomTasks.get("agent-1", "room-1", "m-4")!);
    expect(rebuilt?.developerInstructions).toContain("# SuDuo room\n");
    expect(rebuilt?.developerInstructions).toContain("# Earlier discussion in this thread (thread rebuilt)");
    expect(rebuilt?.developerInstructions).toContain("陈思远's Codex · MacBook: 第一次的回答");
  });
});
