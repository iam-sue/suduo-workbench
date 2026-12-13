import { afterEach, describe, expect, it } from "vitest";
import type { JsonValue, MessageRoomSourceDto, RuntimeRegistry, StartThreadResult } from "@suduo/client-contracts";
import type { EventLedger } from "../src/application/event-ledger.js";
import { closeQueuedAfterRestart, closeRunningTurnsAfterRestart, MessageService } from "../src/application/message-service.js";
import type { RuntimeSupervisor } from "../src/application/runtime-supervisor.js";
import { SchedulerCancelledError, TurnScheduler } from "../src/application/scheduler/turn-scheduler.js";
import { WorkspaceContextResolver } from "../src/application/workspace-context.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { EventRepository } from "../src/infrastructure/db/repositories/event-repository.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { SessionThreadRepository } from "../src/infrastructure/db/repositories/session-thread-repository.js";

/** 发消息经本机调度（多 Agent 协作 S8，需求 4.11；2026-10-23 起不限同时运行的数量，同一会话一次一个回合）。 */

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

type RebuildInput = { rebuildSetup?: () => Promise<unknown> };
type ThreadSetupFake = NonNullable<ConstructorParameters<typeof MessageService>[6]>;

function setup(rebuild: (input: RebuildInput) => Promise<StartThreadResult | null> = async () => null, threadSetup: ThreadSetupFake | null = null) {
  const database = openBetterSqlite3Database(":memory:");
  runMigrations(database);
  closers.push(() => database.close());
  const projects = new ProjectRepository(database);
  const sessions = new SessionRepository(database);
  const threads = new SessionThreadRepository(database);
  const project = projects.create({ name: "p", rootPath: "/tmp/suduo-scheduling", rootPathKey: "/tmp/suduo-scheduling" });
  const newSession = (title: string, agentId = "codex") => {
    const session = sessions.create({ projectId: project.id, title, state: "active", agentId });
    threads.attach({
      sessionId: session.id,
      threadRef: { runtimeId: "codex-local", runtimeKind: "codex", threadId: "thread-" + session.id },
      role: "primary",
      ordinal: 0,
      primary: true,
      metadata: {},
    });
    return session;
  };
  const started: string[] = [];
  const modes: string[] = [];
  /** 每次开回合带没带「可以并进正在跑的回合」。 */
  const joins: boolean[] = [];
  let turnCount = 0;
  const runtimes = {
    get: () => ({
      startTurn: async (input: { sessionId: string; approvalMode: string; mayJoinRunningTurn?: boolean }) => {
        started.push(input.sessionId);
        modes.push(input.approvalMode);
        joins.push(input.mayJoinRunningTurn === true);
        turnCount += 1;
        return { turnRef: { threadId: "thread-" + input.sessionId, turnId: "turn-" + String(turnCount) }, acceptedAt: 1 };
      },
    }),
  } as unknown as RuntimeRegistry;
  const events: Array<{ sessionId: string; type: string; payload: JsonValue }> = [];
  const service = new MessageService(
    projects,
    sessions,
    threads,
    runtimes,
    { ensureReadyOrRebuild: rebuild } as unknown as RuntimeSupervisor,
    {
      append: (input: { sessionId: string; event: { type: string; payload: JsonValue } }) => {
        events.push({ sessionId: input.sessionId, type: input.event.type, payload: input.event.payload });
        return { seq: events.length };
      },
    } as unknown as EventLedger,
    threadSetup,
  );
  const scheduler = new TurnScheduler({});
  service.setScheduler(scheduler);
  const send = (sessionId: string, text: string, options: Parameters<MessageService["send"]>[3] = {}) =>
    service.send(sessionId, { content: [{ type: "text", text }] }, "k-" + text, options);
  const flush = async () => {
    for (let index = 0; index < 5; index += 1) await Promise.resolve();
  };
  /** 让这个会话的上一轮停在「放行了、还在开」：这时再发的消息要排在后面（不限同时运行的数量后，只有这种情况会排队）。 */
  const hold = (sessionId: string) => scheduler.request({ sessionId, agentId: "codex", source: "user", label: "上一轮" });
  return { newSession, send, started, modes, joins, events, scheduler, flush, sessions, hold };
}

describe("续接失败重建线程后的提示", () => {
  let rebuilds = 0;
  const rebuilt = (): StartThreadResult => {
    const thread = { threadRef: { runtimeId: "codex-local", runtimeKind: "codex", threadId: "t-new-" + String((rebuilds += 1)) }, role: "primary", metadata: {} };
    return { primaryThread: thread, threads: [thread] };
  };

  it("会话发过消息：时间线说「之前的上下文无法恢复」；从没发过消息：不说（没有可丢的）", async () => {
    const context = setup(async () => rebuilt());
    const fresh = context.newSession("新会话");
    await context.send(fresh.id, "第一条");
    expect(context.events.filter((event) => event.sessionId === fresh.id).map((event) => event.type)).not.toContain("runtime.warning");
    const old = context.newSession("老会话");
    context.sessions.recordLastMessage(old.id, { role: "user", text: "之前", seq: 3, ts: 1 });
    await context.send(old.id, "再一条");
    expect(context.events.filter((event) => event.sessionId === old.id && event.type === "runtime.warning").map((event) => event.payload)).toEqual([
      expect.objectContaining({ code: "thread-rebuilt" }),
    ]);
  });
});

describe("线程重建后记下这一次的开场清单（需求「项目记忆、知识库与工作方式」KV1；第五轮复核）", () => {
  let rebuilds = 0;
  const rebuilt = (): StartThreadResult => {
    const thread = { threadRef: { runtimeId: "codex-local", runtimeKind: "codex", threadId: "t-rebuilt-" + String((rebuilds += 1)) }, role: "primary", metadata: {} };
    return { primaryThread: thread, threads: [thread] };
  };
  const openingOf = (playbook: "docs" | "light") => ({ knowledge: null, memory: null, playbook, recordedAt: 1 });

  it("重建成了：把这一次重建生成的清单交回去；没重建：不动记录；开场内容没生成出来：交回「没有」", async () => {
    const recorded: Array<[string, unknown]> = [];
    let mode: "rebuild" | "resume" | "no-setup" = "rebuild";
    const context = setup(
      async (input) => {
        if (mode === "resume") return null;
        if (mode === "rebuild") await input.rebuildSetup?.();
        return rebuilt();
      },
      {
        rebuildSetup: async () => ({ developerInstructions: "卡", dynamicTools: [], opening: openingOf("docs") }),
        rebuilt: (sessionId, opening) => void recorded.push([sessionId, opening]),
      },
    );
    const session = context.newSession("会话");
    await context.send(session.id, "一");
    expect(recorded).toEqual([[session.id, openingOf("docs")]]);
    mode = "resume";
    await context.send(session.id, "二");
    expect(recorded).toHaveLength(1);
    mode = "no-setup";
    await context.send(session.id, "三");
    expect(recorded[1]).toEqual([session.id, undefined]);
  });

  it("两个会话同时在重建：各记各的清单，互不串（清单随这一次重建传递，不按会话暂存一份共享的）", async () => {
    const recorded: Array<[string, unknown]> = [];
    const gates = new Map<string, () => void>();
    const levels = new Map<string, "docs" | "light">();
    const context = setup(
      async (input) => {
        const setup = (await input.rebuildSetup?.()) as { developerInstructions: string };
        await new Promise<void>((resolve) => gates.set(setup.developerInstructions, resolve));
        return rebuilt();
      },
      {
        rebuildSetup: async (sessionId) => ({ developerInstructions: sessionId, dynamicTools: [], opening: openingOf(levels.get(sessionId)!) }),
        rebuilt: (sessionId, opening) => void recorded.push([sessionId, opening]),
      },
    );
    const a = context.newSession("A");
    const b = context.newSession("B");
    levels.set(a.id, "docs");
    levels.set(b.id, "light");
    const first = context.send(a.id, "一");
    const second = context.send(b.id, "二");
    for (let index = 0; index < 20 && gates.size < 2; index += 1) await context.flush();
    expect(gates.size).toBe(2);
    // 后发的先建好。
    gates.get(b.id)!();
    await second;
    gates.get(a.id)!();
    await first;
    expect(recorded).toEqual([
      [b.id, openingOf("light")],
      [a.id, openingOf("docs")],
    ]);
  });
});

describe("发消息经本机调度", () => {
  it("不限同时运行的数量：不同会话（同一家、不同家）的消息都直接开，不排队", async () => {
    const context = setup();
    const sessions = [context.newSession("A"), context.newSession("B"), context.newSession("C", "claude-code"), context.newSession("D", "claude-code")];
    for (const session of sessions) expect((await context.send(session.id, "hi " + session.title)).queued).toBeUndefined();
    expect(context.started).toEqual(sessions.map((session) => session.id));
    expect(context.scheduler.snapshot().running).toHaveLength(4);
  });

  it("同一会话的上一轮还在开：先登记消息、返回排队中（不拒绝），记 turn.queued；上一轮结束后自动开", async () => {
    const context = setup();
    const b = context.newSession("B", "claude-code");
    const previous = context.hold(b.id);
    const queued = await context.send(b.id, "two");
    expect(queued).toMatchObject({ turnRef: null, queued: { position: 1 } });
    expect(context.started).toEqual([]);
    expect(context.events.filter((event) => event.sessionId === b.id).map((event) => event.type)).toEqual(["message.submitted", "turn.queued"]);
    expect(context.events.at(-1)?.payload).toMatchObject({ queueItemId: queued.queued?.itemId, position: 1, agentId: "claude-code" });

    previous.started("turn-0");
    context.scheduler.turnEnded(b.id, "turn-0");
    await context.flush();
    expect(context.started).toEqual([b.id]);
  });

  it("同一会话已有回合在跑：这条由运行时并入，不另登记、不排队", async () => {
    const context = setup();
    const a = context.newSession("A");
    await context.send(a.id, "one");
    const merged = await context.send(a.id, "two");
    expect(merged.queued).toBeUndefined();
    expect(context.started).toEqual([a.id, a.id]);
    expect(context.scheduler.snapshot().running).toHaveLength(1);
  });

  it("只有人在回合进行中直接发的那条带「可以并进正在跑的回合」：开回合的、排队后轮到的、单独成轮的都不带", async () => {
    const context = setup();
    const a = context.newSession("A", "claude-code");
    await context.send(a.id, "one");
    await context.send(a.id, "two");
    expect(context.joins).toEqual([false, true]);
    // 要求单独成轮的排队，轮到时不带
    await context.send(a.id, "three", { separateTurn: true });
    context.scheduler.turnEnded(a.id, "turn-1");
    await context.flush();
    expect(context.joins).toEqual([false, true, false]);
  });

  it("排队中被取消：不开回合，记 turn.dequeued", async () => {
    const context = setup();
    const b = context.newSession("B");
    context.hold(b.id);
    const queued = await context.send(b.id, "two");
    expect(context.scheduler.cancel(queued.queued!.itemId)).toBe(true);
    await context.flush();
    expect(context.started).toEqual([]);
    expect(context.events.at(-1)).toMatchObject({ sessionId: b.id, type: "turn.dequeued", payload: { reason: "cancelled" } });
  });

  it("内部调用方（房间任务、委派）可以等到轮到再返回，拿到回合", async () => {
    const context = setup();
    const b = context.newSession("B");
    const previous = context.hold(b.id);
    let resolved = false;
    const waiting = context.send(b.id, "two", { source: "delegate", label: "补测试", waitForTurn: true }).then((accepted) => {
      resolved = true;
      return accepted;
    });
    await context.flush();
    expect(resolved).toBe(false);
    expect(context.scheduler.snapshot().queued[0]).toMatchObject({ source: "delegate", label: "补测试" });
    previous.release();
    expect((await waiting).turnRef?.turnId).toBe("turn-1");
  });

  it("轮到时按会话现在的样子开：排队期间改了权限用新的；被删除或归档就不开，记 turn.dequeued；开起来记 reason=started", async () => {
    const context = setup();
    const b = context.newSession("B");
    const c = context.newSession("C");
    const holdB = context.hold(b.id);
    const holdC = context.hold(c.id);
    const queuedB = await context.send(b.id, "two");
    await context.send(c.id, "three");
    const current = context.sessions.getById(b.id)!;
    context.sessions.update(b.id, current.version, { approvalMode: "ask" });
    const cs = context.sessions.getById(c.id)!;
    context.sessions.updateState(c.id, cs.version, "archived");
    holdB.release();
    await context.flush();
    expect(context.started).toEqual([b.id]);
    expect(context.modes.at(-1)).toBe("ask");
    expect(context.events.find((event) => event.sessionId === b.id && event.type === "turn.dequeued")?.payload).toMatchObject({
      clientTurnId: queuedB.clientTurnId,
      reason: "started",
      turnId: "turn-1",
    });
    holdC.release();
    await context.flush();
    expect(context.started).toEqual([b.id]);
    expect(context.events.find((event) => event.sessionId === c.id && event.type === "turn.dequeued")?.payload).toMatchObject({ reason: "archived" });
  });

  it("会话里有排队项时再发的消息排在它后面（不插到前面并入当前回合）；等待中被取消也记 turn.dequeued", async () => {
    const context = setup();
    const b = context.newSession("B");
    context.hold(b.id);
    await context.send(b.id, "two");
    const third = await context.send(b.id, "three");
    expect(third.queued).toBeDefined();
    expect(context.scheduler.snapshot().queued.map((item) => item.sessionId)).toEqual([b.id, b.id]);

    const room = context.newSession("Room");
    context.hold(room.id);
    const waiting = context.send(room.id, "four", { waitForTurn: true, source: "room" }).catch((error: unknown) => error);
    await context.flush();
    context.scheduler.cancelSession(room.id);
    expect(await waiting).toBeInstanceOf(Error);
    expect(context.events.filter((event) => event.sessionId === room.id).at(-1)).toMatchObject({ type: "turn.dequeued", payload: { reason: "cancelled" } });
  });

  it("separateTurn 在会话正跑时排队不并入；来源非 user 时也不并入", async () => {
    const context = setup();
    const a = context.newSession("A");
    const first = await context.send(a.id, "one");
    expect(first.turnRef?.turnId).toBe("turn-1");

    // 情况 1：传了 separateTurn，即使来源是 user 也排队，不并入。
    const separated = await context.send(a.id, "two", { separateTurn: true });
    expect(separated.queued).toEqual({ itemId: expect.any(String), position: 1 });
    expect(separated.turnRef).toBeNull();
    expect(context.started).toEqual([a.id]);

    // 结束第一轮后，排队的第二轮单独开回合。
    context.scheduler.turnEnded(a.id, "turn-1");
    await context.flush();
    expect(context.started).toEqual([a.id, a.id]);

    // 情况 2：来源非 user（如 room），即使没传 separateTurn 也不走并入捷径。
    const b = context.newSession("B");
    await context.send(b.id, "user-first");
    const fromRoom = await context.send(b.id, "room-second", { source: "room" });
    expect(fromRoom.queued).toEqual({ itemId: expect.any(String), position: 1 });
    expect(fromRoom.turnRef).toBeNull();
  });

  it("正跑讨论回合时用户消息也排队；正跑用户回合时用户消息照旧走捷径", async () => {
    const context = setup();
    const shared = context.newSession("共享会话");
    const roomFirst = await context.send(shared.id, "讨论请求", { source: "room", separateTurn: true });
    expect(roomFirst.queued).toBeUndefined();
    expect(roomFirst.turnRef?.turnId).toBe("turn-1");
    expect(context.scheduler.runningSource(shared.id)).toBe("room");

    // 正在跑讨论触发的回合：主人发的消息排队，不并入。
    const ownerFollowup = await context.send(shared.id, "主人私话");
    expect(ownerFollowup.queued).toEqual({ itemId: expect.any(String), position: 1 });
    expect(ownerFollowup.turnRef).toBeNull();
    expect(context.started).toEqual([shared.id]);

    // 讨论回合结束后，主人的消息开始跑（来源为 user）；此时主人再发消息照旧走捷径并入。
    context.scheduler.turnEnded(shared.id, "turn-1");
    await context.flush();
    expect(context.started).toEqual([shared.id, shared.id]);
    expect(context.scheduler.runningSource(shared.id)).toBe("user");

    const ownerMerged = await context.send(shared.id, "补充一句");
    expect(ownerMerged.queued).toBeUndefined();
    expect(context.started).toEqual([shared.id, shared.id, shared.id]);
    expect(context.scheduler.snapshot().running).toHaveLength(1);
  });

  it("onQueued 在排队时同步调用（waitForTurn 为 false 与 true 都调），立即放行时不调用", async () => {
    const context = setup();
    const session = context.newSession("S");
    const immediateCalls: Array<[string, number]> = [];
    await context.send(session.id, "first", { onQueued: (itemId, position) => immediateCalls.push([itemId, position]) });
    expect(immediateCalls).toEqual([]);

    // waitForTurn: false
    const nonWaitingCalls: Array<[string, number]> = [];
    const second = await context.send(session.id, "second", {
      separateTurn: true,
      onQueued: (itemId, position) => nonWaitingCalls.push([itemId, position]),
    });
    expect(nonWaitingCalls).toEqual([[second.queued!.itemId, 1]]);

    // waitForTurn: true，在 await ticket.admitted 之前同步触发
    const waitingCalls: Array<[string, number]> = [];
    const thirdPromise = context.send(session.id, "third", {
      source: "room",
      separateTurn: true,
      waitForTurn: true,
      onQueued: (itemId, position) => waitingCalls.push([itemId, position]),
    });
    // 让 send 前半段的 async（ensureReadyOrRebuild / mapContent）跑完，进入排队
    await context.flush();
    expect(waitingCalls).toHaveLength(1);
    expect(waitingCalls[0]).toEqual([expect.any(String), 2]);

    // 释放前面两轮，third 正常放行
    context.scheduler.turnEnded(session.id, "turn-1");
    await context.flush();
    context.scheduler.turnEnded(session.id, "turn-2");
    expect((await thirdPromise).turnRef?.turnId).toBe("turn-3");
  });

  it("roomSource 写进 message.submitted.payload.source，未传时不写 source", async () => {
    const context = setup();
    const session = context.newSession("S");
    const roomSource: MessageRoomSourceDto = {
      kind: "room",
      roomId: "room-1",
      roomName: "导出接口讨论",
      threadRootId: "msg-root",
      messageId: "msg-42",
      runId: "run-9",
      author: { id: "u-wang", displayName: "小王" },
      byOwner: false,
    };
    await context.send(session.id, "帮忙看下导出接口", { source: "room", separateTurn: true, roomSource });
    const submittedWithRoom = context.events.find((event) => event.type === "message.submitted");
    expect(submittedWithRoom?.payload).toMatchObject({ source: roomSource });

    const plainSession = context.newSession("Plain");
    await context.send(plainSession.id, "普通消息");
    const submittedPlain = context.events.find((event) => event.sessionId === plainSession.id && event.type === "message.submitted");
    expect(submittedPlain?.payload).not.toHaveProperty("source");
  });

  it("按项取消只取消这一项，同一会话里别的排队项照常放行，waitForTurn 收到 SchedulerCancelledError", async () => {
    const context = setup();
    const session = context.newSession("S");
    const first = await context.send(session.id, "running-turn");
    expect(first.turnRef?.turnId).toBe("turn-1");

    let roomItemId: string | null = null;
    const roomWaiting = context
      .send(session.id, "room-task", {
        source: "room",
        separateTurn: true,
        waitForTurn: true,
        onQueued: (itemId) => {
          roomItemId = itemId;
        },
      })
      .catch((error: unknown) => error);
    await context.flush();
    expect(roomItemId).not.toBeNull();

    // 同一会话里再排一条主人消息
    const ownerQueued = await context.send(session.id, "owner-next");
    expect(ownerQueued.queued?.position).toBe(2);

    // 按项取消讨论那一项，不影响主人的排队项
    expect(context.scheduler.cancel(roomItemId!, "owner_cancelled")).toBe(true);
    const error = await roomWaiting;
    expect(error).toBeInstanceOf(SchedulerCancelledError);
    expect((error as SchedulerCancelledError).reason).toBe("owner_cancelled");
    expect(context.scheduler.position(ownerQueued.queued!.itemId)).toBe(1);

    // 正在跑的回合结束后，主人的排队项照常放行
    context.scheduler.turnEnded(session.id, "turn-1");
    await context.flush();
    expect(context.started).toEqual([session.id, session.id]);
    expect(context.events.filter((event) => event.type === "turn.dequeued").map((event) => event.payload)).toEqual([
      expect.objectContaining({ queueItemId: roomItemId, reason: "owner_cancelled" }),
      expect.objectContaining({ queueItemId: ownerQueued.queued!.itemId, reason: "started", turnId: "turn-2" }),
    ]);
  });
});

describe("会话在自己的工作目录里干活（并行试做，S10）", () => {
  it("记了工作目录的会话：回合在那个目录开（projectRoot / workspaceRoots），不给原项目目录存档；其余照旧", async () => {
    const database = openBetterSqlite3Database(":memory:");
    runMigrations(database);
    closers.push(() => database.close());
    const projects = new ProjectRepository(database);
    const sessions = new SessionRepository(database);
    const threads = new SessionThreadRepository(database);
    const project = projects.create({ name: "p", rootPath: "/tmp/suduo-main", rootPathKey: "/tmp/suduo-main" });
    const attach = (sessionId: string) =>
      threads.attach({ sessionId, threadRef: { runtimeId: "codex-local", runtimeKind: "codex", threadId: "t-" + sessionId }, role: "primary", ordinal: 0, primary: true, metadata: {} });
    const trial = sessions.create({ projectId: project.id, title: "试做", state: "active", graph: { parentSessionId: null, rootSessionId: null, relation: "trial" }, workspacePath: "/tmp/suduo-worktree/codex" });
    const plain = sessions.create({ projectId: project.id, title: "普通", state: "active" });
    attach(trial.id);
    attach(plain.id);
    const roots: Array<[string, string, string[]]> = [];
    const checkpoints: string[] = [];
    const runtimes = {
      get: () => ({
        startTurn: async (input: { sessionId: string; projectRoot: string; workspaceRoots: string[] }) => {
          roots.push([input.sessionId, input.projectRoot, input.workspaceRoots]);
          return { turnRef: { threadId: "t", turnId: "turn-" + input.sessionId }, acceptedAt: 1 };
        },
      }),
    } as unknown as RuntimeRegistry;
    const service = new MessageService(
      projects,
      sessions,
      threads,
      runtimes,
      { ensureReadyOrRebuild: async () => null } as unknown as RuntimeSupervisor,
      { append: () => ({ seq: 1 }) } as unknown as EventLedger,
      null,
      { roots: () => [] },
      { autoCheckpoint: async (_projectId: string, root: string) => void checkpoints.push(root) } as never,
      null,
      new WorkspaceContextResolver((sessionId) => sessions.getById(sessionId)?.workspacePath ?? null),
    );
    await service.send(trial.id, { content: [{ type: "text", text: "做" }] }, "k1");
    await service.send(plain.id, { content: [{ type: "text", text: "做" }] }, "k2");
    expect(roots).toEqual([
      [trial.id, "/tmp/suduo-worktree/codex", ["/tmp/suduo-worktree/codex"]],
      [plain.id, "/tmp/suduo-main", ["/tmp/suduo-main"]],
    ]);
    expect(checkpoints).toEqual(["/tmp/suduo-main"]);
  });
});

describe("重启后给排队中的消息收尾", () => {
  it("排队之后没有出队（含开起来了）、开不起来记录的都记一笔：同一会话排着两条也都收；会自动重排的记 requeued，并带回内容", () => {
    const record = (seq: number, sessionId: string, type: string, payload: JsonValue) =>
      ({ seq, eventId: "e" + String(seq), sessionId, sessionThreadId: "st-" + sessionId, source: "x", type, payload, threadRef: { runtimeId: "r", runtimeKind: "codex", threadId: "t" }, turnRef: null, ts: seq, dedupeKey: null, createdAt: seq }) as never;
    const appended: Array<{ sessionId: string; payload: JsonValue }> = [];
    const closed = closeQueuedAfterRestart(
      {
        listQueueEvents: () => [
          record(2, "s1", "turn.queued", { clientTurnId: "c1", queueItemId: "q1", source: "user" }),
          record(4, "s1", "turn.queued", { clientTurnId: "c1b", queueItemId: "q1b", source: "user" }),
          record(5, "s2", "turn.queued", { clientTurnId: "c2", queueItemId: "q2", source: "user" }),
          record(6, "s2", "turn.dequeued", { clientTurnId: "c2", reason: "started", turnId: "t2" }),
          record(7, "s3", "turn.queued", { clientTurnId: "c3", queueItemId: "q3", source: "user" }),
          record(8, "s3", "turn.dequeued", { clientTurnId: "c3", reason: "cancelled" }),
          record(10, "child", "turn.queued", { clientTurnId: "c4", queueItemId: "q4", source: "delegate" }),
        ],
        // 只给委派的取内容。
        submittedContent: (sessionId: string, clientTurnId: string) => (sessionId === "child" && clientTurnId === "c4" ? [{ type: "text", text: "委派任务" }] : null),
      },
      { append: (input: { sessionId: string; event: { payload: JsonValue } }) => appended.push({ sessionId: input.sessionId, payload: input.event.payload }) } as never,
      (message) => message.source === "delegate",
    );
    expect(appended).toEqual([
      { sessionId: "s1", payload: { clientTurnId: "c1", queueItemId: "q1", reason: "restart" } },
      { sessionId: "s1", payload: { clientTurnId: "c1b", queueItemId: "q1b", reason: "restart" } },
      { sessionId: "child", payload: { clientTurnId: "c4", queueItemId: "q4", reason: "requeued" } },
    ]);
    expect(closed.find((message) => message.sessionId === "child")).toEqual({ sessionId: "child", clientTurnId: "c4", source: "delegate", content: [{ type: "text", text: "委派任务" }] });
  });

  it("按 clientTurnId 从真账本取回已提交消息的内容（SQLite json_extract）", () => {
    const database = openBetterSqlite3Database(":memory:");
    runMigrations(database);
    closers.push(() => database.close());
    const project = new ProjectRepository(database).create({ name: "p", rootPath: "/tmp/suduo-requeue", rootPathKey: "/tmp/suduo-requeue" });
    const session = new SessionRepository(database).create({ projectId: project.id, title: "子任务", state: "active" });
    const events = new EventRepository(database);
    const append = (clientTurnId: string, text: string) =>
      events.append({ sessionId: session.id, source: "test", type: "message.submitted", payload: { clientTurnId, content: [{ type: "text", text }] }, threadRef: null, turnRef: null, ts: 1 });
    append("c1", "任务");
    append("c2", "补充");
    expect(events.submittedContent(session.id, "c2")).toEqual([{ type: "text", text: "补充" }]);
    expect(events.submittedContent(session.id, "nope")).toBeNull();
  });
});

describe("重启后给没收尾的回合补终态", () => {
  it("启动前最后一条回合事件还是 turn.started 的记为已停止（reason restart），记在它最后一条事件的时间；会话里最后一轮才另发提示；启动以后的不碰；再跑一次不重复", () => {
    const database = openBetterSqlite3Database(":memory:");
    runMigrations(database);
    closers.push(() => database.close());
    const project = new ProjectRepository(database).create({ name: "p", rootPath: "/tmp/suduo-restart", rootPathKey: "/tmp/suduo-restart" });
    const sessions = new SessionRepository(database);
    const a = sessions.create({ projectId: project.id, title: "a", state: "active" });
    const b = sessions.create({ projectId: project.id, title: "b", state: "active" });
    const events = new EventRepository(database);
    const threadRef = (threadId: string) => ({ runtimeId: "claude-local", runtimeKind: "claude-sdk", threadId });
    const record = (sessionId: string, threadId: string, turnId: string, type: string, ts: number) =>
      events.append({ sessionId, source: "test", type, payload: { turn: { id: turnId } }, threadRef: threadRef(threadId), turnRef: { threadId, turnId }, ts });
    record(a.id, "th-a", "t1", "turn.started", 100);
    record(a.id, "th-a", "t1", "turn.completed", 110);
    // t2 卡住了（早就没动静），之后这个会话又开过 t3、t3 也没收尾。
    record(a.id, "th-a", "t2", "turn.started", 200);
    record(a.id, "th-a", "t2", "item.completed", 260);
    record(a.id, "th-a", "t3", "turn.started", 900);
    record(a.id, "th-a", "t3", "item.started", 950);
    record(b.id, "th-b", "t4", "turn.started", 300);
    record(b.id, "th-b", "t4", "turn.interrupted", 310);
    // c：卡住的 t6 之后这个会话又正常跑完过 t7，只补终态、不另发提示。
    const c = sessions.create({ projectId: project.id, title: "c", state: "active" });
    record(c.id, "th-c", "t6", "turn.started", 400);
    record(c.id, "th-c", "t7", "turn.started", 500);
    record(c.id, "th-c", "t7", "turn.completed", 520);
    const startupSeq = events.lastSeq();
    record(b.id, "th-b", "t5", "turn.started", 5_000);
    const ledger = { append: (input: { sessionId: string; sessionThreadId: string | null; event: Parameters<EventRepository["append"]>[0] }) => events.append({ ...input.event, sessionId: input.sessionId }).event };
    expect(closeRunningTurnsAfterRestart(events, ledger as never, startupSeq)).toBe(3);
    expect(events.listAfter(c.id, startupSeq, 50).map((event) => [event.type, event.turnRef?.turnId ?? null, event.ts])).toEqual([["turn.interrupted", "t6", 400]]);
    expect(events.listRunningTurnRefs(a.id)).toEqual([]);
    expect(events.listRunningTurnRefs(b.id)).toEqual([{ threadId: "th-b", turnId: "t5" }]);
    const added = events.listAfter(a.id, startupSeq, 50);
    expect(added.map((event) => [event.type, event.turnRef?.turnId ?? null, event.ts])).toEqual([
      ["turn.interrupted", "t2", 260],
      ["turn.interrupted", "t3", 950],
      ["runtime.warning", null, 950],
    ]);
    expect(added[0]!.payload).toMatchObject({ reason: "restart", turn: { id: "t2", status: "interrupted" } });
    expect(added[2]!.payload).toMatchObject({ code: "turn-ended-by-restart" });
    expect(events.listAfter(b.id, startupSeq, 50).map((event) => event.type)).toEqual(["turn.started"]);
    // 下次启动：补过的不再补（t5 是本次启动开的，那时还在跑，才轮到它）。
    expect(closeRunningTurnsAfterRestart(events, ledger as never, events.lastSeq())).toBe(1);
    expect(closeRunningTurnsAfterRestart(events, ledger as never, events.lastSeq())).toBe(0);
  });
});

