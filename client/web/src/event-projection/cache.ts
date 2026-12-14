import { BACKFILL_OMITTED_EVENT_TYPES } from "@suduo/client-contracts";
import type { EventEnvelope, JsonValue } from "@suduo/client-contracts";

/**
 * 会话事件的 localStorage 缓存：只为打开会话时第一屏立刻有内容，本机账本才是真相源。
 *
 * - 存的是**最新的一段连续窗口**：窗口第一条之前的记录，下次打开时由历史接口从新到旧补
 *   （session/history-loader.ts）。还没补上的缺口另一侧的事件、sticky 状态事件不进缓存。
 * - 截断时优先对齐 turn 边界（consult 结论 Q1），避免窗口从 turn 中段开始导致工作过程卡状态失真。
 * - 配额满时先丢最久没用的别的会话的缓存，不让先打开的几个大会话把配额占死。
 */

const MAX_EVENTS = 2000;
/**
 * 序列化字符预算。localStorage 配额通常 ~5MB（UTF-16），事件账本里的
 * 命令输出等大块 payload 只按条数截断压不住体积——超配额的 setItem 会
 * 抛 QuotaExceededError（2026-07-23 发消息白屏事故的根因），必须按体积再截。
 */
const MAX_CHARS = 1_500_000;
/** 与服务端回填同一口径：增量事件的最终态可以由 item.completed 重建，缓存放不下时先丢它们。 */
const DELTA_EVENT_TYPES = new Set<string>(BACKFILL_OMITTED_EVENT_TYPES);

const EVENTS_KEY_PREFIX = "suduo.events.";
const CURSOR_KEY_PREFIX = "suduo.cursor.";
const LEGACY_START_KEY_PREFIX = "suduo.cacheStart.";
/** 各会话缓存最近一次写入的时间（毫秒），配额满时据此淘汰最久没用的。 */
const INDEX_KEY = "suduo.eventCacheIndex";
/**
 * 缓存格式的版本。旧版（没有这个键）存的事件不保证连续：开头回填到一半就离开时，留下的是
 * 「开头几页 + 中间空着 + 末尾窗口」；现在的前提是「只有第一条之前还有没取的」，照旧缓存打开，中间那段永远不会去取。
 * 所以版本对不上时把各会话的事件缓存整个清掉一次，之后打开由历史接口重新取。
 */
const VERSION_KEY = "suduo.eventCacheVersion";
const CACHE_VERSION = "2";

function ensureCacheVersion(): void {
  if (localStorage.getItem(VERSION_KEY) === CACHE_VERSION) return;
  const stale: string[] = [];
  for (let position = 0; position < localStorage.length; position += 1) {
    const key = localStorage.key(position);
    if (
      key !== null &&
      (key.startsWith(EVENTS_KEY_PREFIX) || key.startsWith(CURSOR_KEY_PREFIX) || key.startsWith(LEGACY_START_KEY_PREFIX))
    ) {
      stale.push(key);
    }
  }
  for (const key of stale) localStorage.removeItem(key);
  localStorage.removeItem(INDEX_KEY);
  localStorage.setItem(VERSION_KEY, CACHE_VERSION);
}

function eventsKey(sessionId: string): string {
  return EVENTS_KEY_PREFIX + sessionId;
}

function cursorKey(sessionId: string): string {
  return CURSOR_KEY_PREFIX + sessionId;
}

/** 旧版记「缓存首条序号」的键：现在窗口开头就是缓存的第一条，不再写它，遇到就清掉。 */
function legacyStartKey(sessionId: string): string {
  return LEGACY_START_KEY_PREFIX + sessionId;
}

function removeSessionCache(sessionId: string): void {
  localStorage.removeItem(eventsKey(sessionId));
  localStorage.removeItem(cursorKey(sessionId));
  localStorage.removeItem(legacyStartKey(sessionId));
}

function readIndex(): Record<string, number> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(INDEX_KEY) ?? "{}");
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const index: Record<string, number> = {};
    for (const [sessionId, at] of Object.entries(parsed)) {
      if (typeof at === "number" && Number.isFinite(at)) index[sessionId] = at;
    }
    return index;
  } catch {
    return {};
  }
}

function writeIndex(index: Record<string, number>): void {
  try {
    localStorage.setItem(INDEX_KEY, JSON.stringify(index));
  } catch {
    // 索引只影响淘汰顺序：写不进去就算了，没记录的会话下次最先被淘汰。
  }
}

/**
 * 丢掉最久没用的另一个会话的缓存，腾出配额；没有别的会话可丢时返回 false。
 * 索引里没有的（旧版写的）按最久没用算。
 */
function evictOldestOtherSession(currentSessionId: string): boolean {
  const index = readIndex();
  let victim: string | null = null;
  let victimAt = Number.POSITIVE_INFINITY;
  for (let position = 0; position < localStorage.length; position += 1) {
    const key = localStorage.key(position);
    if (key === null || !key.startsWith(EVENTS_KEY_PREFIX)) continue;
    const sessionId = key.slice(EVENTS_KEY_PREFIX.length);
    if (sessionId === currentSessionId) continue;
    const at = index[sessionId] ?? 0;
    if (at < victimAt) {
      victim = sessionId;
      victimAt = at;
    }
  }
  if (victim === null) return false;
  removeSessionCache(victim);
  delete index[victim];
  writeIndex(index);
  return true;
}

/** 缓存的窗口，按序号升序；第一条之前的记录还要向历史接口取。 */
export function loadEventCache(
  sessionId: string,
): EventEnvelope<string, JsonValue>[] {
  try {
    ensureCacheVersion();
    const parsed = JSON.parse(
      localStorage.getItem(eventsKey(sessionId)) ?? "[]",
    ) as EventEnvelope<string, JsonValue>[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** 截断后尽量从 turn/消息边界开始，避免回放从 turn 中段开始。 */
function alignToBoundary(
  slice: EventEnvelope<string, JsonValue>[],
): EventEnvelope<string, JsonValue>[] {
  const boundary = slice.findIndex(
    (event) =>
      event.type === "turn.started" || event.type === "message.submitted",
  );
  return boundary > 0 ? slice.slice(boundary) : slice;
}

function discardDeltaEvents(
  events: EventEnvelope<string, JsonValue>[],
): EventEnvelope<string, JsonValue>[] {
  return events.filter((event) => !DELTA_EVENT_TYPES.has(event.type));
}

/**
 * 缓存截断先丢可由 item.completed 重建的流式增量，再保留原有边界对齐策略。
 */
function truncateForEventLimit(
  events: EventEnvelope<string, JsonValue>[],
): EventEnvelope<string, JsonValue>[] {
  if (events.length <= MAX_EVENTS) {
    return events;
  }
  const compact = discardDeltaEvents(events);
  const candidate = compact.length < events.length ? compact : events;
  return candidate.length > MAX_EVENTS
    ? alignToBoundary(candidate.slice(-MAX_EVENTS))
    : candidate;
}

function discardDeltasBeforeShrinking(
  events: EventEnvelope<string, JsonValue>[],
): EventEnvelope<string, JsonValue>[] | null {
  const compact = discardDeltaEvents(events);
  return compact.length < events.length ? compact : null;
}

/**
 * @param contiguousFrom 连续窗口的开头（history-loader 的 `contiguousFrom()`）：序号小于它的事件
 * 与窗口之间还有没取回来的缺口，不存；没有缺口传 0。
 */
export function saveEventCache(
  sessionId: string,
  events: EventEnvelope<string, JsonValue>[],
  contiguousFrom = 0,
): void {
  const kept = contiguousFrom > 0 ? events.filter((event) => event.seq >= contiguousFrom) : events;
  if (kept.length === 0) {
    return;
  }
  try {
    ensureCacheVersion();
  } catch {
    // 存储不可用：下面写入时照常降级。
  }
  let slice = truncateForEventLimit(kept);
  // 缓存只是首屏加速，服务端事件账本才是真相源：存不下就丢旧事件，绝不向上抛。
  for (;;) {
    const serialized = JSON.stringify(slice);
    if (serialized.length > MAX_CHARS && slice.length > 8) {
      const compact = discardDeltasBeforeShrinking(slice);
      if (compact) {
        slice = compact;
        continue;
      }
      slice = alignToBoundary(slice.slice(Math.floor(slice.length / 2)));
      continue;
    }
    try {
      localStorage.setItem(eventsKey(sessionId), serialized);
      localStorage.setItem(
        cursorKey(sessionId),
        String(slice.at(-1)?.seq ?? 0),
      );
      localStorage.removeItem(legacyStartKey(sessionId));
      const index = readIndex();
      index[sessionId] = Date.now();
      writeIndex(index);
      return;
    } catch {
      // 配额满：先丢最久没用的别的会话的缓存再试；没有可丢的才缩自己。
      try {
        if (evictOldestOtherSession(sessionId)) {
          continue;
        }
      } catch {
        // 存储不可枚举时按原来的办法缩自己。
      }
      if (slice.length <= 8) {
        // 连极小分片都写不进（配额被别的数据占满/隐私模式）：清掉本会话旧缓存，
        // 下次打开由历史接口取，不丢任何数据。
        try {
          removeSessionCache(sessionId);
        } catch {
          // 忽略：存储完全不可用时降级为纯内存。
        }
        return;
      }
      const compact = discardDeltasBeforeShrinking(slice);
      if (compact) {
        slice = compact;
        continue;
      }
      slice = alignToBoundary(slice.slice(Math.floor(slice.length / 2)));
    }
  }
}
