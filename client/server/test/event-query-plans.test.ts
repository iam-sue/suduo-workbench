import { describe, expect, it } from "vitest";
import type { JsonValue } from "@suduo/client-contracts";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import type { DatabasePort, SqlParameters } from "../src/infrastructure/db/database-port.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { EventRepository } from "../src/infrastructure/db/repositories/event-repository.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";

/**
 * 「看很多会话的运行状态」「启动时给没收尾的回合补终态」这几条查询，在两百万条事件的账本上曾经一次要几百毫秒到一秒多：
 * 要么走（会话, 序号）索引把这些会话的全部事件读一遍，要么整表扫。本机数据库是同步读的，这段时间整个服务不响应。
 * 这里盯住两件事：查询计划只按「会话 + 类型」在索引里找；结果和先后与原来一样。
 */
function createContext() {
  const database = openBetterSqlite3Database(":memory:");
  runMigrations(database);
  const executed: { sql: string; parameters: SqlParameters | undefined }[] = [];
  /** 原样转给真数据库，顺手记下每条读语句和它的参数。 */
  const recording: DatabasePort = {
    exec: (sql) => database.exec(sql),
    close: () => database.close(),
    transaction: (operation) => database.transaction(operation),
    prepare: (sql) => {
      const statement = database.prepare(sql);
      return {
        run: (parameters) => statement.run(parameters),
        get: <T,>(parameters?: SqlParameters) => {
          executed.push({ sql, parameters });
          return statement.get<T>(parameters);
        },
        all: <T,>(parameters?: SqlParameters) => {
          executed.push({ sql, parameters });
          return statement.all<T>(parameters);
        },
      };
    },
  };
  const project = new ProjectRepository(database).create({ name: "p", rootPath: "/tmp/p", rootPathKey: "/tmp/p" });
  const sessions = new SessionRepository(database);
  const first = sessions.create({ projectId: project.id, title: "a", state: "active" }).id;
  const second = sessions.create({ projectId: project.id, title: "b", state: "active" }).id;
  const events = new EventRepository(recording);
  let ordinal = 0;
  const append = (sessionId: string, type: string, turnId: string | null, payload: JsonValue = {}) => {
    ordinal += 1;
    return events.append({
      sessionId,
      source: "runtime:codex-local",
      type,
      payload,
      threadRef: { runtimeId: "codex-local", runtimeKind: "codex", threadId: "thread-" + sessionId },
      turnRef: turnId === null ? null : { threadId: "thread-" + sessionId, turnId },
      ts: ordinal,
      dedupeKey: "c:" + String(ordinal),
    }).event.seq;
  };
  /** 执行一次调用，返回它发出的每条查询的执行计划（一行一步）。 */
  const plansOf = (call: () => unknown): string[] => {
    executed.length = 0;
    call();
    return executed.flatMap(({ sql, parameters }) =>
      database
        .prepare("EXPLAIN QUERY PLAN " + sql)
        .all<{ detail: string }>(parameters)
        .map((row) => row.detail),
    );
  };
  return { database, events, first, second, append, plansOf };
}

/**
 * 整表（或整个索引）扫事件表；走（会话, 序号）索引把会话的事件全读一遍；按主键范围扫一大段。
 * 计划里带别名的表显示的是别名（这几条语句里事件表的别名是 e、l、b），所以后两种不认表名，只认索引 / 主键范围。
 */
const WHOLE_SESSION_OR_TABLE = /^SCAN (events|e|l|b)\b|USING (COVERING )?INDEX idx_events_session_after\b|USING INTEGER PRIMARY KEY \(rowid[<>]/;
const BY_SESSION_AND_TYPE = /^SEARCH events USING (COVERING )?INDEX idx_events_session_type_after \(session_id=\? AND type=\?/;

/**
 * 明知还在、没有改的：`listRunningTurnsThrough` 给每个没收尾的回合找「它最后一条事件的时间」，
 * 要把这个回合所在会话的事件读一遍（事件没有按回合建的索引）。只在启动时、且确有没收尾的回合时发生，一个回合一次。
 */
const KNOWN_WHOLE_SESSION_READS: Record<string, string[]> = {
  listRunningTurnsThrough: ["SEARCH e USING INDEX idx_events_session_after (session_id=? AND seq<?)"],
};

describe("事件仓库：看多个会话 / 少数几类事件的查询", () => {
  it("只按「会话 + 类型」在索引里找，不整表扫、不把会话的全部事件读一遍", () => {
    const context = createContext();
    try {
      context.append(context.first, "turn.started", "t1");
      context.append(context.first, "message.delta", "t1", { itemId: "m", text: "你" });
      context.append(context.first, "turn.completed", "t1", { turn: { id: "t1", status: "completed" } });
      const calls: Record<string, () => unknown> = {
        listRunStatusEventsForSessions: () => context.events.listRunStatusEventsForSessions([context.first, context.second]),
        listRunningTurnRefs: () => context.events.listRunningTurnRefs(context.first),
        listQueueEvents: () => context.events.listQueueEvents(),
        listRunningTurnsThrough: () => context.events.listRunningTurnsThrough(context.events.lastSeq()),
        listOpenBackgroundTasksThrough: () => context.events.listOpenBackgroundTasksThrough(context.events.lastSeq()),
        countRunningSessionsAfter: () => context.events.countRunningSessionsAfter(0),
      };
      for (const [name, call] of Object.entries(calls)) {
        const plans = context.plansOf(call);
        expect(plans.filter((line) => WHOLE_SESSION_OR_TABLE.test(line)), name).toEqual(KNOWN_WHOLE_SESSION_READS[name] ?? []);
        expect(plans.some((line) => BY_SESSION_AND_TYPE.test(line)), name + "：" + plans.join(" | ")).toBe(true);
      }
    } finally {
      context.database.close();
    }
  });

  it("listRunStatusEventsForSessions：先按会话、会话内按先后（索引里是按类型排的）", () => {
    const context = createContext();
    try {
      const seqs = {
        firstBackground: context.append(context.first, "background.tasks-updated", null, { tasks: [{ id: "b1", title: "跑测试" }] }),
        secondStarted: context.append(context.second, "turn.started", "s1"),
        firstStarted: context.append(context.first, "turn.started", "t1"),
        firstDelta: context.append(context.first, "message.delta", "t1", { itemId: "m", text: "你" }),
        firstCompleted: context.append(context.first, "turn.completed", "t1", { turn: { id: "t1", status: "failed" } }),
        secondInterrupted: context.append(context.second, "turn.interrupted", "s1"),
        firstStartedAgain: context.append(context.first, "turn.started", "t2"),
        secondBackground: context.append(context.second, "background.tasks-updated", null, { tasks: [] }),
      };
      const ofFirst = [seqs.firstBackground, seqs.firstStarted, seqs.firstCompleted, seqs.firstStartedAgain].map((seq) => [context.first, seq]);
      const ofSecond = [seqs.secondStarted, seqs.secondInterrupted, seqs.secondBackground].map((seq) => [context.second, seq]);
      const expected = context.first < context.second ? [...ofFirst, ...ofSecond] : [...ofSecond, ...ofFirst];

      // 传入的会话顺序不影响结果的顺序。
      for (const ids of [[context.first, context.second], [context.second, context.first]]) {
        const rows = context.events.listRunStatusEventsForSessions(ids);
        expect(rows.map((row) => [row.sessionId, row.seq])).toEqual(expected);
      }
      const rows = context.events.listRunStatusEventsForSessions([context.first]);
      expect(rows.map((row) => row.type)).toEqual(["background.tasks-updated", "turn.started", "turn.completed", "turn.started"]);
      expect(rows[0]).toMatchObject({ backgroundTaskCount: 1, backgroundTitle: "跑测试" });
      expect(rows[2]).toMatchObject({ turnStatus: "failed", turnRef: { threadId: "thread-" + context.first, turnId: "t1" } });
    } finally {
      context.database.close();
    }
  });

  it("listRunningTurnRefs：按先后看每个回合最后一条——开始在前、结束在后的回合不算在跑", () => {
    const context = createContext();
    try {
      // 索引里 turn.completed 排在 turn.started 前面：不按序号排回来，t1 会被当成还在跑。
      context.append(context.first, "turn.started", "t1");
      context.append(context.first, "turn.completed", "t1", { turn: { id: "t1", status: "completed" } });
      context.append(context.first, "turn.started", "t2");
      context.append(context.first, "turn.interrupted", "t2");
      expect(context.events.listRunningTurnRefs(context.first)).toEqual([]);

      context.append(context.first, "turn.started", "t3");
      expect(context.events.listRunningTurnRefs(context.first)).toEqual([{ threadId: "thread-" + context.first, turnId: "t3" }]);
      expect(context.events.listRunningTurnRefs(context.second)).toEqual([]);
    } finally {
      context.database.close();
    }
  });

  it("listQueueEvents：所有会话的排队相关事件，按先后", () => {
    const context = createContext();
    try {
      const expected = [
        context.append(context.second, "turn.queued", null, { clientTurnId: "q1" }),
        context.append(context.first, "turn.start-failed", "t0"),
        context.append(context.first, "turn.queued", null, { clientTurnId: "q2" }),
        context.append(context.second, "turn.dequeued", null, { clientTurnId: "q1" }),
      ];
      context.append(context.first, "turn.started", "t1");
      expect(context.events.listQueueEvents().map((event) => event.seq)).toEqual(expected);
    } finally {
      context.database.close();
    }
  });

  it("重启收尾用的两条：只看到某个序号为止，每个会话取最后一条后台任务快照", () => {
    const context = createContext();
    try {
      context.append(context.first, "turn.started", "t1");
      const firstOpen = context.append(context.first, "background.tasks-updated", null, { tasks: [{ id: "b1", title: "构建" }] });
      const firstClosed = context.append(context.first, "background.tasks-updated", null, { tasks: [] });
      const secondStarted = context.append(context.second, "turn.started", "s1");
      const secondOpen = context.append(context.second, "background.tasks-updated", null, { tasks: [{ id: "b2", title: "部署" }, { id: "b3", title: "测试" }] });
      context.append(context.first, "turn.completed", "t1", { turn: { id: "t1", status: "completed" } });

      // 到最后：第一个会话的后台任务已经清空、回合已经结束；第二个会话两样都还开着。
      expect(context.events.listOpenBackgroundTasksThrough(context.events.lastSeq()).map((row) => row.sessionId)).toEqual([context.second]);
      expect(context.events.listRunningTurnsThrough(context.events.lastSeq()).map((row) => [row.sessionId, row.turnId])).toEqual([[context.second, "s1"]]);
      expect(context.events.countRunningSessionsAfter(0)).toBe(1);

      // 只看到第一个会话的后台任务还开着的那一刻：它的回合也还没结束，第二个会话还什么都没有。
      expect(context.events.listOpenBackgroundTasksThrough(firstOpen).map((row) => row.sessionId)).toEqual([context.first]);
      expect(context.events.listRunningTurnsThrough(firstOpen).map((row) => [row.sessionId, row.turnId])).toEqual([[context.first, "t1"]]);
      expect(context.events.listOpenBackgroundTasksThrough(firstClosed)).toEqual([]);
      // 两个会话的回合都还开着的那一刻：按开始的先后列出。
      expect(context.events.listRunningTurnsThrough(secondOpen).map((row) => row.sessionId)).toEqual([context.first, context.second]);
      // 只算某个序号之后开始的回合：第二个会话的回合开始之后就没有新开始的了。
      expect(context.events.countRunningSessionsAfter(secondStarted)).toBe(0);
    } finally {
      context.database.close();
    }
  });

  it("listOpenBackgroundTasksThrough：按各会话最后一条快照的先后；之后开没开过新回合；只剩「等汇总轮」时的取舍", () => {
    const context = createContext();
    try {
      const open = { tasks: [{ id: "b", title: "构建" }] };
      context.append(context.first, "background.tasks-updated", null, open);
      context.append(context.second, "background.tasks-updated", null, open);
      const firstAgain = context.append(context.first, "background.tasks-updated", null, { tasks: [{ id: "b", title: "构建" }, { id: "c", title: "测试" }] });
      // 第一个会话后来又更新过一次：它的最后一条排在第二个会话的后面。
      expect(context.events.listOpenBackgroundTasksThrough(context.events.lastSeq()).map((row) => [row.sessionId, row.laterTurn])).toEqual([
        [context.second, false],
        [context.first, false],
      ]);

      // 最后一条快照之后这个会话又开过回合：照样列出（任务还开着），带上「之后开过回合」。
      const startedAfter = context.append(context.first, "turn.started", "t9");
      expect(context.events.listOpenBackgroundTasksThrough(context.events.lastSeq()).map((row) => [row.sessionId, row.laterTurn])).toEqual([
        [context.second, false],
        [context.first, true],
      ]);
      // 只看到那个回合开始之前：不算开过。
      expect(context.events.listOpenBackgroundTasksThrough(startedAfter - 1).find((row) => row.sessionId === context.first)?.laterTurn).toBe(false);
      expect(context.events.listOpenBackgroundTasksThrough(firstAgain - 1).map((row) => row.sessionId)).toEqual([context.first, context.second]);

      // 任务都结束了、只剩「等汇总轮开始」：之后没开过回合的列出，开过的不列。
      const waiting = context.append(context.second, "background.tasks-updated", null, { tasks: [], awaitingFollowup: true });
      expect(context.events.listOpenBackgroundTasksThrough(context.events.lastSeq()).map((row) => row.sessionId)).toEqual([context.first, context.second]);
      context.append(context.second, "turn.started", "s9");
      expect(context.events.listOpenBackgroundTasksThrough(context.events.lastSeq()).map((row) => row.sessionId)).toEqual([context.first]);
      expect(context.events.listOpenBackgroundTasksThrough(waiting).map((row) => row.sessionId)).toEqual([context.first, context.second]);
    } finally {
      context.database.close();
    }
  });
});
