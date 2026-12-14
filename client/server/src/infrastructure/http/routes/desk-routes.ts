import { once } from "node:events";
import type { ServerResponse } from "node:http";
import {
  DESK_MANUAL_STATES,
  type BatchSetDeskStateRequest,
  type BatchSetDeskStateResponse,
  type DeskManualState,
  type DeskStreamEvent,
  type ListDeskResponse,
  type Locale,
} from "@suduo/client-contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ApiError } from "../../../application/api-error.js";
import type { DeskHub, DeskSignal } from "../../../application/desk/desk-hub.js";
import type { DeskService } from "../../../application/desk/desk-service.js";
import type { SessionMarkRepository } from "../../db/repositories/session-mark-repository.js";
import type { SessionReadRepository } from "../../db/repositories/session-read-repository.js";

export interface DeskRouteDependencies {
  desk: Pick<DeskService, "list" | "item">;
  reads: Pick<SessionReadRepository, "deskRootOf" | "markSeen" | "setUnread" | "markAllSeen">;
  marks: Pick<SessionMarkRepository, "setSessionMark" | "clearSessionMark">;
  hub: Pick<DeskHub, "publish" | "subscribe">;
  activity?: { retainStream(): () => void };
  sseHeartbeatMs?: number;
  /** 同一会话的变化合并多久再推（后台任务更新可能很密）。 */
  coalesceMs?: number;
}

/**
 * 「进行中」看板与未读（进行中看板与会话完成提醒 §3.5、进行中看板状态手动管理 §5）。
 * 已读与卡片状态是个人状态：以最后一次写为准、不比对版本、不要求幂等键（重复调用结果一样，ADR-0004）；
 * 不核对会话在不在，对不上的看板不显示。
 */
export function registerDeskRoutes(server: FastifyInstance, dependencies: DeskRouteDependencies): void {
  const { desk, reads, marks, hub } = dependencies;

  server.get("/api/v1/desk", async (request): Promise<ListDeskResponse> => ({ items: desk.list(request.locale) }));

  server.get("/api/v1/desk/events", async (request, reply) => {
    const releaseStream = dependencies.activity?.retainStream();
    try {
      await streamDesk(request, reply, dependencies);
    } finally {
      releaseStream?.();
    }
  });

  // 看过：只记看板会话自己；打开子会话不算看过上级（R2）。
  server.post<{ Params: { sessionId: string } }>("/api/v1/sessions/:sessionId/seen", async (request, reply) => {
    const sessionId = parseSessionId(request.params.sessionId);
    const root = reads.deskRootOf(sessionId);
    if (root === sessionId) {
      reads.markSeen(sessionId);
      hub.publish({ type: "changed", sessionId });
    }
    return reply.code(204).send();
  });

  server.put<{ Params: { sessionId: string } }>("/api/v1/sessions/:sessionId/unread", async (request, reply) => {
    const sessionId = parseSessionId(request.params.sessionId);
    const body = request.body;
    const unread =
      body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>)["unread"] : undefined;
    if (typeof unread !== "boolean") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.desk.unreadMustBeBoolean);
    }
    const root = reads.deskRootOf(sessionId);
    reads.setUnread(root, unread);
    hub.publish({ type: "changed", sessionId: root });
    return reply.code(204).send();
  });

  server.post("/api/v1/desk/seen-all", async () => {
    const sessionIds = reads.markAllSeen();
    for (const sessionId of sessionIds) hub.publish({ type: "changed", sessionId });
    return { sessionIds };
  });

  // 批量改卡片状态（M2 / M3）：逐个写，不做全成全败（ADR-0004）；active/parked/done 同时记看过，unread 清标记并标未读。
  server.post("/api/v1/desk/state", async (request): Promise<BatchSetDeskStateResponse> => {
    const { sessionIds, state } = parseBatchStateBody(request.body);
    const updated: string[] = [];
    const seen = new Set<string>();
    for (const rawId of sessionIds) {
      const root = reads.deskRootOf(rawId);
      if (seen.has(root)) continue;
      seen.add(root);
      try {
        if (state === "unread") {
          const current = desk.item(root, request.locale);
          if (current !== null && (current.state === "needs_me" || current.state === "running")) {
            continue;
          }
          marks.clearSessionMark(root);
          reads.setUnread(root, true);
        } else {
          marks.setSessionMark(root, state);
          reads.markSeen(root);
        }
        hub.publish({ type: "changed", sessionId: root });
        updated.push(root);
      } catch {
        // 逐个写，不做全成全败：单项失败跳过，继续处理其余。
      }
    }
    return { sessionIds: updated };
  });
}

function parseBatchStateBody(body: unknown): BatchSetDeskStateRequest {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.bodyMustBeObject);
  }
  const fields = body as Record<string, unknown>;
  const rawState = fields["state"];
  const state = DESK_MANUAL_STATES.find((entry): entry is DeskManualState => entry === rawState);
  if (state === undefined) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.desk.stateInvalid);
  }
  const rawIds = fields["sessionIds"];
  if (!Array.isArray(rawIds) || !rawIds.every((id): id is string => typeof id === "string" && id.trim() !== "")) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.desk.sessionIdsInvalid);
  }
  return { sessionIds: rawIds, state };
}

function parseSessionId(value: string): string {
  if (value.trim() === "") {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.desk.sessionIdRequired);
  }
  return value;
}

/**
 * 连上先发快照；之后每个会话的变化合并 coalesceMs 再按这条连接的界面语言现取、推最新一项；
 * 提醒立刻推（先把待推的单项推完，前端收到提醒时数据已是新的）。
 */
async function streamDesk(request: FastifyRequest, reply: FastifyReply, dependencies: DeskRouteDependencies): Promise<void> {
  const locale: Locale = request.locale;
  reply.hijack();
  reply.raw.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  reply.raw.write("retry: 3000\n\n");

  const abort = new AbortController();
  request.raw.once("close", () => abort.abort());
  reply.raw.once("close", () => abort.abort());
  const heartbeat = setInterval(() => {
    if (!reply.raw.destroyed) reply.raw.write(": ping " + String(Date.now()) + "\n\n");
  }, dependencies.sseHeartbeatMs ?? 15_000);
  heartbeat.unref();

  const queue = new FrameQueue(abort.signal);
  const changed = new Set<string>();
  let attentionChanged = false;
  let timer: NodeJS.Timeout | null = null;
  const flush = () => {
    timer = null;
    for (const sessionId of changed) {
      const item = dependencies.desk.item(sessionId, locale);
      queue.push(item === null ? { type: "desk.removed", sessionId } : { type: "desk.item", item });
    }
    changed.clear();
    if (attentionChanged) {
      attentionChanged = false;
      queue.push({ type: "attention.changed" });
    }
  };
  const schedule = () => {
    if (timer === null) {
      timer = setTimeout(flush, dependencies.coalesceMs ?? 300);
      timer.unref();
    }
  };
  const unsubscribe = dependencies.hub.subscribe((signal: DeskSignal) => {
    if (signal.type === "changed") {
      changed.add(signal.sessionId);
      schedule();
    } else if (signal.type === "attention") {
      attentionChanged = true;
      schedule();
    } else {
      if (timer !== null) {
        clearTimeout(timer);
        flush();
      }
      queue.push({ type: "desk.alert", sessionId: signal.sessionId, sourceSessionId: signal.sourceSessionId, kind: signal.kind, key: signal.key, at: signal.at });
    }
  });
  try {
    await writeWithTimeout(reply.raw, formatFrame({ type: "desk.snapshot", items: dependencies.desk.list(locale) }));
    while (!abort.signal.aborted) {
      const frame = await queue.shift();
      if (frame === null) return;
      await writeWithTimeout(reply.raw, formatFrame(frame));
    }
  } finally {
    unsubscribe();
    if (timer !== null) clearTimeout(timer);
    queue.close();
    clearInterval(heartbeat);
    abort.abort();
    if (!reply.raw.destroyed) reply.raw.end();
  }
}

export function formatFrame(frame: DeskStreamEvent): string {
  return "event: " + frame.type + "\ndata: " + JSON.stringify(frame) + "\n\n";
}

class FrameQueue {
  private readonly values: DeskStreamEvent[] = [];
  private readonly waiters: Array<(value: DeskStreamEvent | null) => void> = [];
  private closed = false;

  constructor(signal: AbortSignal) {
    signal.addEventListener("abort", () => this.close(), { once: true });
  }

  push(frame: DeskStreamEvent): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter(frame);
    else this.values.push(frame);
  }

  shift(): Promise<DeskStreamEvent | null> {
    const frame = this.values.shift();
    if (frame !== undefined) return Promise.resolve(frame);
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter(null);
  }
}

async function writeWithTimeout(response: ServerResponse, chunk: string): Promise<void> {
  if (response.write(chunk)) return;
  await Promise.race([
    once(response, "drain"),
    new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("SSE client blocked for 30 seconds")), 30_000);
      timer.unref();
    }),
  ]);
}
