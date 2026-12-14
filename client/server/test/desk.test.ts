import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AttentionItemDto, JsonValue, Locale } from "@suduo/client-contracts";
import type { RequirementDetailDto } from "@suduo/cloud-contracts";
import { DeskHub, type DeskSignal } from "../src/application/desk/desk-hub.js";
import { DeskService } from "../src/application/desk/desk-service.js";
import {
  RequirementStatusCache,
  type DeskRequirementStatus,
} from "../src/application/desk/requirement-status-cache.js";
import { SessionReadTracker } from "../src/application/desk/session-read-tracker.js";
import { EventBroker } from "../src/application/event-broker.js";
import { EventLedger } from "../src/application/event-ledger.js";
import { SessionListService } from "../src/application/session-list-service.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { loadM1Migrations, runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { ApprovalRepository } from "../src/infrastructure/db/repositories/approval-repository.js";
import { EventRepository } from "../src/infrastructure/db/repositories/event-repository.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { RequirementSessionRefRepository } from "../src/infrastructure/db/repositories/requirement-session-ref-repository.js";
import { SessionListRepository } from "../src/infrastructure/db/repositories/session-list-repository.js";
import { SessionMarkRepository } from "../src/infrastructure/db/repositories/session-mark-repository.js";
import { SessionReadRepository } from "../src/infrastructure/db/repositories/session-read-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { SessionThreadRepository } from "../src/infrastructure/db/repositories/session-thread-repository.js";
import { registerDeskRoutes } from "../src/infrastructure/http/routes/desk-routes.js";
import { registerSessionListRoutes } from "../src/infrastructure/http/routes/session-list-routes.js";

const DAY_MS = 24 * 60 * 60_000;

const cleanupDirs: string[] = [];
afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createHarness(initialNow = 10_000) {
  const database = openBetterSqlite3Database(":memory:");
  runMigrations(database);
  const projects = new ProjectRepository(database);
  const sessions = new SessionRepository(database);
  const threads = new SessionThreadRepository(database);
  const events = new EventRepository(database);
  const approvals = new ApprovalRepository(database);
  const reads = new SessionReadRepository(database);
  const marks = new SessionMarkRepository(database);
  const reqRefs = new RequirementSessionRefRepository(database);
  const broker = new EventBroker();
  const ledger = new EventLedger(database, events, approvals, broker, sessions);
  const hub = new DeskHub();
  const signals: DeskSignal[] = [];
  hub.subscribe((signal) => signals.push(signal));
  const tracker = new SessionReadTracker({ reads, events, sessions, marks, hub });
  broker.subscribeAll((event) => tracker.onEvent(event));

  const workspaceDir = mkdtempSync(join(tmpdir(), "suduo-desk-"));
  cleanupDirs.push(workspaceDir);
  const project = projects.create({ id: "proj-1", name: "SuDuo", rootPath: workspaceDir, rootPathKey: workspaceDir });

  let currentNow = initialNow;
  let threadNo = 0;
  function createSession(
    id: string,
    graph?: { parent: string; relation: "delegate" | "review" | "continue" },
    now = currentNow,
  ) {
    const session = sessions.create({
      id,
      projectId: project.id,
      title: `会话 ${id}`,
      state: "active",
      approvalMode: "ask",
      agentId: "codex",
      now,
      ...(graph === undefined
        ? {}
        : { graph: { parentSessionId: graph.parent, rootSessionId: graph.parent, relation: graph.relation } }),
    });
    threadNo += 1;
    const thread = threads.attach({
      sessionId: session.id,
      threadRef: { runtimeId: "codex-local", runtimeKind: "codex", threadId: `th-${String(threadNo)}` },
      primary: true,
    });
    return { session, thread };
  }

  let turnNo = 0;
  /** 每个会话当前那一轮（结束事件要对上自己那一轮的 id）。 */
  const currentTurn = new Map<string, string>();
  function turn(
    target: ReturnType<typeof createSession>,
    type: "turn.started" | "turn.completed" | "turn.interrupted" | "turn.start-failed",
    status: string | null = null,
    ts = 1_000,
  ): void {
    if (type === "turn.started") {
      turnNo += 1;
      currentTurn.set(target.session.id, `turn-${String(turnNo)}`);
    }
    const turnId = currentTurn.get(target.session.id) ?? "turn-0";
    ledger.append({
      sessionId: target.session.id,
      sessionThreadId: target.thread.id,
      event: {
        source: "runtime",
        type,
        payload: (status === null ? { turn: { id: turnId } } : { turn: { id: turnId, status } }) as JsonValue,
        threadRef: target.thread.threadRef,
        turnRef: { threadId: target.thread.threadRef.threadId, turnId },
        ts,
      },
    });
  }

  function emit(target: ReturnType<typeof createSession>, type: string, payload: JsonValue, ts = currentNow): void {
    ledger.append({
      sessionId: target.session.id,
      sessionThreadId: target.thread.id,
      event: {
        source: "suduo:test",
        type,
        payload,
        threadRef: target.thread.threadRef,
        turnRef: null,
        ts,
      },
    });
  }

  function linkRequirement(sessionId: string, remoteRequirementId: string): void {
    reqRefs.create({
      sessionId,
      remoteProjectId: "remote-proj-1",
      remoteRequirementId,
      requirementVersion: 1,
      requirementNumber: 12,
      requirementTitle: "导出订单",
      now: currentNow,
    });
  }

  const sessionList = new SessionListService({
    list: new SessionListRepository(database),
    threads,
    events,
    approvals,
    reads,
  });
  let attentionItems: AttentionItemDto[] = [];
  let requirementMap = new Map<string, DeskRequirementStatus>();
  const desk = new DeskService({
    list: new SessionListRepository(database),
    sessionList,
    events,
    reads,
    attention: { list: () => ({ items: attentionItems, count: attentionItems.length }) },
    marks,
    requirementStatus: {
      get: (ids) => {
        const result = new Map<string, DeskRequirementStatus>();
        for (const id of ids) {
          const entry = requirementMap.get(id);
          if (entry !== undefined) result.set(id, entry);
        }
        return result;
      },
    },
    now: () => currentNow,
  });

  return {
    database,
    sessions,
    reads,
    marks,
    reqRefs,
    hub,
    signals,
    desk,
    sessionList,
    createSession,
    turn,
    emit,
    linkRequirement,
    setNow: (next: number) => {
      currentNow = next;
    },
    setAttention: (items: AttentionItemDto[]) => {
      attentionItems = items;
    },
    setRequirements: (entries: Record<string, DeskRequirementStatus>) => {
      requirementMap = new Map(Object.entries(entries));
    },
  };
}

const alerts = (signals: DeskSignal[]) => signals.filter((signal) => signal.type === "alert");

describe("SessionReadTracker：一轮结束记未读、发提醒", () => {
  it("完成 → 未读并提醒；看过后清掉；再完成又未读", () => {
    const h = createHarness();
    const a = h.createSession("a");
    h.turn(a, "turn.started");
    expect(h.reads.get("a")).toBeNull();
    h.turn(a, "turn.completed", "completed", 2_000);
    expect(h.reads.get("a")).toEqual({ unread: true, finishedAt: 2_000, outcome: "completed" });
    expect(alerts(h.signals)).toEqual([expect.objectContaining({ sessionId: "a", kind: "completed" })]);

    h.reads.markSeen("a", 3_000);
    expect(h.reads.get("a")?.unread).toBe(false);
    h.turn(a, "turn.started", null, 4_000);
    h.turn(a, "turn.completed", "completed", 5_000);
    expect(h.reads.get("a")?.unread).toBe(true);
  });

  it("失败记 failed；用户停止（interrupted）不算结束、不提醒", () => {
    const h = createHarness();
    const a = h.createSession("a");
    h.turn(a, "turn.started");
    h.turn(a, "turn.completed", "interrupted", 2_000);
    h.turn(a, "turn.started");
    h.turn(a, "turn.interrupted", null, 2_100);
    expect(h.reads.get("a")).toBeNull();
    expect(alerts(h.signals)).toEqual([]);

    h.turn(a, "turn.started");
    h.turn(a, "turn.completed", "failed", 3_000);
    expect(h.reads.get("a")).toEqual({ unread: true, finishedAt: 3_000, outcome: "failed" });
    expect(alerts(h.signals).at(-1)).toMatchObject({ kind: "failed" });
  });

  it("手动标未读：一直未读，直到下次看过", () => {
    const h = createHarness();
    h.createSession("a");
    h.reads.setUnread("a", true, 1_000);
    expect(h.reads.get("a")?.unread).toBe(true);
    expect(h.reads.unreadIds()).toEqual(["a"]);
    h.reads.markSeen("a", 2_000);
    expect(h.reads.get("a")?.unread).toBe(false);
    expect(h.reads.markAllSeen()).toEqual([]);
  });

  it("子会话归到上级：上级在跑时子会话结束不提醒；整棵树停下时按上级完成提醒一次", () => {
    const h = createHarness();
    const lead = h.createSession("lead");
    const worker = h.createSession("worker", { parent: "lead", relation: "delegate" });
    const reviewer = h.createSession("reviewer", { parent: "worker", relation: "review" });
    expect(h.reads.deskRootOf("reviewer")).toBe("lead");
    expect(h.reads.foldedTree("lead").sort()).toEqual(["lead", "reviewer", "worker"]);

    h.turn(lead, "turn.started");
    h.turn(worker, "turn.started");
    h.turn(worker, "turn.completed", "completed", 2_000);
    expect(alerts(h.signals)).toEqual([]);
    expect(h.reads.get("worker")).toBeNull();

    // 主理先收尾，但评审还在跑：仍不提醒。
    h.turn(reviewer, "turn.started");
    h.turn(lead, "turn.completed", "completed", 3_000);
    expect(alerts(h.signals)).toEqual([]);

    h.turn(reviewer, "turn.completed", "failed", 4_000);
    expect(h.reads.get("lead")).toEqual({ unread: true, finishedAt: 4_000, outcome: "completed" });
    expect(alerts(h.signals)).toEqual([expect.objectContaining({ sessionId: "lead", kind: "completed" })]);
    // 「接着做」不收进上级。
    h.createSession("next", { parent: "lead", relation: "continue" });
    expect(h.reads.deskRootOf("next")).toBe("next");
  });

  it("看板会话自己失败马上算，不等子会话", () => {
    const h = createHarness();
    const lead = h.createSession("lead");
    const worker = h.createSession("worker", { parent: "lead", relation: "delegate" });
    h.turn(worker, "turn.started");
    h.turn(lead, "turn.started");
    h.turn(lead, "turn.start-failed", null, 2_000);
    expect(h.reads.get("lead")?.outcome).toBe("failed");
  });

  it("每条相关事件都让看板会话那一项变化（子会话的归到上级）", () => {
    const h = createHarness();
    h.createSession("lead");
    const worker = h.createSession("worker", { parent: "lead", relation: "delegate" });
    h.turn(worker, "turn.started");
    expect(h.signals.at(-1)).toEqual({ type: "changed", sessionId: "lead" });
  });
});

describe("DeskService：看板候选", () => {
  it("子会话收进上级；在跑并上子会话；需要我归到上级；备注取第一行；列表项带未读", () => {
    const h = createHarness();
    const lead = h.createSession("lead");
    const worker = h.createSession("worker", { parent: "lead", relation: "delegate" });
    h.createSession("idle");
    h.turn(worker, "turn.started", null, 9_000);
    h.marks.update("session", "lead", { note: "  \n导出加部门筛选\n做完发产品" });
    h.reads.setUnread("lead", true, 9_500);
    h.setAttention([
      { id: "approval:1", kind: "approval", title: "t", summary: "运行命令：pnpm test", url: "/sessions/worker", createdAt: 9_100, sessionId: "worker", directAction: "approve" },
      { id: "room_mention:1", kind: "room_mention", title: "t", summary: "s", url: "/p", createdAt: 9_000, roomId: "r", directAction: null },
    ]);

    const items = h.desk.list("zh-CN");
    expect(items.map((item) => item.session.id).sort()).toEqual(["idle", "lead"]);
    const item = items.find((entry) => entry.session.id === "lead");
    expect(item).toMatchObject({
      treeRunning: true,
      treeRunningSince: 9_000,
      needs: [{ id: "approval:1", kind: "approval", sessionId: "worker", summary: "运行命令：pnpm test" }],
      mark: { mark: null, noteFirstLine: "导出加部门筛选", noteHasMore: true },
    });
    expect(item?.session.readState).toEqual({ unread: true, finishedAt: null, outcome: null });
    expect(h.desk.item("worker", "zh-CN")?.session.id).toBe("lead");

    // 列表接口：子会话不带未读，看板会话带。
    const listed = h.sessionList.list({}, "zh-CN" as Locale).items;
    expect(listed.find((entry) => entry.id === "worker")?.readState).toBeUndefined();
    expect(listed.find((entry) => entry.id === "idle")?.readState).toEqual({ unread: false, finishedAt: null, outcome: null });
    void lead;
  });

  it("归档的看板会话：单项为 null（前端从看板移除）", () => {
    const h = createHarness();
    h.createSession("a");
    h.database.prepare("UPDATE sessions SET state = 'archived', archived_at = 1 WHERE id = 'a'").run();
    expect(h.desk.item("a", "zh-CN")).toBeNull();
  });
});

describe("看板接口与状态流", () => {
  async function serve(h: ReturnType<typeof createHarness>, overrideMarks?: Parameters<typeof registerDeskRoutes>[1]["marks"]) {
    const server = Fastify();
    server.decorateRequest("locale", "zh-CN");
    registerDeskRoutes(server, {
      desk: h.desk,
      reads: h.reads,
      marks: overrideMarks ?? h.marks,
      hub: h.hub,
      coalesceMs: 5,
      sseHeartbeatMs: 60_000,
    });
    await server.listen({ port: 0, host: "127.0.0.1" });
    const address = server.server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    return { server, base: `http://127.0.0.1:${String(port)}` };
  }

  it("看过 / 标未读 / 全部已读；打开子会话不算看过上级", async () => {
    const h = createHarness();
    h.createSession("lead");
    h.createSession("worker", { parent: "lead", relation: "delegate" });
    const { server } = await serve(h);
    try {
      let response = await server.inject({ method: "PUT", url: "/api/v1/sessions/lead/unread", payload: { unread: true } });
      expect(response.statusCode).toBe(204);
      expect(h.reads.get("lead")?.unread).toBe(true);

      response = await server.inject({ method: "POST", url: "/api/v1/sessions/worker/seen" });
      expect(response.statusCode).toBe(204);
      expect(h.reads.get("lead")?.unread).toBe(true);

      response = await server.inject({ method: "POST", url: "/api/v1/desk/seen-all" });
      expect(response.json()).toEqual({ sessionIds: ["lead"] });
      expect(h.reads.get("lead")?.unread).toBe(false);

      response = await server.inject({ method: "GET", url: "/api/v1/desk" });
      expect((response.json() as { items: unknown[] }).items).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it("状态流：先发快照，之后发单项更新、提醒与「需要我」变化", async () => {
    const h = createHarness();
    const a = h.createSession("a");
    const { server, base } = await serve(h);
    const abort = new AbortController();
    try {
      const response = await fetch(`${base}/api/v1/desk/events`, { signal: abort.signal });
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let text = "";
      const readUntil = async (needle: string) => {
        while (!text.includes(needle)) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error("stream ended");
          text += decoder.decode(chunk.value);
        }
      };
      await readUntil("event: desk.snapshot");
      h.turn(a, "turn.started");
      h.turn(a, "turn.completed", "completed", 2_000);
      h.hub.publish({ type: "attention" });
      await readUntil("event: desk.alert");
      await readUntil("event: attention.changed");
      expect(text).toContain("event: desk.item");
      expect(text.indexOf("event: desk.item")).toBeLessThan(text.indexOf("event: desk.alert"));
      expect(text).toContain('"key":"finish:');
    } finally {
      abort.abort();
      await server.close();
    }
  });

  it("批量设状态 POST /api/v1/desk/state：active/parked/done 写标记留备注并记看过；unread 清标记并标未读；逐个写不做全成全败；参数非法 400", async () => {
    const h = createHarness();
    h.createSession("s1");
    h.createSession("s2");
    h.createSession("s3");
    h.marks.update("session", "s1", { note: "保留备注" }, 1_000);
    h.reads.setUnread("s1", true, 1_000);
    h.reads.setUnread("s2", true, 1_000);
    const { server } = await serve(h);
    try {
      h.signals.length = 0;
      const res1 = await server.inject({
        method: "POST",
        url: "/api/v1/desk/state",
        payload: { sessionIds: ["s1", "s2", "s1"], state: "parked" },
      });
      expect(res1.statusCode).toBe(200);
      expect(res1.json()).toEqual({ sessionIds: ["s1", "s2"] });
      expect(h.marks.get("session", "s1")).toMatchObject({ mark: "parked", note: "保留备注" });
      expect(h.marks.get("session", "s2")).toMatchObject({ mark: "parked", note: null });
      expect(h.reads.get("s1")?.unread).toBe(false);
      expect(h.reads.get("s2")?.unread).toBe(false);
      expect(h.signals.filter((s) => s.type === "changed").map((s) => s.sessionId)).toEqual(["s1", "s2"]);

      // unread：清掉会话标记（备注不动）并标未读。
      h.signals.length = 0;
      const res2 = await server.inject({
        method: "POST",
        url: "/api/v1/desk/state",
        payload: { sessionIds: ["s1", "s2"], state: "unread" },
      });
      expect(res2.statusCode).toBe(200);
      expect(res2.json()).toEqual({ sessionIds: ["s1", "s2"] });
      expect(h.marks.get("session", "s1")).toMatchObject({ mark: null, markedAt: null, note: "保留备注" });
      expect(h.marks.get("session", "s2")).toBeNull();
      expect(h.reads.get("s1")?.unread).toBe(true);
      expect(h.reads.get("s2")?.unread).toBe(true);
      expect(h.signals.filter((s) => s.type === "changed").map((s) => s.sessionId)).toEqual(["s1", "s2"]);

      // 参数非法 400。
      for (const payload of [
        { sessionIds: ["s1"], state: "running" },
        { sessionIds: ["s1"], state: "needs_me" },
        { sessionIds: ["s1"], state: "blocked" },
        { sessionIds: "s1", state: "done" },
        { sessionIds: [""], state: "done" },
        ["s1"],
      ]) {
        const bad = await server.inject({ method: "POST", url: "/api/v1/desk/state", payload });
        expect(bad.statusCode).toBe(400);
      }
    } finally {
      await server.close();
    }

    // 逐个写不做全成全败：中间某一条写失败时其余照常生效，只返回实际改了的 id。
    const partial = await serve(h, {
      setSessionMark: (sessionId, mark, now) => {
        if (sessionId === "s2") throw new Error("disk full");
        return h.marks.setSessionMark(sessionId, mark, now);
      },
      clearSessionMark: (sessionId) => h.marks.clearSessionMark(sessionId),
    });
    try {
      const res = await partial.server.inject({
        method: "POST",
        url: "/api/v1/desk/state",
        payload: { sessionIds: ["s1", "s2", "s3"], state: "done" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ sessionIds: ["s1", "s3"] });
      expect(h.marks.get("session", "s1")?.mark).toBe("done");
      expect(h.marks.get("session", "s3")?.mark).toBe("done");
    } finally {
      await partial.server.close();
    }
  });

  it("A：看板接口重复设同一状态刷新 marked_at，被 7 天自动搁置或需求完成盖过的卡片能改回推进中", async () => {
    const now = Date.now();
    const h = createHarness(now);
    h.createSession("s-7d", undefined, now - 20 * DAY_MS);
    h.marks.update("session", "s-7d", { mark: "active", note: "还在跟进" }, now - 8 * DAY_MS);
    expect(h.desk.item("s-7d", "zh-CN")).toMatchObject({ state: "parked", stateSource: "system" });

    h.createSession("s-req", undefined, now - 10_000);
    h.linkRequirement("s-req", "req-done");
    h.marks.update("session", "s-req", { mark: "active", note: "再补测" }, now - 8_000);
    h.setRequirements({ "req-done": { status: "completed", updatedAt: now - 5_000 } });
    expect(h.desk.item("s-req", "zh-CN")).toMatchObject({ state: "done", stateSource: "system" });

    const { server } = await serve(h);
    try {
      const res = await server.inject({
        method: "POST",
        url: "/api/v1/desk/state",
        payload: { sessionIds: ["s-7d", "s-req"], state: "active" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ sessionIds: ["s-7d", "s-req"] });

      expect(h.marks.get("session", "s-7d")).toMatchObject({ mark: "active", note: "还在跟进" });
      expect(h.marks.get("session", "s-7d")!.markedAt!).toBeGreaterThanOrEqual(now);
      expect(h.desk.item("s-7d", "zh-CN")).toMatchObject({ state: "active", stateSource: "manual" });

      expect(h.marks.get("session", "s-req")).toMatchObject({ mark: "active", note: "再补测" });
      expect(h.marks.get("session", "s-req")!.markedAt!).toBeGreaterThanOrEqual(now);
      expect(h.desk.item("s-req", "zh-CN")).toMatchObject({ state: "active", stateSource: "manual" });
    } finally {
      await server.close();
    }
  });

  it("E：POST /api/v1/desk/state 设 unread 时跳过当前为 needs_me 或 running 的卡片", async () => {
    const h = createHarness(50_000);
    h.createSession("s-need", undefined, 10_000);
    const running = h.createSession("s-run", undefined, 10_000);
    h.createSession("s-active", undefined, 10_000);
    h.createSession("s-parked", undefined, 10_000);
    h.marks.update("session", "s-parked", { mark: "parked", note: "留备注" }, 20_000);
    h.turn(running, "turn.started", null, 30_000);
    h.setAttention([
      { id: "ap:1", kind: "approval", title: "t", summary: "确认", url: "/sessions/s-need", createdAt: 30_000, sessionId: "s-need", directAction: "approve" },
    ]);
    expect(h.desk.item("s-need", "zh-CN")?.state).toBe("needs_me");
    expect(h.desk.item("s-run", "zh-CN")?.state).toBe("running");

    const { server } = await serve(h);
    try {
      h.signals.length = 0;
      const res = await server.inject({
        method: "POST",
        url: "/api/v1/desk/state",
        payload: { sessionIds: ["s-need", "s-run", "s-active", "s-parked"], state: "unread" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ sessionIds: ["s-active", "s-parked"] });
      expect(h.reads.get("s-need")).toBeNull();
      expect(h.reads.get("s-run")).toBeNull();
      expect(h.reads.get("s-active")?.unread).toBe(true);
      expect(h.reads.get("s-parked")?.unread).toBe(true);
      expect(h.marks.get("session", "s-parked")).toMatchObject({ mark: null, note: "留备注" });
      expect(h.signals.filter((s) => s.type === "changed").map((s) => s.sessionId)).toEqual(["s-active", "s-parked"]);
    } finally {
      await server.close();
    }
  });

  it("C：会话列表 PUT /api/v1/session-marks 改会话标记后通知 DeskHub（子会话归根；需求组不发）", async () => {
    const h = createHarness();
    h.createSession("lead");
    h.createSession("worker", { parent: "lead", relation: "delegate" });
    const server = Fastify();
    server.decorateRequest("locale", "zh-CN");
    registerSessionListRoutes(server, {
      sessionList: h.sessionList,
      marks: h.marks,
      desk: { hub: h.hub, reads: h.reads },
    });
    try {
      h.signals.length = 0;
      const r1 = await server.inject({
        method: "PUT",
        url: "/api/v1/session-marks/session/lead",
        payload: { mark: "parked" },
      });
      expect(r1.statusCode).toBe(200);
      expect(h.signals).toEqual([{ type: "changed", sessionId: "lead" }]);

      h.signals.length = 0;
      const r2 = await server.inject({
        method: "PUT",
        url: "/api/v1/session-marks/session/worker",
        payload: { note: "备注" },
      });
      expect(r2.statusCode).toBe(200);
      expect(h.signals).toEqual([{ type: "changed", sessionId: "lead" }]);

      h.signals.length = 0;
      const r3 = await server.inject({
        method: "PUT",
        url: "/api/v1/session-marks/requirement/req-1",
        payload: { mark: "done" },
      });
      expect(r3.statusCode).toBe(200);
      expect(h.signals).toEqual([]);
    } finally {
      await server.close();
    }
  });
});

describe("卡片状态计算与会话变动清标记（进行中看板状态手动管理）", () => {
  it("手动标 parked 后旧失败 / 旧待验收 / 旧未读不再拉回；新 turn.started 清标记回到 running（system）", () => {
    const h = createHarness(50_000);
    const lead = h.createSession("lead");
    const worker = h.createSession("worker", { parent: "lead", relation: "delegate" });
    h.reads.setUnread("lead", true, 40_000);
    h.setAttention([
      { id: "failed:lead", kind: "failed_turn", title: "t", summary: "旧失败", url: "/sessions/lead", createdAt: 30_000, sessionId: "lead", directAction: null },
      { id: "del:1", kind: "delegation_verdict", title: "t", summary: "旧待验收", url: "/sessions/lead", createdAt: 35_000, sessionId: "lead", directAction: null },
    ]);
    expect(h.desk.item("lead", "zh-CN")).toMatchObject({ state: "needs_me", stateSource: "system" });

    // 手动标 parked（带备注）：旧失败、旧待验收、旧未读都不再把它拉回。
    h.marks.update("session", "lead", { mark: "parked", note: "等接口稳定" }, 45_000);
    expect(h.desk.item("lead", "zh-CN")).toMatchObject({
      state: "parked",
      stateSource: "manual",
      mark: { mark: "parked", noteFirstLine: "等接口稳定" },
    });

    // 之后子会话新 turn.started：清掉根会话标记（备注留着），回到系统态；旧 needs 去掉后就是 running。
    h.setAttention([]);
    h.turn(worker, "turn.started", null, 49_000);
    expect(h.marks.get("session", "lead")).toMatchObject({ mark: null, markedAt: null, note: "等接口稳定" });
    expect(h.desk.item("lead", "zh-CN")).toMatchObject({
      state: "running",
      stateSource: "system",
      treeRunning: true,
    });
    void lead;
  });

  it("approval.requested / turn.start-failed / finish / delegation 待验收 / review 意见清掉根会话标记；interrupted 与已验收不清", () => {
    const h = createHarness(100_000);
    const lead = h.createSession("lead");
    const worker = h.createSession("worker", { parent: "lead", relation: "delegate" });

    // 1) approval.requested（子会话）清根标记，无备注直接删行。
    h.marks.update("session", "lead", { mark: "parked" }, 10_000);
    h.emit(worker, "approval.requested", { approvalId: "ap-1", kind: "command" }, 11_000);
    expect(h.marks.get("session", "lead")).toBeNull();

    // 2) turn.start-failed（子会话）清根标记。
    h.marks.update("session", "lead", { mark: "done", note: "留着备注" }, 12_000);
    h.turn(worker, "turn.start-failed", null, 13_000);
    expect(h.marks.get("session", "lead")).toMatchObject({ mark: null, markedAt: null, note: "留着备注" });

    // 3) 一轮结束 finish 清根标记（即使在跑期间被手动标了 parked）。
    h.turn(lead, "turn.started", null, 14_000);
    h.marks.update("session", "lead", { mark: "parked" }, 15_000);
    h.turn(lead, "turn.completed", "completed", 16_000);
    expect(h.marks.get("session", "lead")?.mark).toBeNull();
    expect(h.desk.item("lead", "zh-CN")).toMatchObject({ state: "unread", stateSource: "system" });

    // 4) turn.interrupted 与 turn.completed(interrupted) 不清标记。
    h.turn(lead, "turn.started", null, 17_000);
    h.marks.update("session", "lead", { mark: "parked" }, 18_000);
    h.turn(lead, "turn.interrupted", null, 19_000);
    expect(h.marks.get("session", "lead")?.mark).toBe("parked");
    h.turn(lead, "turn.completed", "interrupted", 20_000);
    expect(h.marks.get("session", "lead")?.mark).toBe("parked");

    // 5) delegation.updated：completed 且无 verdict 清根标记（根 = parentSessionId 的根）；有 verdict 不清。
    h.marks.update("session", "lead", { mark: "done" }, 21_000);
    h.emit(worker, "delegation.updated", { id: "d-1", status: "completed", verdict: "accepted", parentSessionId: "worker" }, 22_000);
    expect(h.marks.get("session", "lead")?.mark).toBe("done");
    h.emit(worker, "delegation.updated", { id: "d-2", status: "completed", verdict: null, parentSessionId: "worker" }, 23_000);
    expect(h.marks.get("session", "lead")?.mark).toBeNull();

    // 6) review.updated：submitted 且有 findings 且没采纳清根标记（根 = targetSessionId 的根）；无 findings 或已采纳不清。
    h.marks.update("session", "lead", { mark: "parked" }, 24_000);
    h.emit(worker, "review.updated", { id: "r-1", status: "submitted", targetSessionId: "worker", findings: [], appliedFindingIds: [] }, 25_000);
    expect(h.marks.get("session", "lead")?.mark).toBe("parked");
    h.emit(worker, "review.updated", { id: "r-2", status: "submitted", targetSessionId: "worker", findings: [{ id: "f1" }], appliedFindingIds: ["f1"] }, 26_000);
    expect(h.marks.get("session", "lead")?.mark).toBe("parked");
    h.emit(worker, "review.updated", { id: "r-3", status: "submitted", targetSessionId: "worker", findings: [{ id: "f1" }], appliedFindingIds: [] }, 27_000);
    expect(h.marks.get("session", "lead")?.mark).toBeNull();
  });

  it("B：重发旧 delegation.updated / review.updated 不清掉之后手动打的标记；标记之后的新变动照常清", () => {
    const h = createHarness(100_000);
    const lead = h.createSession("lead");
    const worker = h.createSession("worker", { parent: "lead", relation: "delegate" });

    // 1) 委派在 10_000 完成，用户在 20_000 手动标 parked，30_000 重发同一委派（delivered=true, updatedAt=30_000 但 finishedAt=10_000）→ 仍是 parked。
    h.emit(
      worker,
      "delegation.updated",
      { id: "d-old", status: "completed", verdict: null, parentSessionId: "worker", finishedAt: 10_000, updatedAt: 10_000 },
      10_000,
    );
    h.marks.update("session", "lead", { mark: "parked" }, 20_000);
    h.emit(
      worker,
      "delegation.updated",
      { id: "d-old", status: "completed", verdict: null, delivered: true, parentSessionId: "worker", finishedAt: 10_000, updatedAt: 30_000 },
      30_000,
    );
    expect(h.marks.get("session", "lead")?.mark).toBe("parked");
    expect(h.desk.item("lead", "zh-CN")).toMatchObject({ state: "parked", stateSource: "manual" });

    // 标记之后发生的新委派（finishedAt=35_000 > 20_000）→ 清掉标记。
    h.emit(
      worker,
      "delegation.updated",
      { id: "d-new", status: "completed", verdict: null, parentSessionId: "worker", finishedAt: 35_000, updatedAt: 35_000 },
      35_000,
    );
    expect(h.marks.get("session", "lead")).toBeNull();

    // 2) 评审在 40_000 提交带意见，用户在 50_000 手动标 parked，60_000 重发同一评审（finishedAt=40_000, updatedAt=60_000）→ 仍是 parked。
    h.emit(
      worker,
      "review.updated",
      { id: "r-old", status: "submitted", targetSessionId: "worker", findings: [{ id: "f1" }], appliedFindingIds: [], finishedAt: 40_000, updatedAt: 40_000 },
      40_000,
    );
    h.marks.update("session", "lead", { mark: "parked" }, 50_000);
    h.emit(
      worker,
      "review.updated",
      { id: "r-old", status: "submitted", targetSessionId: "worker", findings: [{ id: "f1" }], appliedFindingIds: [], finishedAt: 40_000, updatedAt: 60_000 },
      60_000,
    );
    expect(h.marks.get("session", "lead")?.mark).toBe("parked");

    // 评审没有 finishedAt 时退用 updatedAt：早于标记不清，晚于标记清。
    h.emit(
      worker,
      "review.updated",
      { id: "r-no-fin-old", status: "submitted", targetSessionId: "worker", findings: [{ id: "f1" }], appliedFindingIds: [], finishedAt: null, updatedAt: 45_000 },
      62_000,
    );
    expect(h.marks.get("session", "lead")?.mark).toBe("parked");
    h.emit(
      worker,
      "review.updated",
      { id: "r-no-fin-new", status: "submitted", targetSessionId: "worker", findings: [{ id: "f1" }], appliedFindingIds: [], finishedAt: null, updatedAt: 65_000 },
      65_000,
    );
    expect(h.marks.get("session", "lead")).toBeNull();

    // 3) 旧 ts 的 turn.started / approval.requested 不清之后打的标记；新 ts 照常清。
    h.marks.update("session", "lead", { mark: "done" }, 70_000);
    h.emit(lead, "approval.requested", { approvalId: "ap-old", kind: "command" }, 69_000);
    expect(h.marks.get("session", "lead")?.mark).toBe("done");
    h.turn(lead, "turn.started", null, 75_000);
    expect(h.marks.get("session", "lead")).toBeNull();
  });

  it("F：需求 completed 落地为 done 标记，需求重新打开卡片不动，之后会话新一轮清掉回到 running", () => {
    const h = createHarness(50_000);
    const marked = h.createSession("s-marked", undefined, 10_000);
    const unmarked = h.createSession("s-unmarked", undefined, 20_000);
    h.createSession("s-newer", undefined, 20_000);
    h.linkRequirement("s-marked", "req-1");
    h.linkRequirement("s-unmarked", "req-2");
    h.linkRequirement("s-newer", "req-3");

    // 标记在 15_000，需求在 30_000 完成 → 落地成 done 标记（marked_at = now），本次报 system，备注保留。
    h.marks.update("session", "s-marked", { mark: "active", note: "收尾备注" }, 15_000);
    h.setRequirements({
      "req-1": { status: "completed", updatedAt: 30_000 },
      "req-2": { status: "completed", updatedAt: 25_000 },
      "req-3": { status: "completed", updatedAt: 10_000 },
    });
    expect(h.desk.item("s-marked", "zh-CN")).toMatchObject({ state: "done", stateSource: "system", mark: { mark: "done", noteFirstLine: "收尾备注" } });
    expect(h.marks.get("session", "s-marked")).toMatchObject({ mark: "done", markedAt: 50_000, note: "收尾备注" });
    expect(h.desk.item("s-unmarked", "zh-CN")).toMatchObject({ state: "done", stateSource: "system", mark: { mark: "done" } });
    expect(h.marks.get("session", "s-unmarked")).toMatchObject({ mark: "done", markedAt: 50_000 });

    // 需求完成早于最后动静（10_000 < 20_000）→ 不落地，仍为 active（system）。
    expect(h.desk.item("s-newer", "zh-CN")).toMatchObject({ state: "active", stateSource: "system" });
    expect(h.marks.get("session", "s-newer")).toBeNull();

    // 人在需求完成之后（55_000）又手动改回 parked → 以人最后改的为准。
    h.setNow(55_000);
    h.marks.setSessionMark("s-marked", "parked", 55_000);
    expect(h.desk.item("s-marked", "zh-CN")).toMatchObject({ state: "parked", stateSource: "manual" });

    // 需求改回 in_development（重新打开）→ 已落地的 s-unmarked 仍为 done，不跳回。
    h.setNow(60_000);
    h.setRequirements({ "req-2": { status: "in_development", updatedAt: 60_000 } });
    expect(h.desk.item("s-unmarked", "zh-CN")).toMatchObject({ state: "done" });

    // 之后会话有新一轮 → 清掉 done 标记，回到 running（system）。
    h.setNow(65_000);
    h.turn(unmarked, "turn.started", null, 65_000);
    expect(h.marks.get("session", "s-unmarked")).toBeNull();
    expect(h.desk.item("s-unmarked", "zh-CN")).toMatchObject({ state: "running", stateSource: "system" });
    void marked;
  });

  it("RequirementStatusCache：同步读缓存、后台刷新、60 秒有效、查失败当没有不影响其余、变更有 changed 通知", async () => {
    let clock = 1_000;
    const hub = new DeskHub();
    const changed: string[] = [];
    hub.subscribe((signal) => {
      if (signal.type === "changed") changed.push(signal.sessionId);
    });
    const responses = new Map<string, () => Promise<RequirementDetailDto>>();
    responses.set("req-ok", async () => ({ status: "completed", updatedAt: new Date(5_000).toISOString() }) as RequirementDetailDto);
    responses.set("req-fail", async () => {
      throw new Error("offline");
    });
    const getRequirement = vi.fn((id: string) => {
      const handler = responses.get(id);
      return handler ? handler() : Promise.reject(new Error("not found"));
    });
    const cache = new RequirementStatusCache({
      remote: { getRequirement },
      hub,
      sessionsForRequirement: (id) => (id === "req-ok" ? ["s-ok"] : ["s-fail"]),
      ttlMs: 60_000,
      now: () => clock,
    });

    // 首次同步读：缓存未命中返回空，后台发起查询。
    expect(cache.get(["req-ok", "req-fail"]).size).toBe(0);
    await vi.waitFor(() => expect(changed).toEqual(["s-ok"]));
    expect(getRequirement).toHaveBeenCalledTimes(2);

    // 60 秒内再读：命中缓存，不重查；失败的那条当没有，不影响 req-ok。
    clock += 30_000;
    const cached = cache.get(["req-ok", "req-fail"]);
    expect(cached.get("req-ok")).toEqual({ status: "completed", updatedAt: 5_000 });
    expect(cached.has("req-fail")).toBe(false);
    expect(getRequirement).toHaveBeenCalledTimes(2);

    // 60 秒后过期：先返回旧缓存，后台刷新并在变化时通知。
    clock += 40_000;
    responses.set("req-ok", async () => ({ status: "completed", updatedAt: new Date(9_000).toISOString() }) as RequirementDetailDto);
    expect(cache.get(["req-ok"]).get("req-ok")?.updatedAt).toBe(5_000);
    await vi.waitFor(() => expect(changed).toEqual(["s-ok", "s-ok"]));
    expect(cache.get(["req-ok"]).get("req-ok")?.updatedAt).toBe(9_000);
  });

  it("7 天无动静 → parked（不再有 48 小时窗口）；折叠区只含 30 天内、最多 100 张；手动 active 也按 7 天自动搁置", () => {
    const now = 100 * DAY_MS;
    const h = createHarness(now);
    // 5 天前有动静：超过旧 48 小时，仍在看板上且为 active。
    h.createSession("active-5d", undefined, now - 5 * DAY_MS);
    // 8 天前有动静：超过 7 天，自动 parked，仍在 30 天折叠区内。
    h.createSession("parked-8d", undefined, now - 8 * DAY_MS);
    // 40 天前有动静且标了 done（也是 40 天前）：超过 30 天，不进折叠区。
    h.createSession("old-done", undefined, now - 40 * DAY_MS);
    h.marks.update("session", "old-done", { mark: "done" }, now - 40 * DAY_MS);
    // 40 天前有动静，但今天刚标了 parked：marked_at 在 30 天内，进折叠区。
    h.createSession("fresh-parked", undefined, now - 40 * DAY_MS);
    h.marks.update("session", "fresh-parked", { mark: "parked" }, now - 1_000);
    // 40 天前有动静，3 天前手动标了 active：按标记时间算，仍在看板上。
    h.createSession("manual-active-old", undefined, now - 40 * DAY_MS);
    h.marks.update("session", "manual-active-old", { mark: "active" }, now - 3 * DAY_MS);
    // 手动标 active 之后 8 天没动静：自动搁置（system）。
    h.createSession("manual-active-stale", undefined, now - 20 * DAY_MS);
    h.marks.update("session", "manual-active-stale", { mark: "active" }, now - 8 * DAY_MS);

    const items = h.desk.list("zh-CN");
    const byId = new Map(items.map((item) => [item.session.id, item]));
    expect(byId.get("active-5d")).toMatchObject({ state: "active", stateSource: "system" });
    expect(byId.get("parked-8d")).toMatchObject({ state: "parked", stateSource: "system" });
    expect(byId.has("old-done")).toBe(false);
    expect(byId.get("fresh-parked")).toMatchObject({ state: "parked", stateSource: "manual" });
    expect(byId.get("manual-active-old")).toMatchObject({ state: "active", stateSource: "manual" });
    expect(byId.get("manual-active-stale")).toMatchObject({ state: "parked", stateSource: "system" });

    // 再造 105 个 30 天内的已结束会话：折叠区总数截断到 100，看板四列不受影响。
    for (let i = 0; i < 105; i += 1) {
      const id = `done-${String(i).padStart(3, "0")}`;
      h.createSession(id, undefined, now - (10 + i * 0.1) * DAY_MS);
      h.marks.update("session", id, { mark: "done" }, now - (10 + i * 0.1) * DAY_MS);
    }
    const capped = h.desk.list("zh-CN");
    const folded = capped.filter((item) => item.state === "parked" || item.state === "done");
    const board = capped.filter((item) => item.state !== "parked" && item.state !== "done");
    expect(folded).toHaveLength(100);
    expect(board.map((item) => item.session.id).sort()).toEqual(["active-5d", "manual-active-old"]);
    // 最新的 fresh-parked 与 parked-8d 都在前 100 里。
    expect(folded.some((item) => item.session.id === "fresh-parked")).toBe(true);
    expect(folded.some((item) => item.session.id === "parked-8d")).toBe(true);
  });

  it("旧库 blocked 经迁移 041 升级后在看板上显示为 active（manual）", () => {
    const database = openBetterSqlite3Database(":memory:");
    try {
      const all = loadM1Migrations();
      runMigrations(database, all.filter((m) => m.version <= 40), () => 1);
      const workspaceDir = mkdtempSync(join(tmpdir(), "suduo-desk-mig-"));
      cleanupDirs.push(workspaceDir);
      const project = new ProjectRepository(database).create({ id: "p1", name: "P", rootPath: workspaceDir, rootPathKey: workspaceDir });
      new SessionRepository(database).create({ id: "s-blocked", projectId: project.id, title: "旧卡住", state: "active", now: 1_000 });
      database
        .prepare("INSERT INTO session_list_marks (kind, target_id, mark, marked_at, note, note_updated_at, updated_at) VALUES ('session', 's-blocked', 'blocked', 1000, '等依赖', 1000, 1000)")
        .run();

      expect(runMigrations(database, all, () => 2).appliedVersions).toEqual([41]);
      const reads = new SessionReadRepository(database);
      const events = new EventRepository(database);
      const desk = new DeskService({
        list: new SessionListRepository(database),
        sessionList: new SessionListService({
          list: new SessionListRepository(database),
          threads: new SessionThreadRepository(database),
          events,
          approvals: new ApprovalRepository(database),
          reads,
        }),
        events,
        reads,
        attention: { list: () => ({ items: [], count: 0 }) },
        marks: new SessionMarkRepository(database),
        now: () => 5_000,
      });
      expect(desk.item("s-blocked", "zh-CN")).toMatchObject({
        state: "active",
        stateSource: "manual",
        mark: { mark: "active", noteFirstLine: "等依赖" },
      });
    } finally {
      database.close();
    }
  });
});
