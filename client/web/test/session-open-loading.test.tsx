// @vitest-environment jsdom

import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { historyPage } from "./fixtures/history-page.js";
import type { EventEnvelope, JsonValue, SessionDto } from "@suduo/client-contracts";

const apiMocks = vi.hoisted(() => ({
  sessionEventsHistory: vi.fn(),
  getSession: vi.fn(),
  getSettings: vi.fn(),
  listApprovals: vi.fn(),
  listChanges: vi.fn(),
  listFiles: vi.fn(),
  getSessionContext: vi.fn(),
  listProjects: vi.fn(),
  listSkills: vi.fn(),
  modelProvider: vi.fn(),
  openTargets: vi.fn(),
  interrupt: vi.fn(),
  gitStatus: vi.fn(),
  gitCheckpoints: vi.fn(),
}));

const cacheMocks = vi.hoisted(() => ({
  loadEventCache: vi.fn(),
  saveEventCache: vi.fn(),
}));

vi.mock("../src/api/client.js", () => ({
  api: apiMocks,
  getInflightCount: () => 0,
  subscribeInflight: () => () => undefined,
}));
vi.mock("../src/event-projection/cache.js", () => cacheMocks);
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn() }),
  Toaster: () => null,
}));

import { SessionRuntime } from "../src/app/SessionRuntime.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** 可控的 EventSource：按 URL 记录实例，测试按类型派发帧。 */
class MockEventSource {
  static instances: MockEventSource[] = [];
  readonly listeners = new Map<string, Array<(event: MessageEvent<string>) => void>>();
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    MockEventSource.instances.push(this);
  }
  addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  closed = false;
  close(): void {
    this.closed = true;
  }
  emit(type: string, data: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data: JSON.stringify(data) } as MessageEvent<string>);
    }
  }
}

function envelope(seq: number, type: string, turnId: string, payload: JsonValue = {}): EventEnvelope<string, JsonValue> {
  return {
    schemaVersion: 1, seq, eventId: `evt-${String(seq)}`, sessionId: "s1", source: "runtime:codex-local",
    type, payload, threadRef: { runtimeId: "codex-local", runtimeKind: "codex", threadId: "t1" },
    turnRef: { threadId: "t1", turnId }, ts: 1_700_000_000_000 + seq,
  };
}

function session(): SessionDto {
  return {
    id: "s1", projectId: "p1", title: "会话一", state: "active", purpose: "general", approvalMode: "ask",
    createdAt: 1, updatedAt: 1, lastActivityAt: null, version: 1, threads: [],
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function render(element: ReactElement): Promise<HTMLDivElement> {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<TooltipProvider>{element}</TooltipProvider>));
  return container;
}

async function settle(rounds = 6): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

/** 一条用户消息（message.submitted 不带回合）。 */
function userMessage(seq: number, text: string): EventEnvelope<string, JsonValue> {
  return { ...envelope(seq, "message.submitted", "", { content: [{ type: "text", text }] }), turnRef: null };
}

/** 账本里的历史：很早的一轮（已完成）+ 最新一轮（T1 正在输出，回复还没写完）。 */
const OLD_TURN = [
  userMessage(1, "最早的一句"),
  envelope(2, "turn.started", "T0"),
  envelope(3, "item.completed", "T0", { item: { type: "agentMessage", id: "m0", text: "很早以前的回答" } }),
  envelope(4, "turn.completed", "T0", { turn: { id: "T0", status: "completed" } }),
];
const LATEST_TURN = [
  userMessage(10, "最新的一句"),
  envelope(11, "turn.started", "T1"),
  envelope(12, "item.started", "T1", { item: { type: "agentMessage", id: "m1" } }),
  // 还没写完的回复：历史接口照常带上已经输出的增量。
  envelope(13, "message.delta", "T1", { itemId: "m1", text: "正在" }),
];

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const q = (node: HTMLElement, testId: string) => node.querySelector<HTMLElement>(`[data-testid='${testId}']`);
const liveStreams = () => MockEventSource.instances.filter((instance) => instance.url.includes("/events?after="));
const loadingRow = (node: HTMLElement) =>
  [...node.querySelectorAll<HTMLElement>("[role='status']")].find((element) => element.textContent?.includes("正在加载更早的记录")) ?? null;

beforeEach(() => {
  MockEventSource.instances = [];
  cacheMocks.loadEventCache.mockReturnValue([]);
  apiMocks.sessionEventsHistory.mockResolvedValue(historyPage());
  apiMocks.getSession.mockResolvedValue(session());
  apiMocks.getSettings.mockResolvedValue({ approvalModeLocked: false });
  apiMocks.listApprovals.mockResolvedValue({ items: [] });
  apiMocks.listChanges.mockResolvedValue({ items: [], additions: 0, deletions: 0 });
  apiMocks.listFiles.mockResolvedValue({ entries: [] });
  apiMocks.getSessionContext.mockResolvedValue({ sessionId: "s1", kind: "none", contextMode: null, remoteProjectId: null, requirement: null });
  apiMocks.listProjects.mockResolvedValue({ items: [] });
  apiMocks.listSkills.mockResolvedValue({ items: [] });
  apiMocks.gitStatus.mockResolvedValue({ available: false, repo: false, branch: null, dirty: 0, autoCheckpoint: false });
  apiMocks.gitCheckpoints.mockResolvedValue({ items: [] });
  apiMocks.modelProvider.mockResolvedValue(null);
  apiMocks.openTargets.mockResolvedValue({ targets: ["open"] });
  vi.stubGlobal("EventSource", MockEventSource);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }));
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("打开会话：先显示最新，更早的记录在后台补（需求「会话打开加载优化」）", () => {
  it("第一次打开（没有缓存）：最新一轮先出现并接上实时，正在输出的回复接得上；更早的随后补上", async () => {
    const older = deferred<ReturnType<typeof historyPage>>();
    apiMocks.sessionEventsHistory.mockImplementation(async (_sessionId: string, range: { after: number; before?: number }) =>
      range.before === undefined ? { events: LATEST_TURN, through: 13, more: true, sticky: [] } : older.promise,
    );

    const node = await render(<SessionRuntime projectId="p1" sessionId="s1" />);
    await settle();

    // 最新一轮已经在屏幕上，很早的那一轮还没到；顶部提示正在加载更早的记录。
    expect(node.textContent).toContain("最新的一句");
    expect(node.textContent).toContain("正在");
    expect(node.textContent).not.toContain("最早的一句");
    expect(loadingRow(node)).not.toBeNull();
    expect(q(node, "run-status-line")?.getAttribute("data-status")).toBe("running");
    // 先取最新一页（不给 before），再从新到旧取更早的；实时从账本当时的最后一条接，不从头重放。
    expect(apiMocks.sessionEventsHistory.mock.calls.map((call) => call[1])).toEqual([
      { after: 0, limit: 400 },
      { after: 0, before: 10, limit: 400 },
    ]);
    expect(liveStreams().map((stream) => stream.url)).toEqual(["/api/v1/sessions/s1/events?after=13&locale=zh-CN"]);

    // 实时增量接在已经输出的部分后面，不缺字不重复。
    await act(async () => liveStreams()[0]!.emit("message.delta", envelope(14, "message.delta", "T1", { itemId: "m1", text: "输出结果" })));
    expect(node.textContent).toContain("正在输出结果");

    // 本地缓存只存最新的连续窗口（从 10 起）：更早的还没取回来。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(cacheMocks.saveEventCache.mock.calls.at(-1)?.slice(0, 3)).toEqual(["s1", expect.any(Array), 10]);

    // 更早的一页到了：补在前面，加载提示消失，缓存可以整段存。
    await act(async () => older.resolve({ events: OLD_TURN, through: 14, more: false }));
    await settle();
    expect(node.textContent).toContain("最早的一句");
    expect(node.textContent).toContain("很早以前的回答");
    expect(node.textContent).toContain("正在输出结果");
    expect(loadingRow(node)).toBeNull();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(cacheMocks.saveEventCache.mock.calls.at(-1)?.slice(0, 3)).toEqual(["s1", expect.any(Array), 0]);
    expect((cacheMocks.saveEventCache.mock.calls.at(-1)?.[1] as EventEnvelope<string, JsonValue>[]).map((event) => event.seq)).toEqual([
      1, 2, 3, 4, 10, 11, 12, 13, 14,
    ]);
  });

  it("再次打开（有缓存）：缓存立刻显示，先取缓存之后的新内容，再补缓存之前的", async () => {
    cacheMocks.loadEventCache.mockReturnValue([userMessage(10, "最新的一句"), envelope(11, "turn.started", "T1")]);
    const calls: Array<{ after: number; before?: number }> = [];
    apiMocks.sessionEventsHistory.mockImplementation(async (_sessionId: string, range: { after: number; before?: number }) => {
      calls.push(range);
      if (range.before === undefined) {
        return {
          events: [
            envelope(12, "item.completed", "T1", { item: { type: "agentMessage", id: "m1", text: "离开期间写完的回答" } }),
            envelope(13, "turn.completed", "T1", { turn: { id: "T1", status: "completed" } }),
          ],
          through: 13,
          more: false,
          sticky: [],
        };
      }
      return { events: OLD_TURN, through: 13, more: false };
    });

    const node = await render(<SessionRuntime projectId="p1" sessionId="s1" />);
    await settle();

    expect(calls.map((call) => [call.after, call.before])).toEqual([[11, undefined], [0, 10]]);
    expect(node.textContent).toContain("离开期间写完的回答");
    expect(node.textContent).toContain("最早的一句");
    expect(liveStreams().map((stream) => stream.url)).toEqual(["/api/v1/sessions/s1/events?after=13&locale=zh-CN"]);
    expect(loadingRow(node)).toBeNull();
    expect(q(node, "stream-history-failed")).toBeNull();
  });

  it("还在跑的回合长过一页：最新一页不含它的开始事件，靠一并带回的那条照样显示运行中", async () => {
    apiMocks.sessionEventsHistory.mockImplementation(async (_sessionId: string, range: { after: number; before?: number }) =>
      range.before === undefined
        ? {
            // 整页落在 T1 中间：没有用户消息，也没有 turn.started。
            events: [
              envelope(12, "item.started", "T1", { item: { type: "agentMessage", id: "m1" } }),
              envelope(13, "message.delta", "T1", { itemId: "m1", text: "跑了一下午还在跑" }),
            ],
            through: 13,
            more: true,
            sticky: [envelope(11, "turn.started", "T1")],
          }
        : new Promise<never>(() => undefined),
    );

    const node = await render(<SessionRuntime projectId="p1" sessionId="s1" />);
    await settle();

    expect(node.textContent).toContain("跑了一下午还在跑");
    expect(q(node, "run-status-line")?.getAttribute("data-status")).toBe("running");
    // 带回来的开始事件在缺口另一侧：不进缓存，缓存仍只存 12 起的连续窗口。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(cacheMocks.saveEventCache.mock.calls.at(-1)?.slice(0, 3)).toEqual(["s1", expect.any(Array), 12]);
  });

  it("打开时取回的那一页里有审批 / 改动事件：接上实时时再刷新一次，不等下一条相关事件", async () => {
    apiMocks.sessionEventsHistory.mockResolvedValue({
      events: [
        userMessage(10, "最新的一句"),
        envelope(11, "turn.started", "T1"),
        // 打开时那次刷新发出之后才进账本的：随历史页到达，不会再经实时入口触发。
        envelope(12, "approval.requested", "T1", {}),
        envelope(13, "file.patch-updated", "T1", {}),
      ],
      through: 13,
      more: false,
      sticky: [],
    });

    await render(<SessionRuntime projectId="p1" sessionId="s1" />);
    await settle();

    expect(apiMocks.listApprovals).toHaveBeenCalledTimes(2);
    expect(apiMocks.listChanges).toHaveBeenCalledTimes(2);
  });

  it("取回的那一页里没有审批 / 改动事件：不多刷新", async () => {
    apiMocks.sessionEventsHistory.mockResolvedValue({ events: LATEST_TURN, through: 13, more: false, sticky: [] });

    await render(<SessionRuntime projectId="p1" sessionId="s1" />);
    await settle();

    expect(apiMocks.listApprovals).toHaveBeenCalledTimes(1);
    expect(apiMocks.listChanges).toHaveBeenCalledTimes(1);
  });

  it("取最新一页的请求一直不回来（网络半通）：等过时限先接实时；还没内容时的提示不说「更早的」", async () => {
    vi.useFakeTimers();
    apiMocks.sessionEventsHistory.mockImplementation(() => new Promise<never>(() => undefined));

    const node = await render(<SessionRuntime projectId="p1" sessionId="s1" />);
    await settle();

    expect(liveStreams()).toEqual([]);
    expect(loadingRow(node)).toBeNull();
    expect(node.textContent).toContain("正在加载…");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    // 退回逐条重放：从头接实时，会话照样能用。
    expect(liveStreams().map((stream) => stream.url)).toEqual(["/api/v1/sessions/s1/events?after=0&locale=zh-CN"]);
    await act(async () => liveStreams()[0]!.emit("message.submitted", userMessage(1, "照样收得到")));
    expect(node.textContent).toContain("照样收得到");
  });

  it("历史接口不可用：退回从缓存最后一条之后逐条重放，会话照样能用；更早的记录重试后给「重试」", async () => {
    vi.useFakeTimers();
    cacheMocks.loadEventCache.mockReturnValue([userMessage(10, "最新的一句"), envelope(11, "turn.started", "T1")]);
    apiMocks.sessionEventsHistory.mockRejectedValue(new Error("offline"));

    const node = await render(<SessionRuntime projectId="p1" sessionId="s1" />);
    await settle();

    // 实时照常接上（从缓存最后一条之后），收得到新事件。
    expect(liveStreams().map((stream) => stream.url)).toEqual(["/api/v1/sessions/s1/events?after=11&locale=zh-CN"]);
    await act(async () => liveStreams()[0]!.emit("message.delta", envelope(12, "message.delta", "T1", { itemId: "m1", text: "还能收到" })));
    expect(node.textContent).toContain("还能收到");
    expect(q(node, "stream-history-failed")).toBeNull();

    // 重试 3 次（0.5 秒、2 秒、5 秒）都失败：顶部出现说明和「重试」。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_000);
    });
    expect(q(node, "stream-history-failed")?.textContent).toContain("更早的记录没加载出来");
    expect(loadingRow(node)).toBeNull();

    // 接口恢复后点「重试」：更早的补上，提示消失。
    apiMocks.sessionEventsHistory.mockResolvedValue({ events: OLD_TURN, through: 12, more: false });
    await act(async () => q(node, "stream-history-retry")?.click());
    await settle();
    expect(node.textContent).toContain("最早的一句");
    expect(q(node, "stream-history-failed")).toBeNull();
  });
});
