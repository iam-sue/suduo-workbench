import { gunzipSync } from "node:zlib";
import { request as httpRequest } from "node:http";
import { describe, expect, it } from "vitest";
import {
  HISTORY_STICKY_EVENT_TYPES,
  type AgentRuntime,
  type ApproveResult,
  type JsonValue,
  type RuntimeEventDraft,
  type SessionEventsHistoryPage,
  type StartThreadResult,
  type StartTurnInput,
  type StartTurnResult,
} from "@suduo/client-contracts";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { EventRepository } from "../src/infrastructure/db/repositories/event-repository.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { createMinimalHttpContext, createProjectAndSession } from "./helpers/minimal-http-context.js";

function createContext() {
  const database = openBetterSqlite3Database(":memory:");
  runMigrations(database);
  const project = new ProjectRepository(database).create({ name: "p", rootPath: "/tmp/p", rootPathKey: "/tmp/p" });
  const session = new SessionRepository(database).create({ projectId: project.id, title: "s", state: "active" });
  const events = new EventRepository(database);
  let ordinal = 0;
  /** turnId 为 null = 不带回合的事件（message.submitted）。 */
  const append = (type: string, turnId: string | null, payload: JsonValue = {}) => {
    ordinal += 1;
    return events.append({
      sessionId: session.id,
      source: "runtime:codex-local",
      type,
      payload,
      threadRef: { runtimeId: "codex-local", runtimeKind: "codex", threadId: "thread-1" },
      turnRef: turnId === null ? null : { threadId: "thread-1", turnId },
      ts: ordinal,
      dedupeKey: "c:" + String(ordinal),
    }).event;
  };
  /** 一轮完整的对话：用户消息、回合开始、一条回复（带逐字增量）、回合结束。返回这一轮里紧凑事件的序号。 */
  const completedTurn = (turnId: string): number[] => {
    const kept: number[] = [];
    kept.push(append("message.submitted", null, { content: [{ type: "text", text: turnId }] }).seq);
    kept.push(append("turn.started", turnId).seq);
    kept.push(append("item.started", turnId, { item: { type: "agentMessage", id: turnId + "-m" } }).seq);
    append("message.delta", turnId, { itemId: turnId + "-m", text: "你" });
    append("message.delta", turnId, { itemId: turnId + "-m", text: "好" });
    kept.push(append("item.completed", turnId, { item: { type: "agentMessage", id: turnId + "-m", text: "你好" } }).seq);
    kept.push(append("turn.completed", turnId, { turn: { id: turnId, status: "completed" } }).seq);
    return kept;
  };
  return { database, events, sessionId: session.id, append, completedTurn };
}

describe("历史接口的一页（listHistoryPage）", () => {
  it("状态事件清单 = 快照类 + 线程当前设置", () => {
    expect([...HISTORY_STICKY_EVENT_TYPES]).toEqual(["usage.updated", "background.tasks-updated", "thread.settings-updated"]);
  });

  it("从新到旧分页：先给最新一页，逐页往前恰好取完全部紧凑事件，不带已完成条目的增量", () => {
    const context = createContext();
    try {
      const kept = [...context.completedTurn("t1"), ...context.completedTurn("t2"), ...context.completedTurn("t3")];
      const last = kept.at(-1)!;

      const latest = context.events.listHistoryPage(context.sessionId, 0, null, 5);
      // 最新一页就是最后一轮，页头正好是它的用户消息。
      expect(latest.events.map((event) => event.seq)).toEqual(kept.slice(-5));
      expect(latest.events[0]?.type).toBe("message.submitted");
      expect(latest.through).toBe(last);
      expect(latest.more).toBe(true);

      const collected: number[] = [...latest.events.map((event) => event.seq)];
      let before = latest.events[0]!.seq;
      let more = latest.more;
      let pages = 1;
      while (more) {
        const page = context.events.listHistoryPage(context.sessionId, 0, before, 5);
        expect(page.events.length).toBeGreaterThan(0);
        expect(page.sticky).toBeUndefined();
        collected.unshift(...page.events.map((event) => event.seq));
        before = page.events[0]!.seq;
        more = page.more;
        pages += 1;
      }
      expect(pages).toBe(3);
      expect(collected).toEqual(kept);
    } finally {
      context.database.close();
    }
  });

  it("页头对齐到回合边界：一页装不下整轮时从页内第一条用户消息 / 回合开始起；页内没有边界就不挪", () => {
    const context = createContext();
    try {
      const first = context.completedTurn("t1");
      const second = context.completedTurn("t2");
      // 取 7 条：最新 7 条 = t1 的后 2 条 + t2 的 5 条，页头挪到 t2 的用户消息。
      const page = context.events.listHistoryPage(context.sessionId, 0, null, 7);
      expect(page.events.map((event) => event.seq)).toEqual(second);
      expect(page.more).toBe(true);
      // 接着往前取：t1 整轮。
      const older = context.events.listHistoryPage(context.sessionId, 0, second[0]!, 7);
      expect(older.events.map((event) => event.seq)).toEqual(first);
      expect(older.more).toBe(false);
      // 一页比一轮还小、页内没有边界：原样返回，照样往前推进。
      const tiny = context.events.listHistoryPage(context.sessionId, 0, null, 2);
      expect(tiny.events.map((event) => event.seq)).toEqual(second.slice(-2));
      expect(tiny.more).toBe(true);
    } finally {
      context.database.close();
    }
  });

  it("after 之后没有新事件：空页，through 是账本最后一条，more 为 false", () => {
    const context = createContext();
    try {
      const kept = context.completedTurn("t1");
      const page = context.events.listHistoryPage(context.sessionId, kept.at(-1)!, null, 5);
      expect(page.events).toEqual([]);
      expect(page.through).toBe(kept.at(-1));
      expect(page.more).toBe(false);
    } finally {
      context.database.close();
    }
  });

  it("运行中的回合：还没写完的条目带上已输出的增量（不占 limit），写完了的不带", () => {
    const context = createContext();
    try {
      context.completedTurn("t1");
      const submitted = context.append("message.submitted", null, {}).seq;
      const started = context.append("turn.started", "t2").seq;
      const doneStart = context.append("item.started", "t2", { item: { type: "commandExecution", id: "cmd-done" } }).seq;
      context.append("command.output-delta", "t2", { itemId: "cmd-done", delta: "ok" });
      const doneEnd = context.append("item.completed", "t2", { item: { type: "commandExecution", id: "cmd-done" } }).seq;
      const liveStart = context.append("item.started", "t2", { item: { type: "agentMessage", id: "msg-live" } }).seq;
      const delta1 = context.append("message.delta", "t2", { itemId: "msg-live", text: "正" }).seq;
      const delta2 = context.append("message.delta", "t2", { itemId: "msg-live", text: "在" }).seq;
      const delta3 = context.append("message.delta", "t2", { itemId: "msg-live", text: "写" }).seq;

      const page = context.events.listHistoryPage(context.sessionId, 0, null, 5);
      expect(page.events.map((event) => event.seq)).toEqual([submitted, started, doneStart, doneEnd, liveStart, delta1, delta2, delta3]);
      expect(page.through).toBe(delta3);
      expect(page.more).toBe(true);

      // 写完之后再取：增量不再带，完成事件里有完整内容。
      const completed = context.append("item.completed", "t2", { item: { type: "agentMessage", id: "msg-live", text: "正在写" } }).seq;
      const again = context.events.listHistoryPage(context.sessionId, 0, null, 6);
      expect(again.events.map((event) => event.seq)).toEqual([submitted, started, doneStart, doneEnd, liveStart, completed]);
    } finally {
      context.database.close();
    }
  });

  it("追平（after = 上次收到的最后一条）：之后只有逐字增量时照样带上，不因为没有紧凑事件而漏掉", () => {
    const context = createContext();
    try {
      context.append("message.submitted", null, {});
      context.append("turn.started", "t1");
      context.append("item.started", "t1", { item: { type: "agentMessage", id: "msg-live" } });
      const seen = context.append("message.delta", "t1", { itemId: "msg-live", text: "已" }).seq;
      const delta1 = context.append("message.delta", "t1", { itemId: "msg-live", text: "经" }).seq;
      const delta2 = context.append("message.delta", "t1", { itemId: "msg-live", text: "收" }).seq;

      const onlyDeltas = context.events.listHistoryPage(context.sessionId, seen, null, 50);
      expect(onlyDeltas.events.map((event) => event.seq)).toEqual([delta1, delta2]);
      expect(onlyDeltas.through).toBe(delta2);
      expect(onlyDeltas.more).toBe(false);

      // 增量在前、紧凑事件在后：页头之前的增量也要带上。
      const itemStarted = context.append("item.started", "t1", { item: { type: "commandExecution", id: "cmd" } }).seq;
      const mixed = context.events.listHistoryPage(context.sessionId, seen, null, 50);
      expect(mixed.events.map((event) => event.seq)).toEqual([delta1, delta2, itemStarted]);
    } finally {
      context.database.close();
    }
  });

  it("没写完的条目按条目判定：回合被中断、失败、正常结束之后（后台工具的进度）都保留增量", () => {
    const context = createContext();
    try {
      const submitted = context.append("message.submitted", null, {}).seq;
      const started = context.append("turn.started", "t1").seq;
      const itemStart = context.append("item.started", "t1", { item: { type: "commandExecution", id: "cmd-cut" } }).seq;
      const delta = context.append("command.output-delta", "t1", { itemId: "cmd-cut", delta: "跑到一半" }).seq;
      const interrupted = context.append("turn.interrupted", "t1", {}).seq;
      // 失败的回合也是 turn.completed（status = failed）。
      const failedSubmitted = context.append("message.submitted", null, {}).seq;
      const failedStarted = context.append("turn.started", "t2").seq;
      const failedDelta = context.append("message.delta", "t2", { itemId: "msg-failed", text: "写到一半出错" }).seq;
      const failedCompleted = context.append("turn.completed", "t2", { turn: { id: "t2", status: "failed" } }).seq;
      // 后台工具：发起它的回合正常结束之后进度才陆续来，条目要等后台任务结束才有完成事件。
      const cleanSubmitted = context.append("message.submitted", null, {}).seq;
      const cleanStarted = context.append("turn.started", "t3").seq;
      const toolStart = context.append("item.started", "t3", { item: { type: "mcpToolCall", id: "tool-bg" } }).seq;
      const cleanCompleted = context.append("turn.completed", "t3", { turn: { id: "t3", status: "completed" } }).seq;
      const progress = context.append("tool.progress", "t3", { itemId: "tool-bg", message: "后台跑着" }).seq;

      const page = context.events.listHistoryPage(context.sessionId, 0, null, 50);
      expect(page.events.map((event) => event.seq)).toEqual([
        submitted, started, itemStart, delta, interrupted,
        failedSubmitted, failedStarted, failedDelta, failedCompleted,
        cleanSubmitted, cleanStarted, toolStart, cleanCompleted, progress,
      ]);
      expect(page.more).toBe(false);

      // 往前翻的页（给了 before）同样带上这一页范围里没写完的条目的增量。
      const older = context.events.listHistoryPage(context.sessionId, 0, failedSubmitted, 50);
      expect(older.events.map((event) => event.seq)).toEqual([submitted, started, itemStart, delta, interrupted]);

      // 后台任务结束、条目有了完成事件：进度不再带。
      const toolDone = context.append("item.completed", "t3", { item: { type: "mcpToolCall", id: "tool-bg" } }).seq;
      const after = context.events.listHistoryPage(context.sessionId, cleanSubmitted - 1, null, 50);
      expect(after.events.map((event) => event.seq)).toEqual([cleanSubmitted, cleanStarted, toolStart, cleanCompleted, toolDone]);
    } finally {
      context.database.close();
    }
  });

  it("条目被页的边界切开（增量在这一页、完成事件在更新的页里）：不算没写完；同一页里真没写完的照常带", () => {
    const context = createContext();
    try {
      const submitted = context.append("message.submitted", null, {}).seq;
      const started = context.append("turn.started", "t1").seq;
      const cutStart = context.append("item.started", "t1", { item: { type: "agentMessage", id: "m-cut" } }).seq;
      context.append("message.delta", "t1", { itemId: "m-cut", text: "前半" });
      const openStart = context.append("item.started", "t1", { item: { type: "commandExecution", id: "cmd-open" } }).seq;
      const openDelta = context.append("command.output-delta", "t1", { itemId: "cmd-open", delta: "一直没等到完成事件" }).seq;
      // 页的边界落在这里：下面的事件属于更新的一页。
      const boundary = context.append("item.started", "t1", { item: { type: "commandExecution", id: "cmd-next" } }).seq;
      // 完成事件离边界很远（中间隔着两百多个别的条目的完成事件）也找得到。
      for (let index = 0; index < 230; index += 1) {
        context.append("item.completed", "t1", { item: { type: "commandExecution", id: "other-" + String(index) } });
      }
      context.append("item.completed", "t1", { item: { type: "agentMessage", id: "m-cut", text: "前半后半" } });

      const older = context.events.listHistoryPage(context.sessionId, 0, boundary, 50);
      expect(older.events.map((event) => event.seq)).toEqual([submitted, started, cutStart, openStart, openDelta]);
      expect(older.more).toBe(false);
    } finally {
      context.database.close();
    }
  });

  it("还在跑的回合长过一页：最新一页不含它的 turn.started，放进 sticky；跑完了的回合不带", () => {
    const context = createContext();
    try {
      context.completedTurn("t1");
      context.append("message.submitted", null, {});
      const started = context.append("turn.started", "t2").seq;
      const steps: number[] = [];
      for (let index = 0; index < 6; index += 1) {
        steps.push(context.append("item.started", "t2", { item: { type: "commandExecution", id: "cmd-" + String(index) } }).seq);
        steps.push(context.append("item.completed", "t2", { item: { type: "commandExecution", id: "cmd-" + String(index) } }).seq);
      }

      // 一页 4 条，整页落在 t2 中间、页内没有边界。
      const latest = context.events.listHistoryPage(context.sessionId, 0, null, 4);
      expect(latest.events.map((event) => event.seq)).toEqual(steps.slice(-4));
      expect(latest.more).toBe(true);
      expect(latest.sticky?.map((event) => [event.type, event.seq])).toEqual([["turn.started", started]]);

      // 追平时（给了 after）页没取到下界，也一样带。
      const caughtUp = context.events.listHistoryPage(context.sessionId, started, null, 4);
      expect(caughtUp.more).toBe(true);
      expect(caughtUp.sticky?.map((event) => event.seq)).toEqual([started]);

      // 页里已经有这条 turn.started 时不重复带。
      const whole = context.events.listHistoryPage(context.sessionId, 0, null, 50);
      expect(whole.sticky).toEqual([]);

      // 回合结束后不再带：它不在运行了。
      context.append("turn.completed", "t2", { turn: { id: "t2", status: "completed" } });
      const ended = context.events.listHistoryPage(context.sessionId, 0, null, 4);
      expect(ended.sticky).toEqual([]);
    } finally {
      context.database.close();
    }
  });

  it("快照类每个区间只留最后一条；比最新一页更早的状态事件放进 sticky", () => {
    const context = createContext();
    try {
      const settings = context.append("thread.settings-updated", "t0", { threadSettings: { model: "m-1" } }).seq;
      context.append("usage.updated", "t0", { tokenUsage: { n: 1 } });
      const oldUsage = context.append("usage.updated", "t0", { tokenUsage: { n: 2 } }).seq;
      const background = context.append("background.tasks-updated", "t0", { tasks: [] }).seq;
      const first = context.completedTurn("t1");
      const second = context.completedTurn("t2");

      // 最新一页只有 t2：三样状态事件都更早，全在 sticky 里，各一条、按序号。
      const latest = context.events.listHistoryPage(context.sessionId, 0, null, 5);
      expect(latest.events.map((event) => event.seq)).toEqual(second);
      expect(latest.sticky?.map((event) => event.seq)).toEqual([settings, oldUsage, background]);

      // 页里已经有更新的用量时，不再带更早的那条。
      const newUsage = context.append("usage.updated", "t2", { tokenUsage: { n: 3 } }).seq;
      const withUsage = context.events.listHistoryPage(context.sessionId, 0, null, 6);
      expect(withUsage.events.map((event) => event.seq)).toEqual([...second, newUsage]);
      expect(withUsage.sticky?.map((event) => event.type)).toEqual(["thread.settings-updated", "background.tasks-updated"]);

      // 往前翻到最早一页：区间内的用量只留最后一条。
      const oldest = context.events.listHistoryPage(context.sessionId, 0, first[0]!, 50);
      expect(oldest.events.map((event) => event.seq)).toEqual([settings, oldUsage, background]);
      expect(oldest.more).toBe(false);
      expect(oldest.sticky).toBeUndefined();
    } finally {
      context.database.close();
    }
  });
});

describe("GET /events/history", () => {
  it("返回最新一页；参数不对 400，会话不存在 404", async () => {
    const context = createMinimalHttpContext(new IdleRuntime());
    try {
      const base = await context.listen();
      const { sessionId } = await createProjectAndSession(base, context.projectRoot);
      const first = context.events.append({
        sessionId, source: "runtime:test", type: "message.submitted", payload: { content: [] }, threadRef: null, turnRef: null, ts: 1, dedupeKey: "h:1",
      }).event;
      const second = context.events.append({
        sessionId, source: "runtime:test", type: "message.submitted", payload: { content: [] }, threadRef: null, turnRef: null, ts: 2, dedupeKey: "h:2",
      }).event;

      const response = await fetch(`${base}/api/v1/sessions/${sessionId}/events/history?limit=1`);
      expect(response.status).toBe(200);
      const page = (await response.json()) as SessionEventsHistoryPage;
      expect(page.events.map((event) => event.seq)).toEqual([second.seq]);
      expect(page.through).toBe(second.seq);
      expect(page.more).toBe(true);
      expect(page.sticky).toEqual([]);

      const older = (await (await fetch(`${base}/api/v1/sessions/${sessionId}/events/history?before=${String(second.seq)}`)).json()) as SessionEventsHistoryPage;
      expect(older.events.map((event) => event.seq)).toEqual([first.seq]);
      expect(older.more).toBe(false);

      expect((await fetch(`${base}/api/v1/sessions/${sessionId}/events/history?after=5&before=5`)).status).toBe(400);
      expect((await fetch(`${base}/api/v1/sessions/${sessionId}/events/history?limit=0`)).status).toBe(400);
      expect((await fetch(`${base}/api/v1/sessions/${sessionId}/events/history?limit=1001`)).status).toBe(400);
      expect((await fetch(`${base}/api/v1/sessions/no-such-session/events/history`)).status).toBe(404);
    } finally {
      await context.close();
    }
  });

  it("正文够大且请求方接受 gzip 时压缩；小正文、或不接受 gzip 时原样返回", async () => {
    const context = createMinimalHttpContext(new IdleRuntime());
    try {
      const base = await context.listen();
      const { sessionId } = await createProjectAndSession(base, context.projectRoot);
      const small = await rawGet(`${base}/api/v1/sessions/${sessionId}/events/history`, "gzip");
      expect(small.headers["content-encoding"]).toBeUndefined();
      expect(JSON.parse(small.body.toString("utf8"))).toMatchObject({ events: [], more: false });

      const text = "很长的一段输出。".repeat(2_000);
      context.events.append({
        sessionId, source: "runtime:test", type: "item.completed", payload: { item: { type: "agentMessage", id: "m", text } }, threadRef: null, turnRef: null, ts: 1, dedupeKey: "g:1",
      });

      const compressed = await rawGet(`${base}/api/v1/sessions/${sessionId}/events/history`, "gzip, deflate, br");
      expect(compressed.headers["content-encoding"]).toBe("gzip");
      expect(compressed.headers["vary"]).toContain("Accept-Encoding");
      expect(compressed.body.byteLength).toBeLessThan(text.length);
      const page = JSON.parse(gunzipSync(compressed.body).toString("utf8")) as SessionEventsHistoryPage;
      expect((page.events[0]?.payload as { item: { text: string } }).item.text).toBe(text);

      const plain = await rawGet(`${base}/api/v1/sessions/${sessionId}/events/history`, "identity");
      expect(plain.headers["content-encoding"]).toBeUndefined();
      expect((JSON.parse(plain.body.toString("utf8")) as SessionEventsHistoryPage).events).toHaveLength(1);
    } finally {
      await context.close();
    }
  });
});

/** 不让客户端自动解压，直接看线上的字节与响应头。 */
function rawGet(url: string, acceptEncoding: string): Promise<{ headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { method: "GET", headers: { "accept-encoding": acceptEncoding } }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({ headers: response.headers, body: Buffer.concat(chunks) }));
      response.on("error", reject);
    });
    request.on("error", reject);
    request.end();
  });
}

/** 历史接口不碰运行时：只为凑齐 HTTP 上下文。 */
class IdleRuntime implements AgentRuntime {
  readonly runtimeId = "codex-local";
  readonly runtimeKind = "codex";
  async startThread(): Promise<StartThreadResult> {
    const thread = { threadRef: { runtimeId: this.runtimeId, runtimeKind: this.runtimeKind, threadId: "thread-1" }, role: "primary" as const, metadata: {} };
    return { primaryThread: thread, threads: [thread] };
  }
  async startTurn(input: StartTurnInput): Promise<StartTurnResult> {
    return { turnRef: { threadId: input.threadRef.threadId, turnId: "turn-1" }, acceptedAt: Date.now() };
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
