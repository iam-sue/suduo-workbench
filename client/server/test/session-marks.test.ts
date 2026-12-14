import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AgentRuntime,
  ApproveResult,
  CodexTransportFactory,
  RuntimeEventDraft,
  SessionMarkDto,
  StartThreadResult,
  StartTurnInput,
  StartTurnResult,
  UpdateSessionMarkResponse,
} from "@suduo/client-contracts";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import type { DatabasePort } from "../src/infrastructure/db/database-port.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { SessionMarkRepository } from "../src/infrastructure/db/repositories/session-mark-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { createSuDuoApplication } from "../src/server-application.js";
import { localAuthHeader } from "./helpers/local-auth.js";
import { createMinimalHttpContext } from "./helpers/minimal-http-context.js";

/** 会话列表的标记与备注（会话列表标记与备注卡片，迁移 032）。 */

const dirs: string[] = [];
const contexts: Array<ReturnType<typeof createMinimalHttpContext>> = [];
afterEach(async () => {
  for (const context of contexts.splice(0)) await context.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function withDatabase(run: (database: DatabasePort, marks: SessionMarkRepository, newSession: () => string) => void) {
  const database = openBetterSqlite3Database(":memory:");
  try {
    runMigrations(database);
    const project = new ProjectRepository(database).create({ name: "电商后台", rootPath: "/tmp/marks", rootPathKey: "/tmp/marks" });
    const sessions = new SessionRepository(database);
    run(database, new SessionMarkRepository(database), () => sessions.create({ projectId: project.id, title: "会话", state: "active" }).id);
  } finally {
    database.close();
  }
}

function linkRequirement(database: DatabasePort, sessionId: string, requirementId: string) {
  database
    .prepare(
      "INSERT INTO v2_requirement_session_refs (session_id, remote_project_id, remote_requirement_id, requirement_version, created_at) " +
        "VALUES (@sessionId, 'proj-1', @requirementId, 1, 1)",
    )
    .run({ sessionId, requirementId });
}

function linkRow(database: DatabasePort, sessionId: string, itemId: string) {
  database
    .prepare(
      "INSERT INTO v2_external_session_refs (session_id, remote_project_id, external_item_id, site, base_token, table_id, record_id, created_at) " +
        "VALUES (@sessionId, 'proj-1', @itemId, 'lark', 'bas1', 'tbl1', 'rec1', 1)",
    )
    .run({ sessionId, itemId });
}

const mark = (marks: SessionMarkRepository, kind: SessionMarkDto["kind"], targetId: string) => marks.get(kind, targetId);

describe("标记仓储", () => {
  it("标记与备注各改各的；标记换了才换时间；都没了删掉这一条", () => {
    withDatabase((_database, marks) => {
      expect(marks.update("session", "s1", { mark: "parked" }, 1_000)).toEqual({
        item: { kind: "session", targetId: "s1", mark: "parked", markedAt: 1_000, note: null, noteUpdatedAt: null, doneClearedAt: null },
        overwrittenNote: null,
      });
      // 只改备注：标记与标记时间不动。
      marks.update("session", "s1", { note: "等 LK-3 后端合完再来\n字段表在 docs/" }, 2_000);
      expect(mark(marks, "session", "s1")).toMatchObject({ mark: "parked", markedAt: 1_000, note: "等 LK-3 后端合完再来\n字段表在 docs/", noteUpdatedAt: 2_000 });
      // 再标同一种：时间不变；换一种：时间换成这次的。
      marks.update("session", "s1", { mark: "parked" }, 3_000);
      expect(mark(marks, "session", "s1")?.markedAt).toBe(1_000);
      marks.update("session", "s1", { mark: "active" }, 4_000);
      expect(mark(marks, "session", "s1")).toMatchObject({ mark: "active", markedAt: 4_000, noteUpdatedAt: 2_000 });
      // 备注内容没变：备注时间不变；末尾空白去掉、开头缩进保留；只有空白 = 删掉。
      marks.update("session", "s1", { note: "等 LK-3 后端合完再来\n字段表在 docs/  \n" }, 5_000);
      expect(mark(marks, "session", "s1")?.noteUpdatedAt).toBe(2_000);
      marks.update("session", "s1", { note: "  - 第一条\n" }, 6_000);
      expect(mark(marks, "session", "s1")).toMatchObject({ note: "  - 第一条", noteUpdatedAt: 6_000 });
      marks.update("session", "s1", { note: "   \n" }, 7_000);
      expect(mark(marks, "session", "s1")).toMatchObject({ mark: "active", note: null, noteUpdatedAt: null });
      expect(marks.update("session", "s1", { mark: null }, 8_000)).toEqual({ item: null, overwrittenNote: null });
      expect(marks.list()).toEqual([]);
      // 清掉本来就没有的：不报错，也不留空行。
      expect(marks.update("requirement", "never", { mark: null, note: null }, 9_000).item).toBeNull();
      expect(marks.list()).toEqual([]);
    });
  });

  it("备注被别处改过：照样保存（不拒绝），带回被盖掉的那一版；没被改过、或这次没换内容时不带", () => {
    withDatabase((_database, marks) => {
      marks.update("requirement", "r1", { note: "第一版" }, 1_000);
      // 我从 1000 那一版开始改，别处在 2000 改成了「别处的」。
      marks.update("requirement", "r1", { note: "别处的", noteBasis: 1_000 }, 2_000);
      const saved: UpdateSessionMarkResponse = marks.update("requirement", "r1", { note: "我的", noteBasis: 1_000 }, 3_000);
      expect(saved.item).toMatchObject({ note: "我的", noteUpdatedAt: 3_000 });
      expect(saved.overwrittenNote).toEqual({ note: "别处的", updatedAt: 2_000 });
      // 基于最新那一版改：不算覆盖。
      expect(marks.update("requirement", "r1", { note: "我的第二版", noteBasis: 3_000 }, 4_000).overwrittenNote).toBeNull();
      // 开始编辑时没有备注（null），这会儿别处写了：算覆盖。
      marks.update("external_item", "x1", { note: "别处先写的" }, 5_000);
      expect(marks.update("external_item", "x1", { note: "我写的", noteBasis: null }, 6_000).overwrittenNote).toEqual({
        note: "别处先写的",
        updatedAt: 5_000,
      });
      // 内容一样：没盖掉什么。
      marks.update("external_item", "x1", { note: "同一句" }, 7_000);
      expect(marks.update("external_item", "x1", { note: "同一句", noteBasis: 1 }, 8_000).overwrittenNote).toBeNull();
      // 别处删了备注：没有字被盖掉。
      marks.update("session", "s9", { mark: "done" }, 9_000);
      expect(marks.update("session", "s9", { note: "补一句", noteBasis: 1 }, 10_000).overwrittenNote).toBeNull();
    });
  });

  it("你发消息：会话自己的任何标记都清掉且不写 doneClearedAt（无备注删行）；需求组仍只取消已结束并记下时间；别的需求不动", () => {
    withDatabase((database, marks, newSession) => {
      const dev = newSession();
      const lark = newSession();
      const parked = newSession();
      linkRequirement(database, dev, "req-12");
      linkRequirement(database, newSession(), "req-9");
      linkRow(database, lark, "item-3");
      marks.update("session", dev, { mark: "done", note: "压测做完了" }, 1_000);
      marks.update("requirement", "req-12", { mark: "done" }, 1_000);
      marks.update("requirement", "req-9", { mark: "done" }, 1_000);
      marks.update("external_item", "item-3", { mark: "parked" }, 1_000);
      marks.update("session", lark, { mark: "active" }, 1_000);
      marks.update("session", parked, { mark: "parked" }, 1_000);

      marks.afterUserMessage(dev);
      const devMark = mark(marks, "session", dev);
      expect(devMark).toMatchObject({ mark: null, markedAt: null, note: "压测做完了", doneClearedAt: null });
      expect(mark(marks, "requirement", "req-12")).toMatchObject({ mark: null });
      expect(mark(marks, "requirement", "req-12")?.doneClearedAt).not.toBeNull();
      expect(mark(marks, "requirement", "req-9")).toMatchObject({ mark: "done", doneClearedAt: null });

      marks.afterUserMessage(lark);
      // 会话自己的 active 被清掉且无备注直接删行；外部条目组的 parked 保持不变。
      expect(mark(marks, "session", lark)).toBeNull();
      expect(mark(marks, "external_item", "item-3")).toMatchObject({ mark: "parked", doneClearedAt: null });

      marks.afterUserMessage(parked);
      expect(mark(marks, "session", parked)).toBeNull();

      // 人再改标记：「刚被自动取消」的记号清掉（不再提示）；只剩这个记号的一条也一并删掉。
      marks.update("requirement", "req-12", { mark: null }, 9_000);
      expect(mark(marks, "requirement", "req-12")).toBeNull();
    });
  });

  it("clearSessionMark：只清会话的 mark 与 markedAt，备注保留，无别的内容时删行，需求组不受影响", () => {
    withDatabase((_database, marks) => {
      marks.update("session", "with-note", { mark: "parked", note: "等设计稿" }, 1_000);
      marks.update("session", "mark-only", { mark: "done" }, 1_000);
      marks.update("requirement", "mark-only", { mark: "done" }, 1_000);

      marks.clearSessionMark("with-note", 2_000);
      expect(mark(marks, "session", "with-note")).toMatchObject({ mark: null, markedAt: null, note: "等设计稿", noteUpdatedAt: 1_000 });

      marks.clearSessionMark("mark-only", 2_000);
      expect(mark(marks, "session", "mark-only")).toBeNull();
      expect(mark(marks, "requirement", "mark-only")).toMatchObject({ mark: "done" });

      // 没有标记的会话调用不报错。
      marks.clearSessionMark("never", 2_000);
    });
  });

  it("setSessionMark：重复设同一状态也刷新 markedAt、保留备注、清 doneClearedAt", () => {
    withDatabase((database, marks) => {
      marks.update("session", "s1", { mark: "active", note: "留着备注" }, 1_000);
      database.prepare("UPDATE session_list_marks SET done_cleared_at = 1500 WHERE kind = 'session' AND target_id = 's1'").run();

      const updated = marks.setSessionMark("s1", "active", 5_000);
      expect(updated).toEqual({
        kind: "session",
        targetId: "s1",
        mark: "active",
        markedAt: 5_000,
        note: "留着备注",
        noteUpdatedAt: 1_000,
        doneClearedAt: null,
      });
      expect(mark(marks, "session", "s1")).toEqual(updated);

      // 原来没记录时也能直接插入。
      const fresh = marks.setSessionMark("s2", "done", 6_000);
      expect(fresh).toEqual({
        kind: "session",
        targetId: "s2",
        mark: "done",
        markedAt: 6_000,
        note: null,
        noteUpdatedAt: null,
        doneClearedAt: null,
      });
    });
  });

  it("clearSessionMarkIfBefore：仅 marked_at < at 时清除，>= at 或无标记不动", () => {
    withDatabase((_database, marks) => {
      marks.update("session", "s1", { mark: "parked", note: "保留备注" }, 2_000);
      marks.update("session", "s2", { mark: "done" }, 2_000);

      // at <= markedAt：不动。
      marks.clearSessionMarkIfBefore("s1", 1_500, 3_000);
      marks.clearSessionMarkIfBefore("s1", 2_000, 3_000);
      expect(mark(marks, "session", "s1")).toMatchObject({ mark: "parked", markedAt: 2_000, note: "保留备注" });

      // at > markedAt：清 mark / markedAt，备注留着；无备注直接删行。
      marks.clearSessionMarkIfBefore("s1", 2_001, 3_000);
      expect(mark(marks, "session", "s1")).toMatchObject({ mark: null, markedAt: null, note: "保留备注" });

      marks.clearSessionMarkIfBefore("s2", 2_001, 3_000);
      expect(mark(marks, "session", "s2")).toBeNull();

      // 无标记调用不报错。
      marks.clearSessionMarkIfBefore("never", 9_000, 9_000);
    });
  });

  it("你开新会话：所在需求组的「已完成」取消，会话自己的不动；按目标取消（并行试做）", () => {
    withDatabase((database, marks, newSession) => {
      const source = newSession();
      const rowSession = newSession();
      linkRequirement(database, source, "req-12");
      linkRow(database, rowSession, "item-3");
      marks.update("session", source, { mark: "done" }, 1_000);
      marks.update("requirement", "req-12", { mark: "done" }, 1_000);
      marks.update("external_item", "item-3", { mark: "done" }, 1_000);
      marks.update("requirement", "req-5", { mark: "done" }, 1_000);

      marks.afterUserStartedSession(source);
      expect(mark(marks, "session", source)).toMatchObject({ mark: "done" });
      expect(mark(marks, "requirement", "req-12")).toMatchObject({ mark: null });
      marks.afterUserStartedSession(rowSession);
      expect(mark(marks, "external_item", "item-3")).toMatchObject({ mark: null });
      // 普通会话（没挂需求）：没有组可取消。
      marks.afterUserStartedSession(newSession());
      marks.afterUserStartedIn("requirement", "req-5");
      expect(mark(marks, "requirement", "req-5")).toMatchObject({ mark: null });
      expect(mark(marks, "requirement", "req-5")?.doneClearedAt).not.toBeNull();
    });
  });

  it("会话删除：它自己的标记与备注删掉，需求组的留着", () => {
    withDatabase((_database, marks) => {
      marks.update("session", "s1", { mark: "done", note: "x" }, 1_000);
      marks.update("requirement", "s1", { note: "同 id 的需求不受影响" }, 1_000);
      marks.removeForSession("s1");
      expect(marks.list().map((entry) => `${entry.kind}:${entry.targetId}`)).toEqual(["requirement:s1"]);
    });
  });
});

describe("标记接口（HTTP，经 createSuDuoApplication 装配）", () => {
  it("取 / 改 / 参数非法 400；会话删除时一起删、归档时留着", async () => {
    const root = mkdtempSync(join(tmpdir(), "suduo-marks-"));
    dirs.push(root);
    const transport: CodexTransportFactory = {
      kind: "stdio",
      connect: async () => {
        throw new Error("Codex is not used in this test");
      },
    };
    const application = createSuDuoApplication({
      databasePath: join(root, "suduo.sqlite"),
      settingsFile: join(root, "settings.json"),
      secretsFile: join(root, "secrets", "access.json"),
      codexHome: join(root, "codex-home"),
      codexBin: join(root, "no-such-codex"),
      runtimeTransport: transport,
      webRoot: root,
      prewarmAgents: false,
    });
    const headers = { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787", ...localAuthHeader(application) };
    let key = 0;
    const call = (method: "GET" | "PUT" | "DELETE" | "PATCH", url: string, body?: unknown) =>
      application.server.inject({
        method,
        url,
        headers: {
          ...headers,
          "idempotency-key": "marks-" + String(++key),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
      });
    const listed = async () => ((await call("GET", "/api/v1/session-marks")).json() as { items: SessionMarkDto[] }).items;
    try {
      const project = new ProjectRepository(application.database).create({ name: "电商后台", rootPath: root, rootPathKey: root });
      const sessions = new SessionRepository(application.database);
      const archived = sessions.create({ projectId: project.id, title: "导出字段核对", state: "active" });
      const removed = sessions.create({ projectId: project.id, title: "接口压测", state: "active" });

      expect(await listed()).toEqual([]);
      const put = await call("PUT", `/api/v1/session-marks/session/${archived.id}`, { mark: "parked", note: "等 LK-3 后端合完再来" });
      expect(put.statusCode).toBe(200);
      expect(put.json()).toMatchObject({ item: { kind: "session", targetId: archived.id, mark: "parked", note: "等 LK-3 后端合完再来" }, overwrittenNote: null });
      expect((await call("PUT", `/api/v1/session-marks/session/${removed.id}`, { mark: "done" })).statusCode).toBe(200);
      expect((await call("PUT", "/api/v1/session-marks/requirement/req-12", { mark: "active" })).statusCode).toBe(200);
      expect((await call("PUT", "/api/v1/session-marks/external_item/item-3", { note: "a".repeat(2000) })).statusCode).toBe(200);
      // 空对象：什么也不改。
      expect((await call("PUT", "/api/v1/session-marks/external_item/item-3", {})).json()).toMatchObject({ item: { note: "a".repeat(2000) } });

      const invalid: Array<[string, string, unknown]> = [
        ["类型不认识", "/api/v1/session-marks/room/abc", { mark: "done" }],
        ["id 前后有空白", "/api/v1/session-marks/session/%20abc", { mark: "done" }],
        ["标记不认识", "/api/v1/session-marks/session/abc", { mark: "paused" }],
        ["标记不是字符串", "/api/v1/session-marks/session/abc", { mark: 1 }],
        ["备注不是字符串", "/api/v1/session-marks/session/abc", { note: ["x"] }],
        ["备注超长", "/api/v1/session-marks/session/abc", { note: "a".repeat(2001) }],
        ["基准时间不是数字", "/api/v1/session-marks/session/abc", { note: "x", noteBasis: "1" }],
        ["基准时间是小数", "/api/v1/session-marks/session/abc", { note: "x", noteBasis: 1.5 }],
        ["请求体不是对象", "/api/v1/session-marks/session/abc", ["done"]],
      ];
      for (const [name, url, body] of invalid) {
        const response = await call("PUT", url, body);
        expect(response.statusCode, name).toBe(400);
        expect(response.json(), name).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
      }

      expect((await call("PATCH", `/api/v1/sessions/${archived.id}`, { state: "archived" })).statusCode).toBe(200);
      expect((await call("DELETE", `/api/v1/sessions/${removed.id}`)).statusCode).toBeLessThan(300);
      expect(new Set((await listed()).map((entry) => `${entry.kind}:${entry.targetId}`))).toEqual(
        new Set([`session:${archived.id}`, "requirement:req-12", "external_item:item-3"]),
      );
    } finally {
      await application.close();
    }
  });
});

class RecordingRuntime implements AgentRuntime {
  readonly runtimeId = "codex-local";
  readonly runtimeKind = "codex";
  private threadOrdinal = 0;
  private turnOrdinal = 0;
  async startThread(): Promise<StartThreadResult> {
    const thread = {
      threadRef: { runtimeId: this.runtimeId, runtimeKind: this.runtimeKind, threadId: `thread-${String(++this.threadOrdinal)}` },
      role: "primary",
      metadata: {},
    };
    return { primaryThread: thread, threads: [thread] };
  }
  async startTurn(input: StartTurnInput): Promise<StartTurnResult> {
    return { turnRef: { threadId: input.threadRef.threadId, turnId: `turn-${String(++this.turnOrdinal)}` }, acceptedAt: Date.now() };
  }
  async approve(): Promise<ApproveResult> {
    return { acknowledged: true };
  }
  async interrupt(): Promise<void> {
    return undefined;
  }
  async *subscribe(): AsyncIterable<RuntimeEventDraft> {
    yield* [];
  }
}

describe("发消息后自动取消「已完成」（POST /api/v1/sessions/:id/messages）", () => {
  it("消息收下之后告诉标记；没收下（会话不存在）不告诉；标记出错不影响发消息", async () => {
    const calls: string[] = [];
    let fail = false;
    const context = createMinimalHttpContext(new RecordingRuntime(), {
      sessionMarks: {
        list: () => [],
        update: () => ({ item: null, overwrittenNote: null }),
        afterUserMessage: (sessionId) => {
          calls.push(`message:${sessionId}`);
          if (fail) throw new Error("disk full");
        },
        afterUserStartedSession: (sessionId) => calls.push(`started:${sessionId}`),
        afterUserStartedIn: (kind, targetId) => calls.push(`in:${kind}:${targetId}`),
      },
    });
    contexts.push(context);
    let ordinal = 0;
    const post = (url: string, body: unknown) =>
      context.server.inject({
        method: "POST",
        url,
        headers: { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787", "idempotency-key": `key-${String(++ordinal)}`, "content-type": "application/json" },
        payload: JSON.stringify(body),
      });
    const project = await post("/api/v1/projects", { rootPath: context.projectRoot, name: "marks" });
    const session = (await post(`/api/v1/projects/${String(project.json().id)}/sessions`, {})).json() as { id: string };

    expect((await post(`/api/v1/sessions/${session.id}/messages`, { content: [{ type: "text", text: "接着做" }] })).statusCode).toBe(202);
    expect(calls).toEqual([`message:${session.id}`]);
    expect((await post("/api/v1/sessions/no-such-session/messages", { content: [{ type: "text", text: "hi" }] })).statusCode).toBe(404);
    expect(calls).toHaveLength(1);
    fail = true;
    expect((await post(`/api/v1/sessions/${session.id}/messages`, { content: [{ type: "text", text: "再来" }] })).statusCode).toBe(202);
    expect(calls).toHaveLength(2);
  });
});
