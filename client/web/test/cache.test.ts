import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EventEnvelope, JsonValue } from "@suduo/client-contracts";
import {
  loadEventCache,
  saveEventCache,
} from "../src/event-projection/cache.js";
import { projectEvents } from "../src/event-projection/reducer.js";

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();

  get length(): number {
    return this.values.size;
  }

  clear(): void {
    this.values.clear();
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

beforeEach(() => {
  vi.stubGlobal("localStorage", new MemoryStorage());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function event(
  seq: number,
  type: string,
  payload: JsonValue,
): EventEnvelope<string, JsonValue> {
  return {
    schemaVersion: 1,
    seq,
    eventId: `event-${String(seq)}`,
    sessionId: "session-cache",
    source: "test",
    type,
    payload,
    threadRef: null,
    turnRef: null,
    ts: seq,
  };
}

describe("事件缓存截断与回补", () => {
  it("截断后缓存的第一条就是窗口开头，下次打开据此补更早的记录", () => {
    const events = Array.from({ length: 2_100 }, (_, index) =>
      event(index + 1, "message.submitted", {
        content: [{ type: "text", text: `用户消息 ${String(index + 1)}` }],
      }),
    );

    saveEventCache("session-cache", events);

    expect(loadEventCache("session-cache").at(0)?.seq).toBe(101);
    // 旧版另存的「缓存首条序号」不再写。
    expect(localStorage.getItem("suduo.cacheStart.session-cache")).toBeNull();
  });

  it("超条数时优先移除 delta，保留更多可见消息事件", () => {
    const messages = Array.from({ length: 1_001 }, (_, index) =>
      event(index + 1, "message.submitted", {
        content: [{ type: "text", text: `消息 ${String(index + 1)}` }],
      }),
    );
    const deltas = Array.from({ length: 1_000 }, (_, index) =>
      event(index + 1_002, "message.delta", { text: `增量 ${String(index)}` }),
    );

    saveEventCache("session-cache", [...messages, ...deltas]);

    const cached = loadEventCache("session-cache");
    expect(cached).toHaveLength(1_001);
    expect(cached.every((item) => item.type !== "message.delta")).toBe(true);
    expect(cached.at(0)?.seq).toBe(1);
  });

  it("2100 条事件截断后补头可重建完整用户历史", () => {
    const all = Array.from({ length: 2_100 }, (_, index) =>
      event(index + 1, "message.submitted", {
        content: [{ type: "text", text: `历史 ${String(index + 1)}` }],
      }),
    );
    saveEventCache("session-cache", all);
    const cached = loadEventCache("session-cache");
    const start = cached.at(0)?.seq ?? 0;
    expect(start).toBe(101);

    const older = all.filter((item) => item.seq < start);
    const rebuilt = [...older, ...cached].sort((left, right) => left.seq - right.seq);
    const projection = projectEvents(rebuilt);

    expect(rebuilt).toHaveLength(2_100);
    expect(projection.messages).toHaveLength(2_100);
    expect(projection.messages[0]).toMatchObject({ role: "user", text: "历史 1" });
    expect(projection.messages.at(-1)).toMatchObject({
      role: "user",
      text: "历史 2100",
    });
  });

  it("只存连续窗口：缺口另一侧的事件（更早的 sticky 状态事件等）不进缓存", () => {
    const sticky = event(3, "usage.updated", { tokenUsage: { n: 1 } });
    const tail = [
      event(40, "message.submitted", { content: [{ type: "text", text: "最新一轮" }] }),
      event(41, "turn.started", {}),
    ];

    // 最新一页从 40 起，（0，40）还没取：3 号事件与窗口之间有缺口。
    saveEventCache("session-cache", [sticky, ...tail], 40);

    expect(loadEventCache("session-cache").map((item) => item.seq)).toEqual([40, 41]);

    // 缺口补完（contiguousFrom = 0）后整段都存。
    saveEventCache("session-cache", [sticky, ...tail], 0);
    expect(loadEventCache("session-cache").map((item) => item.seq)).toEqual([3, 40, 41]);
  });
});

/** 只放得下 `quota` 个字符的存储：超了就像浏览器一样抛 QuotaExceededError。 */
class QuotaStorage extends MemoryStorage {
  constructor(private readonly quota: number) {
    super();
  }

  private used(): number {
    let total = 0;
    for (let index = 0; index < this.length; index += 1) {
      const key = this.key(index);
      if (key !== null) total += key.length + (this.getItem(key)?.length ?? 0);
    }
    return total;
  }

  override setItem(key: string, value: string): void {
    const previous = this.getItem(key);
    const next = this.used() - (previous === null ? 0 : key.length + previous.length) + key.length + value.length;
    if (next > this.quota) {
      throw new DOMException("quota exceeded", "QuotaExceededError");
    }
    super.setItem(key, value);
  }
}

describe("事件缓存的配额淘汰", () => {
  const big = (sessionId: string, count: number) =>
    Array.from({ length: count }, (_, index) =>
      event(index + 1, "message.submitted", { content: [{ type: "text", text: `${sessionId} ${"长".repeat(200)} ${String(index)}` }] }),
    );

  it("配额满时丢最久没用的别的会话的缓存，正在用的会话完整存下", () => {
    vi.useFakeTimers();
    try {
      // 一个会话约 19 KB：配额只够放两个。
      vi.stubGlobal("localStorage", new QuotaStorage(45_000));
      vi.setSystemTime(1_000);
      saveEventCache("oldest", big("oldest", 50));
      vi.setSystemTime(2_000);
      saveEventCache("recent", big("recent", 50));
      expect(loadEventCache("oldest")).toHaveLength(50);
      expect(loadEventCache("recent")).toHaveLength(50);

      vi.setSystemTime(3_000);
      saveEventCache("current", big("current", 50));

      expect(loadEventCache("current")).toHaveLength(50);
      expect(loadEventCache("recent")).toHaveLength(50);
      expect(loadEventCache("oldest")).toEqual([]);
      expect(localStorage.getItem("suduo.cursor.oldest")).toBeNull();

      // 再打开 recent（重新写一次）之后，最久没用的变成 current。
      vi.setSystemTime(4_000);
      saveEventCache("recent", big("recent", 50));
      vi.setSystemTime(5_000);
      saveEventCache("another", big("another", 50));
      expect(loadEventCache("current")).toEqual([]);
      expect(loadEventCache("recent")).toHaveLength(50);
      expect(loadEventCache("another")).toHaveLength(50);
    } finally {
      vi.useRealTimers();
    }
  });

  it("旧版写的缓存不保证连续：版本对不上时各会话的事件缓存清掉一次，之后照常读写", () => {
    // 旧版：开头回填到一半就离开，留下「开头几条 + 中间空着 + 末尾窗口」。
    localStorage.setItem("suduo.events.old", JSON.stringify([event(1, "message.submitted", {}), event(2, "turn.started", {}), event(900, "turn.completed", {})]));
    localStorage.setItem("suduo.cursor.old", "900");
    localStorage.setItem("suduo.cacheStart.old", "1");
    localStorage.setItem("suduo.eventCacheIndex", JSON.stringify({ old: 1 }));
    localStorage.setItem("suduo.sidebar", "keep");

    expect(loadEventCache("old")).toEqual([]);
    expect(localStorage.getItem("suduo.events.old")).toBeNull();
    expect(localStorage.getItem("suduo.cursor.old")).toBeNull();
    expect(localStorage.getItem("suduo.cacheStart.old")).toBeNull();
    // 别的设置不动。
    expect(localStorage.getItem("suduo.sidebar")).toBe("keep");

    // 清过一次之后写的缓存照常留着。
    saveEventCache("old", [event(10, "message.submitted", {}), event(11, "turn.started", {})]);
    expect(loadEventCache("old").map((item) => item.seq)).toEqual([10, 11]);
  });

  it("索引里没有的会话最先被淘汰；没有别的会话可丢时才缩自己", () => {
    const storage = new QuotaStorage(30_000);
    vi.stubGlobal("localStorage", storage);
    storage.setItem("suduo.eventCacheVersion", "2");
    // 只有事件键，没有索引（索引写不进去时就是这样）。
    storage.setItem("suduo.events.legacy", JSON.stringify(big("legacy", 50)));
    storage.setItem("suduo.cacheStart.legacy", "1");

    saveEventCache("current", big("current", 50));
    expect(loadEventCache("current")).toHaveLength(50);
    expect(storage.getItem("suduo.events.legacy")).toBeNull();
    expect(storage.getItem("suduo.cacheStart.legacy")).toBeNull();

    // 只剩自己、仍然放不下：按原来的办法丢旧的一半，留最新的。
    saveEventCache("current", big("current", 120));
    const cached = loadEventCache("current");
    expect(cached.length).toBeGreaterThan(0);
    expect(cached.length).toBeLessThan(120);
    expect(cached.at(-1)?.seq).toBe(120);
  });
});
