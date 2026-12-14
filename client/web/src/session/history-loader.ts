import type { EventEnvelope, JsonValue, SessionEventsHistoryPage } from "@suduo/client-contracts";

/**
 * 会话历史的加载（需求「会话打开加载优化」）：先最新，后更早。
 *
 * - `catchUp()`：取「手里最后一条之后」的最新一页，之后 SSE 从 `lastSeq()` 接实时。首次打开、
 *   回到前台重连都走它；离开太久、一页装不下时，中间没取的那段记成一个缺口。
 * - `fill()`：后台从新到旧把缺口一页页补上，直到没有缺口。
 *
 * 历史一律走紧凑的历史接口（不带逐字增量），SSE 上只剩真正实时的事件。
 */

type SessionEvent = EventEnvelope<string, JsonValue>;

/** 还没取回来的一段历史：序号在（after，before）之间，两端都不含。 */
export interface HistoryHole {
  after: number;
  before: number;
}

/** loading：正在取（首次追平或在补缺口）；failed：补缺口重试几次仍失败，等人点重试。 */
export type HistoryStatus = "idle" | "loading" | "failed";

/** 一页的条数：约最近几轮，够填满第一屏，压缩后一百 KB 上下。 */
export const HISTORY_PAGE_SIZE = 400;
/** 补缺口失败后的重试间隔；用完还失败就停下等人。 */
const FILL_RETRY_DELAYS_MS = [500, 2_000, 5_000];
/**
 * 一次请求最多等多久。网络半通时（手机从后台回来、隧道刚恢复）请求可能既不成功也不报错：
 * 追平等不到就当取不到，先接实时（SSE 从手里最后一条之后逐条重放）；补缺口等不到算一次失败，照常重试。
 */
export const HISTORY_REQUEST_TIMEOUTS_MS = { latest: 10_000, older: 20_000 } as const;

export interface HistoryLoaderOptions {
  /** signal：超时或加载器被丢弃时取消这次请求。 */
  fetchPage(
    input: { after: number; before?: number; limit: number },
    signal: AbortSignal,
  ): Promise<SessionEventsHistoryPage>;
  /**
   * 把取回的事件并进界面。latest = 追平取到的最新一页（含 sticky）；older = 往前补的。
   * holes = 并进这些事件之后还没取的缺口：界面把它和事件放在同一次更新里，存缓存、带着状态重建时两者对得上。
   * 缺口变了但没有新事件时，events 为空也会调用。
   */
  apply(events: readonly SessionEvent[], kind: "latest" | "older", holes: readonly HistoryHole[]): void;
  onStatus(status: HistoryStatus): void;
  /** 手里已有事件的最后一条序号（缓存或带过来的）；没有为 0。 */
  lastSeq: number;
  /** 开始时已知的缺口（缓存窗口之前的那段）。 */
  holes: readonly HistoryHole[];
  /**
   * 把更早的一页交给界面之前先等它：人正往上翻着滑动时不往前面塞内容（iOS 上滑动途中改不了滚动位置，
   * 画面会先跳一下再回来），等滚动停下再交。不给就不等。
   */
  whenIdle?(): Promise<void>;
  /** 测试注入；缺省用定时器。 */
  sleep?(ms: number): Promise<void>;
  /** 测试注入；缺省 HISTORY_REQUEST_TIMEOUTS_MS。 */
  timeouts?: { latest: number; older: number };
}

export interface SessionHistoryLoader {
  /** 取最新一页并合并。历史接口不可用或等过了时限时抛出，调用方退回 SSE 逐条重放。已经在取时共用那一次。 */
  catchUp(): Promise<void>;
  /** 开始（或接着）补缺口；已经在补就不重复起。没有缺口时把状态落回 idle。 */
  fill(): void;
  /** SSE 上收到一条实时事件。 */
  noteLive(seq: number): void;
  /** SSE 该从哪条之后接。 */
  lastSeq(): number;
  /** 当前还没取的缺口（只读快照）。 */
  holes(): readonly HistoryHole[];
  dispose(): void;
}

/** 连续窗口的开头：这之前还有没取的。没有缺口为 0。本地缓存只存这之后的事件。 */
export function contiguousFromOf(holes: readonly HistoryHole[]): number {
  return holes.reduce((from, hole) => Math.max(from, hole.before), 0);
}

export function createSessionHistoryLoader(options: HistoryLoaderOptions): SessionHistoryLoader {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => globalThis.setTimeout(resolve, ms)));
  const timeouts = options.timeouts ?? HISTORY_REQUEST_TIMEOUTS_MS;
  const holes: HistoryHole[] = options.holes.map((hole) => ({ ...hole })).filter((hole) => hole.before > hole.after + 1);
  let lastSeq = options.lastSeq;
  let filling = false;
  let disposed = false;
  /** 正在进行的追平：从后台来回切时不重复发，共用这一次的结果。 */
  let catching: Promise<void> | null = null;
  const inFlight = new Set<AbortController>();

  const snapshot = (): HistoryHole[] => holes.map((hole) => ({ ...hole }));

  const newestHole = (): HistoryHole | undefined => {
    let newest: HistoryHole | undefined;
    for (const hole of holes) {
      if (newest === undefined || hole.before > newest.before) newest = hole;
    }
    return newest;
  };

  const fetchPage = async (
    input: { after: number; before?: number; limit: number },
    timeoutMs: number,
  ): Promise<SessionEventsHistoryPage> => {
    const controller = new AbortController();
    inFlight.add(controller);
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
    try {
      const page = await Promise.race([
        options.fetchPage(input, controller.signal),
        new Promise<never>((_resolve, reject) => {
          timer = globalThis.setTimeout(() => {
            controller.abort();
            reject(new Error("history request timed out"));
          }, timeoutMs);
        }),
      ]);
      if (!Array.isArray(page.events)) throw new Error("malformed history page");
      return page;
    } finally {
      globalThis.clearTimeout(timer);
      inFlight.delete(controller);
    }
  };

  const runFill = async () => {
    let failures = 0;
    while (!disposed) {
      const hole = newestHole();
      if (hole === undefined) break;
      let page: SessionEventsHistoryPage;
      try {
        page = await fetchPage({ after: hole.after, before: hole.before, limit: HISTORY_PAGE_SIZE }, timeouts.older);
      } catch {
        if (disposed) return;
        const delay = FILL_RETRY_DELAYS_MS[failures];
        if (delay === undefined) {
          filling = false;
          options.onStatus("failed");
          return;
        }
        failures += 1;
        await sleep(delay);
        continue;
      }
      if (disposed) return;
      failures = 0;
      if (page.events.length > 0 && options.whenIdle !== undefined) {
        await options.whenIdle();
        if (disposed) return;
      }
      const first = page.events[0];
      if (page.more && first !== undefined && first.seq < hole.before) {
        hole.before = first.seq;
      } else {
        const index = holes.indexOf(hole);
        if (index >= 0) holes.splice(index, 1);
      }
      options.apply(page.events, "older", snapshot());
    }
    filling = false;
    if (!disposed) options.onStatus("idle");
  };

  const runCatchUp = async () => {
    if (disposed) return;
    const from = lastSeq;
    const page = await fetchPage({ after: from, limit: HISTORY_PAGE_SIZE }, timeouts.latest);
    if (disposed) return;
    const first = page.events[0];
    if (page.more && first !== undefined) {
      holes.push({ after: from, before: first.seq });
    }
    lastSeq = Math.max(lastSeq, page.through, page.events.at(-1)?.seq ?? 0);
    const incoming = [...(page.sticky ?? []), ...page.events];
    if (incoming.length > 0) options.apply(incoming, "latest", snapshot());
  };

  return {
    catchUp() {
      if (catching === null) {
        const running = runCatchUp().finally(() => {
          if (catching === running) catching = null;
        });
        catching = running;
      }
      return catching;
    },
    fill() {
      if (disposed || filling) return;
      if (holes.length === 0) {
        options.onStatus("idle");
        return;
      }
      filling = true;
      options.onStatus("loading");
      void runFill();
    },
    noteLive(seq) {
      if (seq > lastSeq) lastSeq = seq;
    },
    lastSeq: () => lastSeq,
    holes: snapshot,
    dispose() {
      disposed = true;
      for (const controller of inFlight) controller.abort();
      inFlight.clear();
    },
  };
}

/** 消息流的滚动动静（ConversationStream 写、这里读）。 */
export interface StreamScrollActivity {
  /** 手指按在消息流上。 */
  touching: boolean;
  /** 最近一次按下或移动手指的时刻（毫秒）；没碰过为 0。 */
  lastTouchAt: number;
  /** 最近一次滚动事件的时刻（毫秒）；没滚过为 0。 */
  lastScrollAt: number;
  /** 贴在底部：这时往前面补内容不影响正在看的东西，不用等。 */
  atBottom: boolean;
}

/** 滚动停下多久算「空下来」。比虚拟列表库判定「还在滚」的 150 ms 略长。 */
const SCROLL_REST_MS = 200;
/** 最多等多久：人一直在滑也不能让历史一直补不上。 */
const SCROLL_REST_MAX_WAIT_MS = 3_000;
/**
 * 「手指按着」多久没有新的触摸动静就不再作数。被按着的那一行若被列表换掉（切到虚拟列表、滚出渲染范围），
 * 抬手的事件到不了消息流，「按着」会一直留着；真在滑的时候滚动事件照样有，不靠它。
 */
const TOUCH_STALE_MS = 1_500;

/** 等消息流的滚动停下（见 HistoryLoaderOptions.whenIdle）。贴在底部、没在滑时立刻返回。 */
export function waitForScrollRest(
  activity: () => StreamScrollActivity,
  clock: { now(): number; sleep(ms: number): Promise<void> } = {
    now: () => Date.now(),
    sleep: (ms) => new Promise<void>((resolve) => globalThis.setTimeout(resolve, ms)),
  },
): Promise<void> {
  const started = clock.now();
  const busy = (): boolean => {
    const current = activity();
    if (current.atBottom) return false;
    const now = clock.now();
    return (current.touching && now - current.lastTouchAt < TOUCH_STALE_MS) || now - current.lastScrollAt < SCROLL_REST_MS;
  };
  if (!busy()) return Promise.resolve();
  return (async () => {
    while (busy() && clock.now() - started < SCROLL_REST_MAX_WAIT_MS) {
      await clock.sleep(50);
    }
  })();
}

/**
 * 把新到的事件并进已有的（按序号升序、去重）。
 * 实时事件几乎总是接在最后、补历史几乎总是整页插在最前：这两种直接拼接，不重建整张表；
 * 只有重叠或乱序（重连重放、sticky 与已有事件重复）才走去重排序。
 */
export function mergeSessionEvents(
  current: readonly SessionEvent[],
  incoming: readonly SessionEvent[],
): SessionEvent[] {
  if (incoming.length === 0) return current as SessionEvent[];
  let ascending = true;
  for (let index = 1; index < incoming.length; index += 1) {
    if (incoming[index]!.seq <= incoming[index - 1]!.seq) {
      ascending = false;
      break;
    }
  }
  if (ascending) {
    const firstIncoming = incoming[0]!.seq;
    const lastIncoming = incoming[incoming.length - 1]!.seq;
    if (current.length === 0) return [...incoming];
    if (firstIncoming > current[current.length - 1]!.seq) return current.concat(incoming);
    if (lastIncoming < current[0]!.seq) return incoming.concat(current);
  }
  const bySeq = new Map(current.map((event) => [event.seq, event]));
  for (const event of incoming) {
    bySeq.set(event.seq, event);
  }
  return [...bySeq.values()].sort((left, right) => left.seq - right.seq);
}
