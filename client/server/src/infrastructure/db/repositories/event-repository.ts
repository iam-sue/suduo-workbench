import { randomUUID } from "node:crypto";
import {
  BACKFILL_LATEST_ONLY_EVENT_TYPES,
  BACKFILL_OMITTED_EVENT_TYPES,
  HISTORY_STICKY_EVENT_TYPES,
  type EventEnvelope,
  type JsonValue,
  type SessionContextUsageDto,
  type ThreadRef,
  type TurnRef,
} from "@suduo/client-contracts";
import type { SessionRunStatusEvent } from "../../../application/session-run-status-reducer.js";
import type { DatabasePort } from "../database-port.js";
import { parseJson, serializeJson } from "./repository-json.js";

export interface EventRecord
  extends EventEnvelope<string, JsonValue> {
  sessionThreadId: string | null;
  dedupeKey: string | null;
  createdAt: number;
}

export interface AppendEventInput {
  eventId?: string;
  sessionId: string;
  sessionThreadId?: string | null;
  source: string;
  type: string;
  payload: JsonValue;
  threadRef: ThreadRef | null;
  turnRef: TurnRef | null;
  ts: number;
  dedupeKey?: string;
  createdAt?: number;
}

export interface AppendEventResult {
  event: EventRecord;
  inserted: boolean;
}

/** `listHistoryPage` 的结果，对应契约 `SessionEventsHistoryPage`。 */
export interface EventHistoryPage {
  events: EventRecord[];
  through: number;
  more: boolean;
  sticky?: EventRecord[];
}

interface EventRow {
  seq: number;
  event_id: string;
  session_id: string;
  session_thread_id: string | null;
  source: string;
  type: string;
  payload_json: string;
  thread_ref_json: string | null;
  turn_ref: string | null;
  ts: number;
  dedupe_key: string | null;
  created_at: number;
}

/**
 * 「某些会话里的少数几类事件」这种查询都点名用这个索引（会话, 类型, 序号）。
 *
 * 不点名时，只要语句里带着按序号排序，SQLite 会改走（会话, 序号）索引：把这些会话的全部事件逐条读出来再按类型筛。
 * 没有会话条件的更直接整表扫。账本到两百万条时一次要几百毫秒到一秒多（冷的时候要把整个库读一遍），
 * 而本机数据库是同步读的，这段时间整个服务不响应——看板、会话列表、打开会话都在排队。
 * 所以点名索引；语句里的排序照旧（取回的只有这几类事件，多一步临时排序很便宜）。要看所有会话时用 SESSIONS_WITH_EVENTS 逐个会话找。
 */
const SESSION_TYPE_INDEX = "idx_events_session_type_after";

/** 所有会话：事件的 session_id 有外键、事件从不删除，所以「属于某个会话的事件」就是全部事件。 */
const SESSIONS_WITH_EVENTS = "session_id IN (SELECT id FROM sessions)";

export class EventRepository {
  constructor(private readonly database: DatabasePort) {}

  append(input: AppendEventInput): AppendEventResult {
    const eventId = input.eventId ?? randomUUID();
    const createdAt = input.createdAt ?? Date.now();

    try {
      const result = this.database
        .prepare(
          [
            "INSERT INTO events",
            "(event_id, session_id, session_thread_id, source, type, payload_json, thread_ref_json, turn_ref, ts, dedupe_key, created_at)",
            "VALUES (@eventId, @sessionId, @sessionThreadId, @source, @type, @payloadJson, @threadRefJson, @turnRef, @ts, @dedupeKey, @createdAt)",
          ].join(" "),
        )
        .run({
          eventId,
          sessionId: input.sessionId,
          sessionThreadId: input.sessionThreadId ?? null,
          source: input.source,
          type: input.type,
          payloadJson: serializeJson(input.payload),
          threadRefJson:
            input.threadRef === null
              ? null
              : serializeJson(input.threadRef as unknown as JsonValue),
          turnRef: input.turnRef?.turnId ?? null,
          ts: input.ts,
          dedupeKey: input.dedupeKey ?? null,
          createdAt,
        });
      const event = this.getBySeq(Number(result.lastInsertRowid));
      return {
        event: requireEvent(event, Number(result.lastInsertRowid)),
        inserted: true,
      };
    } catch (error) {
      if (input.dedupeKey) {
        const existing = this.getByDedupeKey(input.source, input.dedupeKey);
        if (existing) {
          return { event: existing, inserted: false };
        }
      }
      throw error;
    }
  }

  getBySeq(seq: number): EventRecord | null {
    const row = this.database
      .prepare("SELECT * FROM events WHERE seq = @seq")
      .get<EventRow>({ seq });
    return row ? mapEvent(row) : null;
  }

  getByDedupeKey(source: string, dedupeKey: string): EventRecord | null {
    const row = this.database
      .prepare(
        "SELECT * FROM events WHERE source = @source AND dedupe_key = @dedupeKey",
      )
      .get<EventRow>({ source, dedupeKey });
    return row ? mapEvent(row) : null;
  }

  listAfter(sessionId: string, afterSeq = 0, limit = 500): EventRecord[] {
    return this.database
      .prepare(
        [
          "SELECT * FROM events",
          "WHERE session_id = @sessionId AND seq > @afterSeq",
          "ORDER BY seq ASC LIMIT @limit",
        ].join(" "),
      )
      .all<EventRow>({ sessionId, afterSeq, limit })
      .map(mapEvent);
  }

  listRange(
    sessionId: string,
    afterSeq: number,
    throughSeq: number,
    limit = 500,
  ): EventRecord[] {
    return this.database
      .prepare(
        [
          "SELECT * FROM events",
          "WHERE session_id = @sessionId AND seq > @afterSeq AND seq <= @throughSeq",
          "ORDER BY seq ASC LIMIT @limit",
        ].join(" "),
      )
      .all<EventRow>({ sessionId, afterSeq, throughSeq, limit })
      .map(mapEvent);
  }

  /**
   * 从旧到新的紧凑事件页（会话读取器整段读历史用；界面取历史走 listHistoryPage）。
   * 流式增量由 item.completed 中的完整内容
   * 替代，故在 SQL 层过滤，避免先 LIMIT 再过滤导致页面有效事件不足。
   * 快照类（usage.updated）只保留区间内最后一条：分页推进时区间上界不变，
   * 该条恰好出现在覆盖它的那一页，历史回放仍能得到最终值。
   */
  listBackfill(
    sessionId: string,
    afterSeq: number,
    throughSeq: number,
    limit = 500,
  ): EventRecord[] {
    return this.database
      .prepare(
        [
          "SELECT * FROM events",
          "WHERE session_id = @sessionId AND seq > @afterSeq AND seq <= @throughSeq",
          `AND type NOT IN (${sqlStringList(BACKFILL_OMITTED_EVENT_TYPES)})`,
          `AND (type NOT IN (${sqlStringList(BACKFILL_LATEST_ONLY_EVENT_TYPES)}) OR seq = (`,
          "SELECT MAX(latest.seq) FROM events latest",
          "WHERE latest.session_id = @sessionId AND latest.type = events.type",
          "AND latest.seq > @afterSeq AND latest.seq <= @throughSeq))",
          "ORDER BY seq ASC LIMIT @limit",
        ].join(" "),
      )
      .all<EventRow>({ sessionId, afterSeq, throughSeq, limit })
      .map(mapEvent);
  }

  /**
   * 历史的一页：区间（afterSeq，beforeSeq）里**最新**的 `limit` 条紧凑事件，按序号升序。
   * beforeSeq 为 null = 取到账本当前最后一条。
   *
   * - 紧凑：流式增量由 item.completed 里的完整内容替代，在 SQL 层过滤（先过滤再 LIMIT，页不会被增量占满）；
   *   快照类（usage.updated 等）只留区间内最后一条。
   * - 页头对齐：区间里这一页之前还有事件时，页头挪到页内第一条 message.submitted / turn.started，
   *   窗口不从一轮的中间开始；页内没有边界（单轮超过一页）就不挪。
   * - 没写完的条目：页的序号范围里，所属条目还没有 item.completed 的增量照常带上，不占 limit——
   *   那时它们是内容的唯一来源。按条目判定，不看回合。
   * - sticky：beforeSeq 为 null 时，只看最后一条的状态事件若比这一页更早，另行带上；
   *   还在运行的回合若开始于这一页之前，它的 turn.started 也带上（没有它界面不知道有回合在跑）。
   *
   * better-sqlite3 是同步的：这里的几条查询之间不会插进写入，through 与 events 是同一时刻的账本。
   */
  listHistoryPage(
    sessionId: string,
    afterSeq: number,
    beforeSeq: number | null,
    limit: number,
  ): EventHistoryPage {
    const through = this.maxSeq(sessionId);
    const upperSeq = beforeSeq ?? through + 1;
    const rows = this.database
      .prepare(
        [
          "SELECT * FROM events",
          "WHERE session_id = @sessionId AND seq > @afterSeq AND seq < @upperSeq",
          `AND type NOT IN (${sqlStringList(BACKFILL_OMITTED_EVENT_TYPES)})`,
          `AND (type NOT IN (${sqlStringList(BACKFILL_LATEST_ONLY_EVENT_TYPES)}) OR seq = (`,
          "SELECT MAX(latest.seq) FROM events latest",
          "WHERE latest.session_id = @sessionId AND latest.type = events.type",
          "AND latest.seq > @afterSeq AND latest.seq < @upperSeq))",
          "ORDER BY seq DESC LIMIT @limit",
        ].join(" "),
      )
      // 多取一条只为知道这一页之前还有没有。
      .all<EventRow>({ sessionId, afterSeq, upperSeq, limit: limit + 1 });
    const more = rows.length > limit;
    let page = (more ? rows.slice(0, limit) : rows).reverse();
    if (more && !isHistoryBoundary(page[0])) {
      const boundary = page.findIndex(isHistoryBoundary);
      if (boundary > 0) {
        page = page.slice(boundary);
      }
    }
    const pageStartSeq = page[0]?.seq ?? upperSeq;
    // 这一页已经取到区间下界时，增量也从下界取起：追平时常见「上次之后只有逐字增量、没有新的紧凑事件」，
    // 只按页头取会把它们漏掉。页被截断时，页头之前的增量由更早的页带。
    const unfinished = this.listUnfinishedItemDeltas(sessionId, more ? pageStartSeq : afterSeq + 1, upperSeq);
    const events = (
      unfinished.length === 0
        ? page
        : [...page, ...unfinished].sort((left, right) => left.seq - right.seq)
    ).map(mapEvent);
    if (beforeSeq !== null) {
      return { events, through, more };
    }
    const sticky: EventRecord[] = [];
    for (const type of HISTORY_STICKY_EVENT_TYPES) {
      const row = this.database
        .prepare(
          "SELECT * FROM events WHERE session_id = @sessionId AND type = @type AND seq < @pageStartSeq ORDER BY seq DESC LIMIT 1",
        )
        .get<EventRow>({ sessionId, type, pageStartSeq });
      // 页里已经有更新的同类事件时不用带更早的。
      if (row && !page.some((event) => event.type === type)) {
        sticky.push(mapEvent(row));
      }
    }
    // 单轮超过一页时页头落在这一轮中间。还在跑的回合没有 turn.started，界面会当成没有回合在运行：
    // 状态不对、没有停止入口、这时发的消息不排队。
    for (const row of this.listRunningTurnStarts(sessionId, pageStartSeq)) {
      sticky.push(mapEvent(row));
    }
    sticky.sort((left, right) => left.seq - right.seq);
    return { events, through, more, sticky };
  }

  /** 还没有终态的回合里，开始于 beforeSeq 之前的那些的 turn.started。 */
  private listRunningTurnStarts(sessionId: string, beforeSeq: number): EventRow[] {
    return this.database
      .prepare(
        [
          "SELECT * FROM events started",
          "WHERE started.session_id = @sessionId AND started.type = 'turn.started'",
          "AND started.turn_ref IS NOT NULL AND started.seq < @beforeSeq",
          "AND NOT EXISTS (",
          "SELECT 1 FROM events ended",
          "WHERE ended.session_id = @sessionId AND ended.turn_ref = started.turn_ref AND ended.seq > started.seq",
          "AND ended.type IN ('turn.started', 'turn.completed', 'turn.interrupted', 'turn.start-failed'))",
          "ORDER BY started.seq ASC",
        ].join(" "),
      )
      .all<EventRow>({ sessionId, beforeSeq });
  }

  /**
   * 序号在 [fromSeq, upperSeq) 里、所属条目还没有 item.completed 的增量事件。
   *
   * 按条目判定，不看它所在的回合有没有正常结束：后台工具的进度在发起它的回合正常结束之后才来；
   * 回合失败、被中断、或账本里没有它的生命周期事件时，没写完的条目也只有增量这一份内容。
   * 正在跑的命令输出多时这里会很大（没有上限）：这些增量是内容的唯一来源，截掉就是丢内容。
   *
   * 分三步，绝大多数页只走第一步——只读这一段自己的行（取这一页时本来就要读），不去翻这一段之后的账本：
   * 1. 这一段里有增量、但这一段里没有完成事件的条目；
   * 2. 有的话，往后找它们的完成事件（条目被页的边界切开时就在紧后面），找齐就停；
   * 3. 剩下的才是没写完的，取它们在这一段里的增量。
   */
  private listUnfinishedItemDeltas(
    sessionId: string,
    fromSeq: number,
    upperSeq: number,
  ): EventRow[] {
    if (fromSeq >= upperSeq) {
      return [];
    }
    const deltaItemId = "COALESCE(json_extract(payload_json, '$.itemId'), '')";
    const doneItemId = "COALESCE(json_extract(payload_json, '$.item.id'), json_extract(payload_json, '$.itemId'), '')";
    const range = { sessionId, fromSeq, upperSeq };
    const pending = new Set(
      this.database
        .prepare(
          [
            `SELECT DISTINCT ${deltaItemId} AS item_id FROM events`,
            "WHERE session_id = @sessionId AND seq >= @fromSeq AND seq < @upperSeq",
            `AND type IN (${sqlStringList(BACKFILL_OMITTED_EVENT_TYPES)})`,
            `AND ${deltaItemId} NOT IN (`,
            `SELECT ${doneItemId} FROM events`,
            "WHERE session_id = @sessionId AND type = 'item.completed' AND seq >= @fromSeq AND seq < @upperSeq)",
          ].join(" "),
        )
        .all<{ item_id: string }>(range)
        .map((row) => row.item_id),
    );
    if (pending.size === 0) {
      return [];
    }
    // 一批一批往后看，找齐就停：被页的边界切开的条目，完成事件就在紧后面，不用把之后的账本都翻一遍。
    const later = this.database.prepare(
      [
        `SELECT seq, ${doneItemId} AS item_id FROM events`,
        "WHERE session_id = @sessionId AND type = 'item.completed' AND seq >= @cursor",
        "ORDER BY seq ASC LIMIT @batch",
      ].join(" "),
    );
    const batch = 200;
    for (let cursor = upperSeq; ; ) {
      const rows = later.all<{ seq: number; item_id: string }>({ sessionId, cursor, batch });
      for (const row of rows) {
        pending.delete(row.item_id);
      }
      if (pending.size === 0) {
        return [];
      }
      const last = rows.at(-1);
      if (rows.length < batch || last === undefined) {
        break;
      }
      cursor = last.seq + 1;
    }
    return this.database
      .prepare(
        [
          "SELECT * FROM events",
          "WHERE session_id = @sessionId AND seq >= @fromSeq AND seq < @upperSeq",
          `AND type IN (${sqlStringList(BACKFILL_OMITTED_EVENT_TYPES)})`,
          `AND ${deltaItemId} IN (SELECT value FROM json_each(@itemIds))`,
          "ORDER BY seq ASC",
        ].join(" "),
      )
      .all<EventRow>({ ...range, itemIds: JSON.stringify([...pending]) });
  }

  listRunningTurnRefs(sessionId: string): TurnRef[] {
    const rows = this.database
      .prepare(
        [
          `SELECT turn_ref, thread_ref_json, type, seq FROM events INDEXED BY ${SESSION_TYPE_INDEX}`,
          "WHERE session_id = @sessionId AND turn_ref IS NOT NULL",
          "AND type IN ('turn.started', 'turn.completed', 'turn.interrupted', 'turn.start-failed')",
          "ORDER BY seq ASC",
        ].join(" "),
      )
      .all<Pick<EventRow, "turn_ref" | "thread_ref_json" | "type" | "seq">>({
        sessionId,
      });
    const turns = new Map<string, { ref: TurnRef; running: boolean }>();
    for (const row of rows) {
      if (!row.turn_ref || !row.thread_ref_json) {
        continue;
      }
      const threadRef = parseJson(row.thread_ref_json) as unknown as ThreadRef;
      turns.set(threadRef.threadId + "\0" + row.turn_ref, {
        ref: { threadId: threadRef.threadId, turnId: row.turn_ref },
        running: row.type === "turn.started",
      });
    }
    return [...turns.values()]
      .filter((turn) => turn.running)
      .map((turn) => turn.ref);
  }

  /**
   * 本机队列相关事件（多 Agent 协作 S8）：排队、出队与开不起来，按先后。本机服务启动时据此给重启前还在排队的消息收尾。
   */
  listQueueEvents(): EventRecord[] {
    return this.database
      .prepare(
        [
          `SELECT * FROM events INDEXED BY ${SESSION_TYPE_INDEX}`,
          `WHERE ${SESSIONS_WITH_EVENTS}`,
          "AND type IN ('turn.queued', 'turn.dequeued', 'turn.start-failed')",
          "ORDER BY seq ASC",
        ].join(" "),
      )
      .all<EventRow>({})
      .map(mapEvent);
  }

  /** 会话第一个回合开始到最后一个回合结束（并行试做的耗时）；还没有回合为 null。 */
  turnSpan(sessionId: string): { startedAt: number; endedAt: number | null } | null {
    const row = this.database
      .prepare(
        [
          "SELECT MIN(CASE WHEN type = 'turn.started' THEN ts END) AS started,",
          "MAX(CASE WHEN type IN ('turn.completed', 'turn.interrupted') THEN ts END) AS ended",
          "FROM events WHERE session_id = @sessionId AND type IN ('turn.started', 'turn.completed', 'turn.interrupted')",
        ].join(" "),
      )
      .get<{ started: number | null; ended: number | null }>({ sessionId });
    if (!row || row.started === null) return null;
    return { startedAt: row.started, endedAt: row.ended !== null && row.ended >= row.started ? row.ended : null };
  }

  /** 会话里某条已提交消息（按 clientTurnId）的内容；没有为 null（重启后委派重新排队时取回）。 */
  submittedContent(sessionId: string, clientTurnId: string): JsonValue | null {
    const row = this.database
      .prepare(
        [
          "SELECT payload_json FROM events WHERE session_id = @sessionId AND type = 'message.submitted'",
          "AND json_extract(payload_json, '$.clientTurnId') = @clientTurnId ORDER BY seq DESC LIMIT 1",
        ].join(" "),
      )
      .get<{ payload_json: string }>({ sessionId, clientTurnId });
    if (!row) return null;
    const payload = parseJson(row.payload_json);
    return payload !== null && typeof payload === "object" && !Array.isArray(payload) ? (payload["content"] ?? null) : null;
  }

  /**
   * 人自己发的消息条数：SuDuo 代发的消息在 payload.notice 上记了种类（代发消息的展示 R1），人发的没有。
   * 讨论里 @ 共享会话转进来的请求也不带 notice，算人（队友）发的。
   */
  countHumanMessages(sessionId: string): number {
    const row = this.database
      .prepare("SELECT COUNT(*) AS n FROM events WHERE session_id = @sessionId AND type = 'message.submitted' AND json_extract(payload_json, '$.notice') IS NULL")
      .get<{ n: number }>({ sessionId });
    return row?.n ?? 0;
  }

  /**
   * 会话里最早几条用户消息的内容（message.submitted 的 content），按先后；会话自动命名取第一条带文字的用。
   * 只看前几条：第一条可能只有图片。
   */
  firstSubmittedContents(sessionId: string, limit = 3): JsonValue[] {
    return this.database
      .prepare("SELECT payload_json FROM events WHERE session_id = @sessionId AND type = 'message.submitted' ORDER BY seq ASC LIMIT @limit")
      .all<{ payload_json: string }>({ sessionId, limit })
      .map((row) => {
        const payload = parseJson(row.payload_json);
        return payload !== null && typeof payload === "object" && !Array.isArray(payload) ? (payload["content"] ?? null) : null;
      });
  }

  /**
   * 序号不大于 throughSeq 的事件里，开始了、还没有终态的回合（所有会话，按开始先后）。本机服务启动时据此给重启前没收尾的回合补终态：
   * 各家 Agent 都是本机服务的子进程，重启后这些回合不可能还在跑。
   */
  listRunningTurnsThrough(
    throughSeq: number,
  ): Array<{ sessionId: string; sessionThreadId: string | null; threadRef: ThreadRef; turnId: string; lastTs: number; laterTurn: boolean }> {
    return this.database
      .prepare(
        [
      "SELECT r.session_id, r.session_thread_id, r.thread_ref_json, r.turn_ref, r.ts,",
      // 这个回合最后一条事件的时间（补的终态记在这时，不记成今天）；之后同一会话有没有开过别的回合（有就不另发提示）。
      "(SELECT MAX(e.ts) FROM events e WHERE e.session_id = r.session_id AND e.turn_ref = r.turn_ref AND e.seq <= @throughSeq) AS last_ts,",
      "EXISTS (SELECT 1 FROM events l WHERE l.session_id = r.session_id AND l.type = 'turn.started' AND l.seq > r.seq AND l.seq <= @throughSeq) AS later_turn",
      "FROM (",
      "SELECT session_id, session_thread_id, thread_ref_json, turn_ref, type, seq, ts, ROW_NUMBER() OVER (",
      "PARTITION BY session_id, json_extract(thread_ref_json, '$.threadId'), turn_ref ORDER BY seq DESC",
      `) AS rn FROM events INDEXED BY ${SESSION_TYPE_INDEX}`,
      `WHERE ${SESSIONS_WITH_EVENTS}`,
      "AND type IN ('turn.started', 'turn.completed', 'turn.interrupted', 'turn.start-failed')",
      "AND seq <= @throughSeq AND turn_ref IS NOT NULL AND thread_ref_json IS NOT NULL",
      ") r WHERE r.rn = 1 AND r.type = 'turn.started' ORDER BY r.seq ASC",
    ].join(" "),
  )
  .all<Pick<EventRow, "session_id" | "session_thread_id" | "thread_ref_json" | "turn_ref" | "ts"> & { last_ts: number | null; later_turn: number }>({ throughSeq })
  .map((row) => ({
    sessionId: row.session_id,
    sessionThreadId: row.session_thread_id,
    threadRef: parseJson(row.thread_ref_json!) as unknown as ThreadRef,
    turnId: row.turn_ref!,
    lastTs: row.last_ts ?? row.ts,
    laterTurn: row.later_turn === 1,
  }));
  }

  /**
   * 序号不大于 throughSeq 的事件里，最后一条 `background.tasks-updated` 仍非空的会话。
   * 服务重启后子进程已退出，据此补写一条空快照收尾，避免永久显示「后台运行中」。
   */
  listOpenBackgroundTasksThrough(
    throughSeq: number,
  ): Array<{ sessionId: string; sessionThreadId: string | null; threadRef: ThreadRef | null; lastTs: number; laterTurn: boolean }> {
    const rows = this.database
      .prepare(
        [
          "SELECT b.session_id, b.session_thread_id, b.thread_ref_json, b.payload_json, b.ts,",
          "EXISTS (SELECT 1 FROM events l WHERE l.session_id = b.session_id AND l.type = 'turn.started' AND l.seq > b.seq AND l.seq <= @throughSeq) AS later_turn",
          "FROM events b WHERE b.seq IN (",
          // 每个会话最后一条：只在索引里找，不把历史上每一条后台任务快照都读出来。
          `SELECT MAX(seq) FROM events INDEXED BY ${SESSION_TYPE_INDEX}`,
          `WHERE ${SESSIONS_WITH_EVENTS} AND type = 'background.tasks-updated' AND seq <= @throughSeq`,
          "GROUP BY session_id",
          ") ORDER BY b.seq ASC",
        ].join(" "),
      )
      .all<Pick<EventRow, "session_id" | "session_thread_id" | "thread_ref_json" | "payload_json" | "ts"> & { later_turn: number }>({ throughSeq });
    const result: Array<{ sessionId: string; sessionThreadId: string | null; threadRef: ThreadRef | null; lastTs: number; laterTurn: boolean }> = [];
    for (const row of rows) {
      const parsed = parseBackgroundSummary(row.payload_json);
      if (parsed.count === 0 && (!parsed.awaitingFollowup || row.later_turn === 1)) continue;
      result.push({
        sessionId: row.session_id,
        sessionThreadId: row.session_thread_id,
        threadRef: row.thread_ref_json ? (parseJson(row.thread_ref_json) as unknown as ThreadRef) : null,
        lastTs: row.ts,
        laterTurn: row.later_turn === 1,
      });
    }
    return result;
  }

  /** 当前会话最新一条 `background.tasks-updated` 是否仍有未结束任务。 */
  activeBackgroundTaskCount(sessionId: string): number {
    const row = this.database
      .prepare(
        "SELECT seq, payload_json FROM events WHERE session_id = @sessionId AND type = 'background.tasks-updated' ORDER BY seq DESC LIMIT 1",
      )
      .get<{ seq: number; payload_json: string }>({ sessionId });
    if (!row) return 0;
    const parsed = parseBackgroundSummary(row.payload_json);
    if (parsed.count > 0) return parsed.count;
    if (!parsed.awaitingFollowup) return 0;
    const startedAfter = this.database
      .prepare("SELECT 1 AS found FROM events WHERE session_id = @sessionId AND type = 'turn.started' AND seq > @seq LIMIT 1")
      .get<{ found: number }>({ sessionId, seq: row.seq });
    return startedAfter ? 0 : 1;
  }

  /** 当前最大的事件序号（没有事件时为 0）。本机服务启动时记下，之后据此只看本次启动以来的事件。 */
  lastSeq(): number {
    const row = this.database.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM events").get<{ seq: number }>();
    return row?.seq ?? 0;
  }

  /**
   * 序号大于 afterSeq（本次启动以来）的事件里，开始了、至今还没结束的回合分布在几个会话里（含房间任务会话）。
   * 上次异常退出时没写完的回合会一直停在 turn.started，不能算成「正在进行」。按序号而不是时间：不受系统时间回拨影响。
   * 逐个会话在索引里找这几类事件，不扫启动以来的全部事件（服务开得久了那一段会很长）。
   */
  countRunningSessionsAfter(afterSeq: number): number {
    const row = this.database
      .prepare(
        [
          "SELECT COUNT(DISTINCT session_id) AS count FROM (",
          "SELECT session_id, type, ROW_NUMBER() OVER (",
          "PARTITION BY session_id, json_extract(thread_ref_json, '$.threadId'), turn_ref ORDER BY seq DESC",
          `) AS rn FROM events INDEXED BY ${SESSION_TYPE_INDEX}`,
          `WHERE ${SESSIONS_WITH_EVENTS}`,
          "AND type IN ('turn.started', 'turn.completed', 'turn.interrupted', 'turn.start-failed')",
          "AND seq > @afterSeq AND turn_ref IS NOT NULL AND thread_ref_json IS NOT NULL",
          ") WHERE rn = 1 AND type = 'turn.started'",
        ].join(" "),
      )
      .get<{ count: number }>({ afterSeq });
    return row?.count ?? 0;
  }

  listRunStatusEventsForSessions(
    sessionIds: readonly string[],
  ): SessionRunStatusEvent[] {
    if (sessionIds.length === 0) return [];
    const parameters: Record<string, string> = {};
    const placeholders = sessionIds.map((sessionId, index) => {
      const name = `sessionId${String(index)}`;
      parameters[name] = sessionId;
      return `@${name}`;
    });
    const rows = this.database
      .prepare(
        [
          "SELECT session_id, seq, type, turn_ref, thread_ref_json, payload_json, ts,",
          "json_extract(payload_json, '$.turn.status') AS turn_status",
          `FROM events INDEXED BY ${SESSION_TYPE_INDEX}`,
          `WHERE session_id IN (${placeholders.join(", ")})`,
          "AND type IN ('turn.started', 'turn.completed', 'turn.interrupted', 'turn.start-failed', 'background.tasks-updated')",
          "ORDER BY session_id ASC, seq ASC",
        ].join(" "),
      )
      .all<{
        session_id: string;
        seq: number;
        type: SessionRunStatusEvent["type"];
        turn_ref: string | null;
        thread_ref_json: string | null;
        payload_json: string;
        turn_status: string | null;
        ts: number;
      }>(parameters);
    return rows.map((row) => {
      const threadRef = row.thread_ref_json
        ? (parseJson(row.thread_ref_json) as unknown as ThreadRef)
        : null;
      const bg = row.type === "background.tasks-updated" ? parseBackgroundSummary(row.payload_json) : null;
      return {
        sessionId: row.session_id,
        seq: row.seq,
        type: row.type,
        turnRef:
          row.turn_ref && threadRef
            ? { threadId: threadRef.threadId, turnId: row.turn_ref }
            : null,
        turnStatus: row.turn_status,
        ts: row.ts,
        ...(bg === null
          ? {}
          : {
              backgroundTaskCount: bg.count,
              backgroundTitle: bg.firstTitle,
              awaitingFollowup: bg.awaitingFollowup,
            }),
      };
    });
  }

  /**
   * 某会话在某序号之后最近开始的一个步骤（item.started 的 item），以及它之后是否已经完成（有同 id 的 item.completed）。
   * 没有为 null。只读。
   */
  latestStep(sessionId: string, afterSeq: number): { item: JsonValue; completed: boolean } | null {
    const row = this.database
      .prepare(
        "SELECT seq, payload_json FROM events WHERE session_id = @sessionId AND type = 'item.started' AND seq > @afterSeq ORDER BY seq DESC LIMIT 1",
      )
      .get<{ seq: number; payload_json: string }>({ sessionId, afterSeq });
    if (row === undefined) return null;
    const payload = parseJson(row.payload_json) as unknown;
    const item = payload !== null && typeof payload === "object" && "item" in payload ? ((payload as { item: JsonValue }).item ?? null) : null;
    if (item === null) return null;
    const itemId = typeof item === "object" && !Array.isArray(item) && typeof item["id"] === "string" ? item["id"] : null;
    const completed =
      itemId !== null &&
      this.database
        .prepare(
          "SELECT 1 AS found FROM events WHERE session_id = @sessionId AND type = 'item.completed' AND seq > @seq AND json_extract(payload_json, '$.item.id') = @itemId LIMIT 1",
        )
        .get<{ found: number }>({ sessionId, seq: row.seq, itemId }) !== undefined;
    return { item, completed };
  }

  /** 每个会话最后一条 `usage.updated` 的上下文用量（主理会话成员栏 R4）；没有上报过用量的会话不出现在结果里。 */
  latestUsage(sessionIds: readonly string[]): Map<string, SessionContextUsageDto> {
    const unique = [...new Set(sessionIds)];
    if (unique.length === 0) return new Map();
    const parameters: Record<string, string> = {};
    const placeholders = unique.map((sessionId, index) => {
      const name = `sessionId${String(index)}`;
      parameters[name] = sessionId;
      return `@${name}`;
    });
    const rows = this.database
      .prepare(
        [
          "SELECT e.session_id, e.payload_json FROM events e",
          "JOIN (",
          "  SELECT session_id, MAX(seq) AS max_seq FROM events",
          `  WHERE session_id IN (${placeholders.join(", ")}) AND type = 'usage.updated'`,
          "  GROUP BY session_id",
          ") latest ON latest.session_id = e.session_id AND latest.max_seq = e.seq",
        ].join(" "),
      )
      .all<{ session_id: string; payload_json: string }>(parameters);
    return new Map(rows.map((row) => [row.session_id, parseContextUsage(row.payload_json)]));
  }

  /**
   * 某回合在账本里是否已有终态事件（PR3 中断守卫）：已自然完成的回合不能再被
   * 一次迟到的中断补写成 interrupted。只读查询，不加锁——查询与追加之间的竞态不在这里处理。
   */
  hasTurnTerminal(sessionId: string, turnId: string): boolean {
    const row = this.database
      .prepare(
        [
          "SELECT 1 AS found FROM events",
          "WHERE session_id = @sessionId AND turn_ref = @turnId",
          "AND type IN ('turn.completed', 'turn.interrupted', 'turn.start-failed')",
          "LIMIT 1",
        ].join(" "),
      )
      .get<{ found: number }>({ sessionId, turnId });
    return row !== undefined && row !== null;
  }

  /** 最近一个回合的终态；会话从未有终态事件时为 null。 */
  lastTurnOutcome(
    sessionId: string,
  ): "completed" | "failed" | "interrupted" | null {
    // Codex 的失败回合也走 turn/completed 通知（payload.turn.status = "failed"），
    // 只看事件类型会把失败当成功，左栏徽标就再也不报「异常」。
    const row = this.database
      .prepare(
        [
          "SELECT type,",
          "json_extract(payload_json, '$.turn.status') AS turnStatus",
          "FROM events",
          "WHERE session_id = @sessionId",
          "AND type IN ('turn.completed', 'turn.interrupted', 'turn.start-failed')",
          "ORDER BY seq DESC LIMIT 1",
        ].join(" "),
      )
      .get<{ type: string; turnStatus: string | null }>({ sessionId });
    if (!row) {
      return null;
    }
    if (row.type === "turn.completed") {
      return row.turnStatus === "failed" ? "failed" : "completed";
    }
    return row.type === "turn.interrupted" ? "interrupted" : "failed";
  }

  maxSeq(sessionId: string): number {
    const row = this.database
      .prepare(
        "SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE session_id = @sessionId",
      )
      .get<{ seq: number }>({ sessionId });
    return row?.seq ?? 0;
  }
}

/** 历史页的页头对齐到这两类事件：一条用户消息、或一个回合的开始。 */
function isHistoryBoundary(row: Pick<EventRow, "type"> | undefined): boolean {
  return row !== undefined && (row.type === "message.submitted" || row.type === "turn.started");
}

/** 契约里的事件类型常量拼成 SQL 字面量列表；类型名只含小写字母、点与连字符。 */
function sqlStringList(values: readonly string[]): string {
  return values
    .map((value) => {
      if (!/^[a-z][a-z.-]*$/u.test(value)) {
        throw new Error("unexpected event type literal: " + value);
      }
      return "'" + value + "'";
    })
    .join(", ");
}

function mapEvent(row: EventRow): EventRecord {
  const threadRef = row.thread_ref_json
    ? (parseJson(row.thread_ref_json) as unknown as ThreadRef)
    : null;
  return {
    schemaVersion: 1,
    seq: row.seq,
    eventId: row.event_id,
    sessionId: row.session_id,
    source: row.source,
    type: row.type,
    payload: parseJson(row.payload_json),
    threadRef,
    turnRef:
      row.turn_ref && threadRef
        ? { threadId: threadRef.threadId, turnId: row.turn_ref }
        : null,
    ts: row.ts,
    sessionThreadId: row.session_thread_id,
    dedupeKey: row.dedupe_key,
    createdAt: row.created_at,
  };
}

function requireEvent(
  event: EventRecord | null,
  seq: number,
): EventRecord {
  if (!event) {
    throw new Error("event was not persisted: " + String(seq));
  }
  return event;
}

function parseBackgroundSummary(payloadJson: string): {
  count: number;
  firstTitle: string | null;
  awaitingFollowup: boolean;
} {
  const payload = parseJson(payloadJson);
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return { count: 0, firstTitle: null, awaitingFollowup: false };
  }
  const tasks = Array.isArray(payload["tasks"]) ? payload["tasks"] : [];
  const first = tasks[0];
  const firstTitle =
    first !== null && typeof first === "object" && !Array.isArray(first) && typeof first["title"] === "string" && first["title"].trim() !== ""
      ? first["title"].trim()
      : null;
  return {
    count: tasks.length,
    firstTitle,
    awaitingFollowup: payload["awaitingFollowup"] === true,
  };
}

/** 与前端 `timeline.ts` 处理 `usage.updated` 的解析保持一致：窗口不是正数记 null。 */
function parseContextUsage(payloadJson: string): SessionContextUsageDto {
  const payload = asObject(parseJson(payloadJson));
  const tokenUsage = asObject(payload["tokenUsage"]);
  const last = asObject(tokenUsage["last"]);
  const used = last["totalTokens"];
  const window = tokenUsage["modelContextWindow"];
  return {
    usedTokens: typeof used === "number" && Number.isFinite(used) ? used : 0,
    contextWindow: typeof window === "number" && Number.isFinite(window) && window > 0 ? window : null,
  };
}

function asObject(value: JsonValue | undefined): Record<string, JsonValue> {
  return value !== null && value !== undefined && typeof value === "object" && !Array.isArray(value) ? value : {};
}
