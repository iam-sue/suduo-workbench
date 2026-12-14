import { describe, expect, it } from "vitest";
import type { AgentRuntime, EventEnvelope, JsonValue, SessionTitleInput } from "@suduo/client-contracts";
import { EventLedger } from "../src/application/event-ledger.js";
import { SessionTitleService } from "../src/application/session-title-service.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { loadM1Migrations, runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { ApprovalRepository } from "../src/infrastructure/db/repositories/approval-repository.js";
import { EventRepository } from "../src/infrastructure/db/repositories/event-repository.js";
import { ExternalSessionRefRepository } from "../src/infrastructure/db/repositories/external-session-ref-repository.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { RequirementSessionRefRepository } from "../src/infrastructure/db/repositories/requirement-session-ref-repository.js";
import { SessionRepository, type CreateSessionInput } from "../src/infrastructure/db/repositories/session-repository.js";
import { SessionThreadRepository } from "../src/infrastructure/db/repositories/session-thread-repository.js";

const SESSION_HANDLE = "0f8fad5b-d9cb-469f-a165-70867728950e";

/** 假运行时：按脚本给名字，记下每次询问。 */
function titleRuntime(answer: (input: SessionTitleInput) => Promise<string | null> | string | null, runtimeId = "codex-local") {
  const calls: SessionTitleInput[] = [];
  const runtime = {
    runtimeId,
    runtimeKind: "codex",
    sessionTitle: async (input: SessionTitleInput) => {
      calls.push(input);
      return answer(input);
    },
  } as unknown as AgentRuntime;
  return { runtime, calls };
}

function createContext(runtime: AgentRuntime | null) {
  const database = openBetterSqlite3Database(":memory:");
  runMigrations(database);
  const projects = new ProjectRepository(database);
  const sessions = new SessionRepository(database);
  const threads = new SessionThreadRepository(database);
  const events = new EventRepository(database);
  const published: Array<EventEnvelope<string, JsonValue>> = [];
  const ledger = new EventLedger(database, events, new ApprovalRepository(database), { publish: (event) => published.push(event) });
  const project = projects.create({ name: "电商后台", rootPath: "/tmp/shop", rootPathKey: "/tmp/shop" });
  const logs: Array<Record<string, unknown>> = [];
  const service = new SessionTitleService({
    sessions,
    events,
    projects,
    threads,
    runtimes: {
      get: (runtimeId) => {
        if (runtime === null || runtime.runtimeId !== runtimeId) throw new Error("runtime not registered: " + runtimeId);
        return runtime;
      },
    },
    ledger,
    log: (line) => logs.push(line),
  });
  const create = (input: Partial<CreateSessionInput> & { title?: string } = {}) => {
    const session = sessions.create({ projectId: project.id, title: "新会话", titleSource: "default", state: "active", ...input });
    threads.attach({ sessionId: session.id, threadRef: { runtimeId: "codex-local", runtimeKind: "codex", threadId: "thread-" + session.id }, primary: true });
    return session;
  };
  let ordinal = 0;
  const submit = (sessionId: string, text: string | null) => {
    ordinal += 1;
    const event = ledger.append({
      sessionId,
      sessionThreadId: null,
      event: {
        source: "suduo:api",
        type: "message.submitted",
        payload: { content: text === null ? [{ type: "local-image", attachmentId: "a.png" }] : [{ type: "text", text }], clientTurnId: "c" + String(ordinal) },
        threadRef: null,
        turnRef: null,
        ts: ordinal,
        dedupeKey: "m" + String(ordinal),
      },
    });
    service.onEvent(event);
  };
  const completeTurn = (sessionId: string) =>
    service.askAgent(sessionId);
  const titleEvents = (sessionId: string) =>
    published.filter((event) => event.sessionId === sessionId && event.type === "session.title-updated").map((event) => event.payload);
  return { database, sessions, service, create, submit, completeTurn, titleEvents, logs, project, threads };
}

describe("会话自动命名", () => {
  it("没给标题的会话：第一条带文字的消息占位（只一次），回合结束后换成 Agent 起的名字（清洗过），之后不再改", async () => {
    const { runtime, calls } = titleRuntime(() => '{"title": "「OrderService 分页查询超时」。"}');
    const context = createContext(runtime);
    try {
      const session = context.create();
      context.submit(session.id, null);
      expect(context.sessions.getById(session.id)).toMatchObject({ title: "新会话", titleSource: "default" });
      context.submit(session.id, "订单列表接口超时，帮我看看 OrderService 的分页查询怎么回事");
      expect(context.sessions.getById(session.id)).toMatchObject({ title: "订单列表接口超时，帮我看看 OrderService 的分页…", titleSource: "first_message" });
      context.submit(session.id, "第二条消息不改名");
      expect(context.sessions.getById(session.id)?.title).toBe("订单列表接口超时，帮我看看 OrderService 的分页…");

      await context.completeTurn(session.id);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        sessionId: session.id,
        threadRef: { threadId: "thread-" + session.id },
        cwd: "/tmp/shop",
        firstMessage: "订单列表接口超时，帮我看看 OrderService 的分页查询怎么回事",
        model: null,
        mayGenerate: true,
      });
      const named = context.sessions.getById(session.id)!;
      expect(named).toMatchObject({ title: "OrderService 分页查询超时", titleSource: "agent" });
      // 派生数据：不推高版本号（R5）。
      expect(named.version).toBe(session.version);
      expect(context.titleEvents(session.id)).toEqual([
        { title: "订单列表接口超时，帮我看看 OrderService 的分页…", source: "first_message" },
        { title: "OrderService 分页查询超时", source: "agent" },
      ]);

      await context.completeTurn(session.id);
      expect(calls).toHaveLength(1);
    } finally {
      context.database.close();
    }
  });

  it("人改过名就不再自动改（占位后、Agent 回来前改名也一样）；给定标题、房间任务不动", async () => {
    let release: (title: string) => void = () => undefined;
    const { runtime, calls } = titleRuntime(() => new Promise<string>((resolve) => (release = resolve)));
    const context = createContext(runtime);
    try {
      const session = context.create();
      context.submit(session.id, "先占位");
      const asking = context.completeTurn(session.id);
      expect(context.sessions.update(session.id, null, { title: "订单分页慢查询" })).toBe(true);
      release("Agent 的名字");
      await asking;
      expect(context.sessions.getById(session.id)).toMatchObject({ title: "订单分页慢查询", titleSource: "user" });
      expect(context.titleEvents(session.id)).toEqual([{ title: "先占位", source: "first_message" }]);

      const renamed = context.create();
      context.sessions.update(renamed.id, null, { title: "人起的名" });
      context.submit(renamed.id, "消息");
      await context.completeTurn(renamed.id);
      expect(context.sessions.getById(renamed.id)).toMatchObject({ title: "人起的名", titleSource: "user" });

      const given = context.create({ title: "清理过期优惠券", titleSource: "given" });
      const roomTask = context.create({ kind: "room_task" });
      for (const id of [given.id, roomTask.id]) {
        context.submit(id, "消息");
        await context.completeTurn(id);
      }
      expect(context.sessions.getById(given.id)).toMatchObject({ title: "清理过期优惠券", titleSource: "given" });
      expect(context.sessions.getById(roomTask.id)).toMatchObject({ title: "新会话", titleSource: "default" });
      expect(calls).toHaveLength(1);
    } finally {
      context.database.close();
    }
  });

  it("拿不到名字（null、空、出错）保留占位，最多再问两次；同一会话同时只问一次；运行时不起名就不问", async () => {
    let answer: string | null | Error = null;
    const { runtime, calls } = titleRuntime(() => {
      if (answer instanceof Error) throw answer;
      return answer;
    });
    const context = createContext(runtime);
    try {
      const session = context.create();
      context.submit(session.id, "占位");
      await Promise.all([context.completeTurn(session.id), context.completeTurn(session.id)]);
      expect(calls).toHaveLength(1);
      answer = new Error("boom");
      await context.completeTurn(session.id);
      answer = "终于有名字";
      await context.completeTurn(session.id);
      expect(calls).toHaveLength(2);
      expect(context.sessions.getById(session.id)).toMatchObject({ title: "占位", titleSource: "first_message" });
      expect(context.logs.map((line) => line["event"])).toEqual(["session_title.agent_none", "session_title.agent_failed"]);
    } finally {
      context.database.close();
    }

    const silent = createContext({ runtimeId: "codex-local", runtimeKind: "codex" } as unknown as AgentRuntime);
    try {
      const session = silent.create();
      silent.submit(session.id, "占位");
      await silent.completeTurn(session.id);
      expect(silent.sessions.getById(session.id)).toMatchObject({ title: "占位", titleSource: "first_message" });
    } finally {
      silent.database.close();
    }
  });

  it("只发了图片：照样问 Agent（Claude 可能已起好），但不记次数；有了文字再问才记，记满两次不再问（重启也算数）", async () => {
    const { runtime, calls } = titleRuntime(() => null);
    const context = createContext(runtime);
    try {
      const session = context.create();
      context.submit(session.id, null);
      await context.completeTurn(session.id);
      await context.completeTurn(session.id);
      expect(calls.map((call) => call.firstMessage)).toEqual(["", ""]);
      expect(context.sessions.getById(session.id)).toMatchObject({ title: "新会话", titleSource: "default", titleAttempts: 0 });
      context.submit(session.id, "现在有文字了");
      expect(context.sessions.getById(session.id)?.title).toBe("现在有文字了");
      await context.completeTurn(session.id);
      await context.completeTurn(session.id);
      await context.completeTurn(session.id);
      expect(calls.slice(2).map((call) => call.firstMessage)).toEqual(["现在有文字了", "现在有文字了"]);
      expect(context.sessions.getById(session.id)?.titleAttempts).toBe(2);
    } finally {
      context.database.close();
    }
  });

  it("接着做的会话：去掉预填的「接着 @原会话 继续：」再占位，交给 Agent 的消息也去掉", async () => {
    const { runtime, calls } = titleRuntime(() => null);
    const context = createContext(runtime);
    try {
      const source = context.create();
      const continued = context.create({ graph: { parentSessionId: source.id, rootSessionId: source.id, relation: "continue" } });
      context.submit(continued.id, `接着 [新会话](suduo://session/${SESSION_HANDLE}) 继续：把分页改成游标`);
      expect(context.sessions.getById(continued.id)?.title).toBe("把分页改成游标");
      await context.completeTurn(continued.id);
      expect(calls[0]?.firstMessage).toBe("把分页改成游标");
    } finally {
      context.database.close();
    }
  });

  it("启动补名：还是默认名的先用第一条带文字的消息占位，再只取 Agent 已有的名字（不另调模型）；不发事件", async () => {
    const { runtime, calls } = titleRuntime((input) => (input.sessionId === named ? "Beta-qa项目概述" : null));
    const context = createContext(runtime);
    let named = "";
    try {
      const fresh = context.create();
      named = fresh.id;
      const placeholderOnly = context.create();
      const empty = context.create();
      // 迁移前入账的消息：不经过 onEvent。
      context.database
        .prepare(
          "INSERT INTO events (event_id, session_id, seq, source, type, payload_json, ts, created_at) VALUES (@eventId, @sessionId, @seq, 'suduo:api', 'message.submitted', @payload, 1, 1)",
        )
        .run({ eventId: "e1", sessionId: fresh.id, seq: 1001, payload: JSON.stringify({ content: [{ type: "local-image" }] }) });
      context.database
        .prepare(
          "INSERT INTO events (event_id, session_id, seq, source, type, payload_json, ts, created_at) VALUES (@eventId, @sessionId, @seq, 'suduo:api', 'message.submitted', @payload, 1, 1)",
        )
        .run({ eventId: "e2", sessionId: fresh.id, seq: 1002, payload: JSON.stringify({ content: [{ type: "text", text: "beta-qa 仓库里有什么" }] }) });
      context.database
        .prepare(
          "INSERT INTO events (event_id, session_id, seq, source, type, payload_json, ts, created_at) VALUES (@eventId, @sessionId, @seq, 'suduo:api', 'message.submitted', @payload, 1, 1)",
        )
        .run({ eventId: "e3", sessionId: placeholderOnly.id, seq: 1003, payload: JSON.stringify({ content: [{ type: "text", text: "只有占位" }] }) });

      await context.service.backfill();
      expect(context.sessions.getById(fresh.id)).toMatchObject({ title: "Beta-qa项目概述", titleSource: "agent" });
      expect(context.sessions.getById(placeholderOnly.id)).toMatchObject({ title: "只有占位", titleSource: "first_message" });
      expect(context.sessions.getById(empty.id)).toMatchObject({ title: "新会话", titleSource: "default" });
      expect(calls.every((call) => call.mayGenerate === false)).toBe(true);
      expect(calls.find((call) => call.sessionId === fresh.id)?.firstMessage).toBe("beta-qa 仓库里有什么");
      expect(context.titleEvents(fresh.id)).toEqual([]);
      // 补名不算次数：之后回合结束照样能问两次。
      await context.completeTurn(placeholderOnly.id);
      await context.completeTurn(placeholderOnly.id);
      expect(calls.filter((call) => call.sessionId === placeholderOnly.id && call.mayGenerate === true)).toHaveLength(2);
    } finally {
      context.database.close();
    }
  });
});

describe("029 会话标题来源", () => {
  it("v28 本机库升级：普通会话里还是默认名、没挂需求或 Lark 行的记为 default，其余为 given", () => {
    const database = openBetterSqlite3Database(":memory:");
    try {
      runMigrations(
        database,
        loadM1Migrations().filter((migration) => migration.version <= 28),
        () => 1,
      );
      const project = new ProjectRepository(database).create({ name: "legacy", rootPath: "/tmp/legacy", rootPathKey: "/tmp/legacy" });
      const insert = (id: string, title: string, kind = "normal") =>
        database
          .prepare(
            "INSERT INTO sessions (id, project_id, title, state, kind, created_at, updated_at, last_activity_at, version) VALUES (@id, @projectId, @title, 'active', @kind, 1, 1, 1, 1)",
          )
          .run({ id, projectId: project.id, title, kind });
      insert("zh-default", "新会话");
      insert("en-default", "New session");
      insert("named", "订单导出");
      insert("room", "新会话", "room_task");
      insert("requirement", "新会话");
      insert("external", "新会话");
      new RequirementSessionRefRepository(database).create({
        sessionId: "requirement",
        remoteProjectId: "11111111-1111-4111-8111-111111111111",
        remoteRequirementId: "22222222-2222-4222-8222-222222222222",
        requirementVersion: 1,
      });
      new ExternalSessionRefRepository(database).create({
        sessionId: "external",
        remoteProjectId: "11111111-1111-4111-8111-111111111111",
        externalItemId: "item-1",
        externalItemNumber: 1,
        titleSnapshot: "",
        site: "lark",
        baseToken: "base",
        tableId: "table",
        recordId: "rec",
      });
      expect(runMigrations(database, undefined, () => 2).appliedVersions).toEqual([29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41]);
      const sources = Object.fromEntries(
        database
          .prepare("SELECT id, title_source, title_attempts FROM sessions ORDER BY id")
          .all<{ id: string; title_source: string; title_attempts: number }>()
          .map((row) => [row.id, `${row.title_source}/${String(row.title_attempts)}`]),
      );
      // 老会话的次数直接记满：只取 Agent 已经起好的名字，不另调模型（4.4）。
      expect(sources).toEqual({
        "en-default": "default/2",
        external: "given/0",
        named: "given/0",
        requirement: "given/0",
        room: "given/0",
        "zh-default": "default/2",
      });
      expect(() => database.prepare("UPDATE sessions SET title_source = 'whatever' WHERE id = 'named'").run()).toThrow();
      const sessions = new SessionRepository(database);
      expect(sessions.listAwaitingTitle(10).map((session) => session.id).sort()).toEqual(["en-default", "zh-default"]);
      expect(sessions.create({ projectId: project.id, title: "给定" }).titleSource).toBe("given");
      expect(sessions.create({ projectId: project.id, title: "新会话", titleSource: "default" }).titleSource).toBe("default");
    } finally {
      database.close();
    }
  });
});
