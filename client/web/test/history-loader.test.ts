import { describe, expect, it, vi } from "vitest";
import type { EventEnvelope, JsonValue, SessionEventsHistoryPage } from "@suduo/client-contracts";
import {
  HISTORY_PAGE_SIZE,
  contiguousFromOf,
  createSessionHistoryLoader,
  mergeSessionEvents,
  waitForScrollRest,
  type HistoryHole,
  type HistoryStatus,
  type StreamScrollActivity,
} from "../src/session/history-loader.js";

type SessionEvent = EventEnvelope<string, JsonValue>;

function event(seq: number, type = "item.completed"): SessionEvent {
  return {
    schemaVersion: 1, seq, eventId: `evt-${String(seq)}`, sessionId: "s1", source: "test",
    type, payload: {}, threadRef: null, turnRef: null, ts: seq,
  };
}

const seqs = (events: readonly SessionEvent[]) => events.map((item) => item.seq);

/**
 * 假账本：`ledger` 里是紧凑事件的序号，按历史接口的口径分页（区间里最新的 pageSize 条）。
 * 不模拟页头对齐与未写完条目的增量——那是服务端的事，服务端测试覆盖。
 */
function fakeLedger(ledger: number[], pageSize: number) {
  const calls: Array<{ after: number; before?: number; limit: number }> = [];
  const fetchPage = vi.fn(async (input: { after: number; before?: number; limit: number }): Promise<SessionEventsHistoryPage> => {
    calls.push(input);
    const through = ledger.at(-1) ?? 0;
    const upper = input.before ?? through + 1;
    const inRange = ledger.filter((seq) => seq > input.after && seq < upper);
    const page = inRange.slice(-pageSize);
    return {
      events: page.map((seq) => event(seq)),
      through,
      more: inRange.length > page.length,
      ...(input.before === undefined ? { sticky: [] } : {}),
    };
  });
  return { fetchPage, calls };
}

function harness(input: {
  ledger: number[];
  pageSize?: number;
  lastSeq?: number;
  holes?: HistoryHole[];
  have?: SessionEvent[];
  fetchPage?: (input: { after: number; before?: number; limit: number }, signal: AbortSignal) => Promise<SessionEventsHistoryPage>;
  whenIdle?: () => Promise<void>;
  timeouts?: { latest: number; older: number };
}) {
  const fake = fakeLedger(input.ledger, input.pageSize ?? 3);
  let events: SessionEvent[] = input.have ?? [];
  const applied: Array<{ kind: "latest" | "older"; seqs: number[] }> = [];
  /** 每次交给界面时一并给出的缺口（界面把它和事件放在同一次更新里）。 */
  const windows: HistoryHole[][] = [];
  const statuses: HistoryStatus[] = [];
  const sleeps: number[] = [];
  const loader = createSessionHistoryLoader({
    fetchPage: input.fetchPage ?? fake.fetchPage,
    apply: (incoming, kind, holes) => {
      // 缺口变了但没有新事件时也会调用：只记缺口。
      if (incoming.length > 0) applied.push({ kind, seqs: seqs(incoming) });
      windows.push(holes.map((hole) => ({ ...hole })));
      events = mergeSessionEvents(events, incoming);
    },
    onStatus: (status) => statuses.push(status),
    lastSeq: input.lastSeq ?? 0,
    holes: input.holes ?? [],
    ...(input.whenIdle === undefined ? {} : { whenIdle: input.whenIdle }),
    ...(input.timeouts === undefined ? {} : { timeouts: input.timeouts }),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  /** 等后台补齐跑完（状态落到 idle 或 failed）。 */
  const settled = async () => {
    for (let round = 0; round < 200; round += 1) {
      const last = statuses.at(-1);
      if (last === "idle" || last === "failed") return;
      await Promise.resolve();
    }
    throw new Error("history loader did not settle: " + statuses.join(","));
  };
  return { loader, fake, applied, windows, statuses, sleeps, settled, events: () => events };
}

describe("会话历史加载：先最新，后更早", () => {
  it("第一次打开（没有缓存）：先取最新一页并从账本最后一条接实时，更早的从新到旧补完", async () => {
    const ledger = [1, 2, 3, 4, 5, 6, 7, 8];
    const h = harness({ ledger });

    await h.loader.catchUp();
    // 最新一页先到，SSE 从 8 之后接；（0，6）记成缺口。
    expect(h.applied).toEqual([{ kind: "latest", seqs: [6, 7, 8] }]);
    expect(h.loader.lastSeq()).toBe(8);
    expect(h.loader.holes()).toEqual([{ after: 0, before: 6 }]);
    // 交给界面的缺口和这一页是同一时刻的：缓存据此只存 6 之后的连续窗口。
    expect(h.windows).toEqual([[{ after: 0, before: 6 }]]);
    expect(contiguousFromOf(h.windows.at(-1)!)).toBe(6);
    expect(h.fake.calls[0]).toEqual({ after: 0, limit: HISTORY_PAGE_SIZE });

    h.loader.fill();
    await h.settled();
    expect(h.applied.slice(1)).toEqual([
      { kind: "older", seqs: [3, 4, 5] },
      { kind: "older", seqs: [1, 2] },
    ]);
    expect(seqs(h.events())).toEqual(ledger);
    expect(h.loader.holes()).toEqual([]);
    // 每补一页，缺口跟着这一页一起交出去：先缩到 3，再没有。
    expect(h.windows.slice(1)).toEqual([[{ after: 0, before: 3 }], []]);
    expect(contiguousFromOf(h.windows.at(-1)!)).toBe(0);
    expect(h.statuses).toEqual(["loading", "idle"]);
  });

  it("再次打开（有缓存窗口）：先取缓存之后的新内容，再补缓存之前的", async () => {
    const ledger = [1, 2, 3, 4, 5, 6, 7, 8];
    const h = harness({ ledger, have: [event(5), event(6)], lastSeq: 6, holes: [{ after: 0, before: 5 }] });

    await h.loader.catchUp();
    expect(h.applied).toEqual([{ kind: "latest", seqs: [7, 8] }]);
    expect(h.loader.holes()).toEqual([{ after: 0, before: 5 }]);

    h.loader.fill();
    await h.settled();
    expect(seqs(h.events())).toEqual(ledger);
    expect(h.fake.calls.map((call) => [call.after, call.before])).toEqual([
      [6, undefined],
      [0, 5],
      [0, 2],
    ]);
  });

  it("离开太久（缓存与最新之间一页装不下）：先显示最新，中间的缺口先于更早的缺口补", async () => {
    const ledger = Array.from({ length: 12 }, (_, index) => index + 1);
    const h = harness({ ledger, have: [event(3), event(4)], lastSeq: 4, holes: [{ after: 0, before: 3 }] });

    await h.loader.catchUp();
    expect(h.applied).toEqual([{ kind: "latest", seqs: [10, 11, 12] }]);
    expect(h.loader.lastSeq()).toBe(12);
    expect(h.loader.holes()).toEqual([{ after: 0, before: 3 }, { after: 4, before: 10 }]);
    // 缓存只该存最新的连续窗口：中间缺口的上界。
    expect(contiguousFromOf(h.windows.at(-1)!)).toBe(10);

    h.loader.fill();
    await h.settled();
    expect(h.applied.slice(1).map((entry) => entry.seqs)).toEqual([[7, 8, 9], [5, 6], [1, 2]]);
    expect(seqs(h.events())).toEqual(ledger);
  });

  it("没有新内容：不改 lastSeq、不产生缺口；sticky 状态事件随最新一页一起交给界面", async () => {
    const h = harness({
      ledger: [],
      lastSeq: 20,
      fetchPage: async () => ({ events: [event(25)], through: 25, more: true, sticky: [event(7, "usage.updated")] }),
    });
    await h.loader.catchUp();
    expect(h.applied).toEqual([{ kind: "latest", seqs: [7, 25] }]);
    expect(h.loader.holes()).toEqual([{ after: 20, before: 25 }]);

    const idle = harness({ ledger: [1, 2], lastSeq: 2 });
    await idle.loader.catchUp();
    expect(idle.applied).toEqual([]);
    expect(idle.loader.lastSeq()).toBe(2);
    idle.loader.fill();
    expect(idle.statuses).toEqual(["idle"]);
  });

  it("实时事件推进 lastSeq；回到前台再追平时只取之后的", async () => {
    const ledger = [1, 2, 3];
    const h = harness({ ledger, pageSize: 10 });
    await h.loader.catchUp();
    h.loader.noteLive(4);
    h.loader.noteLive(3);
    expect(h.loader.lastSeq()).toBe(4);
    ledger.push(4, 5, 6);
    await h.loader.catchUp();
    expect(h.fake.calls.at(-1)).toEqual({ after: 4, limit: HISTORY_PAGE_SIZE });
    expect(h.applied.at(-1)).toEqual({ kind: "latest", seqs: [5, 6] });
    expect(h.loader.lastSeq()).toBe(6);
  });

  it("历史接口不可用：catchUp 抛出（调用方退回 SSE 重放），lastSeq 不动", async () => {
    const h = harness({ ledger: [], lastSeq: 9, fetchPage: async () => Promise.reject(new Error("offline")) });
    await expect(h.loader.catchUp()).rejects.toThrow("offline");
    expect(h.loader.lastSeq()).toBe(9);
    expect(h.applied).toEqual([]);
  });

  it("补缺口失败：退避重试 3 次后停在 failed；再调 fill 从断的地方接着补", async () => {
    const ledger = [1, 2, 3, 4, 5, 6];
    const fake = fakeLedger(ledger, 3);
    let failing = true;
    const h = harness({
      ledger,
      have: [event(6)],
      lastSeq: 6,
      holes: [{ after: 0, before: 6 }],
      fetchPage: async (input) => {
        if (failing) throw new Error("offline");
        return fake.fetchPage(input);
      },
    });
    h.loader.fill();
    await h.settled();
    expect(h.statuses).toEqual(["loading", "failed"]);
    expect(h.sleeps).toEqual([500, 2_000, 5_000]);
    expect(h.loader.holes()).toEqual([{ after: 0, before: 6 }]);

    failing = false;
    h.loader.fill();
    await h.settled();
    expect(h.statuses).toEqual(["loading", "failed", "loading", "idle"]);
    expect(seqs(h.events())).toEqual(ledger);
  });

  it("人正往上翻着滑动时，更早的一页等滚动停下再交给界面；最新一页不等", async () => {
    let release: () => void = () => undefined;
    let waits = 0;
    const h = harness({
      ledger: [1, 2, 3, 4, 5, 6],
      whenIdle: () => {
        waits += 1;
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      },
    });
    await h.loader.catchUp();
    // 最新一页直接交了，没等。
    expect(h.applied).toEqual([{ kind: "latest", seqs: [4, 5, 6] }]);
    expect(waits).toBe(0);

    h.loader.fill();
    await vi.waitFor(() => expect(waits).toBe(1));
    // 更早的一页已经取回来，但还压着没交：缺口也还没动（缓存不会提前认为这段已经有了）。
    expect(h.applied).toHaveLength(1);
    expect(h.loader.holes()).toEqual([{ after: 0, before: 4 }]);

    release();
    await h.settled();
    expect(h.applied.at(-1)).toEqual({ kind: "older", seqs: [1, 2, 3] });
    expect(h.loader.holes()).toEqual([]);
    expect(seqs(h.events())).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("等滚动停下的途中会话被关掉：这一页不再交", async () => {
    let release: () => void = () => undefined;
    const h = harness({
      ledger: [1, 2, 3, 4, 5, 6],
      whenIdle: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    });
    await h.loader.catchUp();
    h.loader.fill();
    await vi.waitFor(() => expect(h.fake.calls).toHaveLength(2));
    await Promise.resolve();
    h.loader.dispose();
    release();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.applied).toEqual([{ kind: "latest", seqs: [4, 5, 6] }]);
  });

  it("追平的请求一直不回来（网络半通）：到时限就当取不到并取消请求，调用方先接实时", async () => {
    const signals: AbortSignal[] = [];
    const h = harness({
      ledger: [],
      lastSeq: 5,
      timeouts: { latest: 20, older: 20 },
      fetchPage: (_input, signal) => {
        signals.push(signal);
        return new Promise<SessionEventsHistoryPage>(() => undefined);
      },
    });
    await expect(h.loader.catchUp()).rejects.toThrow("timed out");
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(true);
    // 手里的最后一条没动：SSE 从它之后逐条重放。
    expect(h.loader.lastSeq()).toBe(5);
    expect(h.applied).toEqual([]);
  });

  it("补缺口的请求一直不回来：算一次失败，照常退避重试", async () => {
    const ledger = [1, 2, 3, 4, 5, 6];
    const fake = fakeLedger(ledger, 3);
    let hung = 0;
    const h = harness({
      ledger,
      lastSeq: 6,
      holes: [{ after: 0, before: 4 }],
      have: [event(4), event(5), event(6)],
      timeouts: { latest: 20, older: 20 },
      fetchPage: (input) => {
        if (hung < 1) {
          hung += 1;
          return new Promise<SessionEventsHistoryPage>(() => undefined);
        }
        return fake.fetchPage(input);
      },
    });
    h.loader.fill();
    await vi.waitFor(() => expect(h.statuses.at(-1)).toBe("idle"));
    expect(h.sleeps).toEqual([500]);
    expect(seqs(h.events())).toEqual(ledger);
  });

  it("追平还没回来又要追平（从后台来回切）：共用那一次，不重复取、不重复记缺口", async () => {
    const ledger = Array.from({ length: 12 }, (_, index) => index + 1);
    const h = harness({ ledger, have: [event(1), event(2)], lastSeq: 2 });
    const first = h.loader.catchUp();
    const second = h.loader.catchUp();
    await Promise.all([first, second]);
    expect(h.fake.calls).toEqual([{ after: 2, limit: HISTORY_PAGE_SIZE }]);
    expect(h.loader.holes()).toEqual([{ after: 2, before: 10 }]);

    // 这一次结束之后再追平，是新的一次请求。
    await h.loader.catchUp();
    expect(h.fake.calls).toHaveLength(2);
    expect(h.fake.calls[1]).toEqual({ after: 12, limit: HISTORY_PAGE_SIZE });
  });

  it("关掉时取消还在路上的请求", async () => {
    const signals: AbortSignal[] = [];
    const h = harness({
      ledger: [],
      fetchPage: (_input, signal) => {
        signals.push(signal);
        return new Promise<SessionEventsHistoryPage>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        });
      },
    });
    const pending = h.loader.catchUp();
    h.loader.dispose();
    await expect(pending).rejects.toThrow("aborted");
    expect(signals[0]!.aborted).toBe(true);
    expect(h.applied).toEqual([]);
  });

  it("关掉之后不再往界面交东西", async () => {
    const h = harness({ ledger: [1, 2, 3, 4, 5, 6] });
    const pending = h.loader.catchUp();
    h.loader.dispose();
    await pending;
    h.loader.fill();
    expect(h.applied).toEqual([]);
    expect(h.statuses).toEqual([]);
  });
});

describe("waitForScrollRest", () => {
  /** 假时钟：sleep 把时间往前拨，并在指定时刻改滚动状态。 */
  function clockWith(activity: StreamScrollActivity, changes: Array<{ at: number; patch: Partial<StreamScrollActivity> }> = []) {
    let now = 10_000;
    const sleeps: number[] = [];
    return {
      sleeps,
      elapsed: () => now - 10_000,
      clock: {
        now: () => now,
        sleep: async (ms: number) => {
          sleeps.push(ms);
          now += ms;
          for (const change of changes) {
            if (change.at <= now - 10_000) Object.assign(activity, change.patch);
          }
        },
      },
    };
  }

  it("贴在底部、或没在滑：立刻返回，不等", async () => {
    const atBottom: StreamScrollActivity = { touching: true, lastTouchAt: 10_000, lastScrollAt: 10_000, atBottom: true };
    const first = clockWith(atBottom);
    await waitForScrollRest(() => atBottom, first.clock);
    expect(first.sleeps).toEqual([]);

    const resting: StreamScrollActivity = { touching: false, lastTouchAt: 0, lastScrollAt: 9_000, atBottom: false };
    const second = clockWith(resting);
    await waitForScrollRest(() => resting, second.clock);
    expect(second.sleeps).toEqual([]);
  });

  it("往上翻着、刚滚过：等到滚动停下 200 ms", async () => {
    const activity: StreamScrollActivity = { touching: false, lastTouchAt: 0, lastScrollAt: 10_000, atBottom: false };
    const fake = clockWith(activity);
    await waitForScrollRest(() => activity, fake.clock);
    expect(fake.elapsed()).toBe(200);
  });

  it("手指按着：等到松手且滚动停下", async () => {
    const activity: StreamScrollActivity = { touching: true, lastTouchAt: 10_000, lastScrollAt: 0, atBottom: false };
    const fake = clockWith(activity, [{ at: 400, patch: { touching: false } }]);
    await waitForScrollRest(() => activity, fake.clock);
    expect(fake.elapsed()).toBe(400);
  });

  it("人一直在滑：最多等 3 秒就不等了，历史不能一直补不上", async () => {
    const base: StreamScrollActivity = { touching: true, lastTouchAt: 10_000, lastScrollAt: 10_000, atBottom: false };
    const fake = clockWith(base);
    // 一直有滚动事件进来。
    await waitForScrollRest(() => ({ ...base, lastTouchAt: fake.clock.now(), lastScrollAt: fake.clock.now() }), fake.clock);
    expect(fake.elapsed()).toBe(3_000);
  });

  it("「按着」却一直没有触摸动静（被按的那一行被列表换掉，抬手的事件没到）：1.5 秒后不再作数", async () => {
    const activity: StreamScrollActivity = { touching: true, lastTouchAt: 10_000, lastScrollAt: 0, atBottom: false };
    const fake = clockWith(activity);
    await waitForScrollRest(() => activity, fake.clock);
    expect(fake.elapsed()).toBe(1_500);

    // 之后的每一页不用再等。
    const later = clockWith(activity);
    later.clock.sleep(5_000);
    later.sleeps.length = 0;
    await waitForScrollRest(() => activity, later.clock);
    expect(later.sleeps).toEqual([]);
  });

  it("等的途中滑到了底部：不用再等", async () => {
    const activity: StreamScrollActivity = { touching: true, lastTouchAt: 10_000, lastScrollAt: 0, atBottom: false };
    const fake = clockWith(activity, [{ at: 100, patch: { atBottom: true } }]);
    await waitForScrollRest(() => activity, fake.clock);
    expect(fake.elapsed()).toBe(100);
  });
});

describe("mergeSessionEvents", () => {
  it("接在最后、整页插在最前都直接拼接，结果按序号升序", () => {
    const current = [event(5), event(6)];
    expect(seqs(mergeSessionEvents(current, [event(7)]))).toEqual([5, 6, 7]);
    expect(seqs(mergeSessionEvents(current, [event(1), event(3)]))).toEqual([1, 3, 5, 6]);
    expect(seqs(mergeSessionEvents([], [event(2), event(4)]))).toEqual([2, 4]);
  });

  it("没有新事件时原样返回同一个数组（界面不用重算）", () => {
    const current = [event(1)];
    expect(mergeSessionEvents(current, [])).toBe(current);
  });

  it("重叠、乱序、重复：去重后按序号排好，同序号以后到的为准", () => {
    const current = [event(2), event(4), event(6)];
    const replaced = { ...event(4), type: "turn.completed" };
    const merged = mergeSessionEvents(current, [event(5), replaced, event(1), event(6)]);
    expect(seqs(merged)).toEqual([1, 2, 4, 5, 6]);
    expect(merged.find((item) => item.seq === 4)?.type).toBe("turn.completed");
  });

  it("逐条追加 5 万条不退化（旧实现每条重建整张表，要几十秒）", () => {
    let current: SessionEvent[] = [];
    const started = performance.now();
    for (let seq = 1; seq <= 50_000; seq += 1) {
      current = mergeSessionEvents(current, [event(seq)]);
    }
    expect(current).toHaveLength(50_000);
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});
