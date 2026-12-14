// @vitest-environment jsdom

import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import type { EventEnvelope, JsonValue, SessionDto } from "@suduo/client-contracts";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { historyPage } from "./fixtures/history-page.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { message, signedInSettings } from "./fixtures/rooms.js";

const apiMocks = vi.hoisted(() => ({
  sessionEventsHistory: vi.fn(),
  codexStatusUrl: vi.fn(() => "/api/v1/codex/status?locale=zh-CN"),
  getSession: vi.fn(),
  getSessionContext: vi.fn(),
  getSettings: vi.fn(),
  gitCheckpoints: vi.fn(),
  gitStatus: vi.fn(),
  interrupt: vi.fn(),
  listApprovals: vi.fn(),
  listChanges: vi.fn(),
  listFiles: vi.fn(),
  listProjects: vi.fn(),
  listRoomMessages: vi.fn(),
  listSkills: vi.fn(),
  modelProvider: vi.fn(),
  openTargets: vi.fn(),
  requirementsEventsUrl: vi.fn(() => "/api/v2/events?locale=zh-CN"),
  resolveShareRequest: vi.fn(),
}));

const cacheMocks = vi.hoisted(() => ({
  loadEventCache: vi.fn(),
  saveEventCache: vi.fn(),
}));

vi.mock("../src/api/client.js", () => ({
  api: apiMocks,
  ApiClientError: class ApiClientError extends Error {},
  getInflightCount: () => 0,
  subscribeInflight: () => () => undefined,
}));
vi.mock("../src/event-projection/cache.js", () => cacheMocks);
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn() }),
  Toaster: () => null,
}));

import {
  BACKGROUND_DISCONNECT_DELAY_MS,
  openVisibleEventSource,
} from "../src/api/visible-event-source.js";
import { queryKeys } from "../src/app/queries.js";
import { SessionRuntime } from "../src/app/SessionRuntime.js";
import { larkBoardKeys } from "../src/features/lark/board/queries.js";
import { requirementKeys } from "../src/features/requirements/keys.js";
import { RequirementsRealtimeProvider } from "../src/features/requirements/realtime.js";
import { messagesQuery } from "../src/features/rooms/queries.js";
import { useCodexStatus, type CodexStatusSnapshot } from "../src/features/settings/codex-status.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  closed = false;
  readonly listeners = new Map<string, Array<(event: MessageEvent<string>) => void>>();
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  removeEventListener(type: string, listener: (event: MessageEvent<string>) => void): void {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((item) => item !== listener),
    );
  }
  close(): void {
    this.closed = true;
  }
  emit(type: string, data: unknown): void {
    const raw = typeof data === "string" ? data : JSON.stringify(data);
    for (const listener of this.listeners.get(type) ?? []) {
      listener(new MessageEvent(type, { data: raw }));
    }
  }
}

let visibility: DocumentVisibilityState = "visible";

function setVisibility(next: DocumentVisibilityState): void {
  visibility = next;
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

function envelope(
  seq: number,
  type: string,
  turnId: string,
  payload: JsonValue = {},
): EventEnvelope<string, JsonValue> {
  return {
    schemaVersion: 1,
    seq,
    eventId: `evt-${String(seq)}`,
    sessionId: "s1",
    source: "runtime:codex-local",
    type,
    payload,
    threadRef: { runtimeId: "codex-local", runtimeKind: "codex", threadId: "t1" },
    turnRef: { threadId: "t1", turnId },
    ts: 1_700_000_000_000 + seq,
  };
}

function session(): SessionDto {
  return {
    id: "s1",
    projectId: "p1",
    title: "会话一",
    state: "active",
    purpose: "general",
    approvalMode: "ask",
    createdAt: 1,
    updatedAt: 1,
    lastActivityAt: null,
    version: 1,
    threads: [],
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function render(element: ReactElement): Promise<void> {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(element));
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));

  cacheMocks.loadEventCache.mockReturnValue([]);
  apiMocks.sessionEventsHistory.mockResolvedValue(historyPage());
  apiMocks.getSession.mockResolvedValue(session());
  apiMocks.getSettings.mockResolvedValue({ approvalModeLocked: false });
  apiMocks.listApprovals.mockResolvedValue({ items: [] });
  apiMocks.listChanges.mockResolvedValue({ items: [], additions: 0, deletions: 0 });
  apiMocks.listFiles.mockResolvedValue({ entries: [] });
  apiMocks.getSessionContext.mockResolvedValue({
    sessionId: "s1",
    kind: "none",
    contextMode: null,
    remoteProjectId: null,
    requirement: null,
  });
  apiMocks.listProjects.mockResolvedValue({ items: [] });
  apiMocks.listSkills.mockResolvedValue({ items: [] });
  apiMocks.gitStatus.mockResolvedValue({
    available: false,
    repo: false,
    branch: null,
    dirty: 0,
    autoCheckpoint: false,
  });
  apiMocks.gitCheckpoints.mockResolvedValue({ items: [] });
  apiMocks.modelProvider.mockResolvedValue(null);
  apiMocks.openTargets.mockResolvedValue({ targets: ["open"] });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => "visible",
  });
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("openVisibleEventSource", () => {
  it("隐藏不到 10 秒切回不关连接；隐藏满 10 秒关闭，恢复可见后按最新 URL 重建并标 reconnected", () => {
    let seq = 1;
    const connects: Array<{ url: string; reconnected: boolean }> = [];
    const onDisconnect = vi.fn();

    const handle = openVisibleEventSource({
      url: () => `/api/test?after=${String(seq)}`,
      onConnect: (source, { reconnected }) => {
        connects.push({ url: source.url, reconnected });
      },
      onDisconnect,
    });

    expect(FakeEventSource.instances).toHaveLength(1);
    expect(connects).toEqual([{ url: "/api/test?after=1", reconnected: false }]);

    // 隐藏 9 秒后回到前台：不断开、不重建。
    setVisibility("hidden");
    vi.advanceTimersByTime(BACKGROUND_DISCONNECT_DELAY_MS - 1_000);
    expect(FakeEventSource.instances[0]!.closed).toBe(false);
    setVisibility("visible");
    vi.advanceTimersByTime(5_000);
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(FakeEventSource.instances[0]!.closed).toBe(false);
    expect(onDisconnect).not.toHaveBeenCalled();

    // 再次隐藏满 10 秒：断开连接并触发 onDisconnect。
    seq = 7;
    setVisibility("hidden");
    vi.advanceTimersByTime(BACKGROUND_DISCONNECT_DELAY_MS);
    expect(FakeEventSource.instances[0]!.closed).toBe(true);
    expect(handle.current()).toBeNull();
    expect(onDisconnect).toHaveBeenCalledTimes(1);

    // 回到前台：按最新 URL 重连且 reconnected=true。
    setVisibility("visible");
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(connects).toEqual([
      { url: "/api/test?after=1", reconnected: false },
      { url: "/api/test?after=7", reconnected: true },
    ]);

    handle.close();
    expect(FakeEventSource.instances[1]!.closed).toBe(true);
    // 关闭后再次切换可见性不会重建。
    setVisibility("hidden");
    vi.advanceTimersByTime(BACKGROUND_DISCONNECT_DELAY_MS);
    setVisibility("visible");
    expect(FakeEventSource.instances).toHaveLength(2);
  });

  it("初始即在后台时不建连，切回前台后首次建连（reconnected=false）", () => {
    setVisibility("hidden");
    const flags: boolean[] = [];
    const handle = openVisibleEventSource({
      url: "/api/bg",
      onConnect: (_source, { reconnected }) => {
        flags.push(reconnected);
      },
    });
    expect(FakeEventSource.instances).toHaveLength(0);

    setVisibility("visible");
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(flags).toEqual([false]);
    handle.close();
  });
});

describe("openVisibleEventSource · beforeConnect", () => {
  it("每次建连前先等 beforeConnect 结束，再按那时的最新地址建连；失败也照样建连", async () => {
    let seq = 1;
    const phases: boolean[] = [];
    let release: (() => void) | null = null;
    let fail: ((reason: Error) => void) | null = null;
    const handle = openVisibleEventSource({
      url: () => `/api/test?after=${String(seq)}`,
      beforeConnect: ({ reconnected }) => {
        phases.push(reconnected);
        return new Promise<void>((resolve, reject) => {
          release = () => {
            seq += 10;
            resolve();
          };
          fail = reject;
        });
      },
      onConnect: () => undefined,
    });

    // 还在等：不建连。
    expect(FakeEventSource.instances).toHaveLength(0);
    release!();
    await Promise.resolve();
    await Promise.resolve();
    // 地址取的是 beforeConnect 结束之后的值（追平后的最新序号）。
    expect(FakeEventSource.instances.map((es) => es.url)).toEqual(["/api/test?after=11"]);

    // 从后台回来：再走一次，这次失败——仍然建连（由调用方决定怎么退回）。
    setVisibility("hidden");
    vi.advanceTimersByTime(BACKGROUND_DISCONNECT_DELAY_MS);
    setVisibility("visible");
    expect(phases).toEqual([false, true]);
    expect(FakeEventSource.instances).toHaveLength(1);
    fail!(new Error("offline"));
    await Promise.resolve();
    await Promise.resolve();
    expect(FakeEventSource.instances.map((es) => es.url)).toEqual(["/api/test?after=11", "/api/test?after=11"]);
    handle.close();
  });

  it("等 beforeConnect 期间转入后台或被关闭：这一次作废，不建连", async () => {
    const releases: Array<() => void> = [];
    const handle = openVisibleEventSource({
      url: "/api/test",
      beforeConnect: () =>
        new Promise<void>((resolve) => {
          releases.push(resolve);
        }),
      onConnect: () => undefined,
    });

    // 等的时候切到后台满 10 秒：回来后重新走一遍，先前那次即使结束也不建连。
    setVisibility("hidden");
    vi.advanceTimersByTime(BACKGROUND_DISCONNECT_DELAY_MS);
    releases[0]!();
    await Promise.resolve();
    await Promise.resolve();
    expect(FakeEventSource.instances).toHaveLength(0);

    setVisibility("visible");
    expect(releases).toHaveLength(2);
    handle.close();
    releases[1]!();
    await Promise.resolve();
    await Promise.resolve();
    expect(FakeEventSource.instances).toHaveLength(0);
  });
});

describe("各实时订阅在页面隐藏断开与恢复重连后的补齐", () => {
  it("RequirementsRealtimeProvider（/api/v2/events）：隐藏 10 秒断开，恢复连上后失效需求/Lark 查询并增量补拉房间", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.settings, signedInSettings);
    client.setQueryData(requirementKeys.project("p1"), { items: [] });
    client.setQueryData(larkBoardKeys.project("p1"), { items: [] });
    client.setQueryData(larkBoardKeys.activity("ext-1"), { items: [] });
    apiMocks.listRoomMessages.mockResolvedValueOnce({
      items: [message({ id: "m-1", seq: 1 }), message({ id: "m-2", seq: 2 })],
      hasMoreBefore: false,
      hasMoreAfter: false,
      lastSeq: 2,
    });

    function OpenRoom() {
      useQuery(messagesQuery(client, "room-1"));
      return null;
    }

    await render(
      <QueryClientProvider client={client}>
        <RequirementsRealtimeProvider enabled>
          <OpenRoom />
        </RequirementsRealtimeProvider>
      </QueryClientProvider>,
    );
    await flushMicrotasks();

    expect(FakeEventSource.instances).toHaveLength(1);
    const first = FakeEventSource.instances[0]!;
    expect(first.url).toContain("/api/v2/events");
    await act(async () => first.onopen?.(new Event("open")));

    // 隐藏满 10 秒：关闭连接。
    await act(async () => {
      setVisibility("hidden");
      await vi.advanceTimersByTimeAsync(BACKGROUND_DISCONNECT_DELAY_MS);
    });
    expect(first.closed).toBe(true);

    // 回到前台：重建连接，onopen 后全量失效需求/Lark 并按 after=2 增量补拉房间消息。
    apiMocks.listRoomMessages.mockResolvedValueOnce({
      items: [message({ id: "m-3", seq: 3 })],
      hasMoreBefore: false,
      hasMoreAfter: false,
      lastSeq: 3,
    });
    await act(async () => {
      setVisibility("visible");
    });
    expect(FakeEventSource.instances).toHaveLength(2);
    const second = FakeEventSource.instances[1]!;

    await act(async () => {
      second.onopen?.(new Event("open"));
      await vi.advanceTimersByTimeAsync(0);
    });
    await flushMicrotasks();

    expect(client.getQueryState(requirementKeys.project("p1"))?.isInvalidated).toBe(true);
    expect(client.getQueryState(larkBoardKeys.project("p1"))?.isInvalidated).toBe(true);
    expect(client.getQueryState(larkBoardKeys.activity("ext-1"))?.isInvalidated).toBe(true);
    expect(apiMocks.listRoomMessages).toHaveBeenLastCalledWith(
      "room-1",
      { after: 2, limit: 50 },
      expect.anything(),
    );
  });

  it("useCodexStatus（/api/v1/codex/status）：隐藏 10 秒断开，恢复后重建并接收服务端初始快照", async () => {
    let latest: CodexStatusSnapshot | null = null;
    function Reader() {
      latest = useCodexStatus();
      return null;
    }

    await render(<Reader />);
    expect(FakeEventSource.instances).toHaveLength(1);
    const first = FakeEventSource.instances[0]!;
    expect(first.url).toContain("/api/v1/codex/status");

    await act(async () => {
      first.emit("status", { entries: [{ nativeType: "configWarning", payload: { summary: "old" }, receivedAt: 1 }] });
    });
    expect(latest?.entries).toHaveLength(1);

    await act(async () => {
      setVisibility("hidden");
      await vi.advanceTimersByTimeAsync(BACKGROUND_DISCONNECT_DELAY_MS);
    });
    expect(first.closed).toBe(true);
    expect(latest?.stream).toBe("live");

    await act(async () => {
      setVisibility("visible");
    });
    expect(FakeEventSource.instances).toHaveLength(2);
    const second = FakeEventSource.instances[1]!;
    await act(async () => {
      second.emit("status", { entries: [] });
    });
    expect(latest).toEqual({ stream: "live", entries: [] });
  });

  it("SessionRuntime（文件监听 + 会话事件流）：隐藏 10 秒断开，恢复后按最新 seq 重连并刷新文件/改动/审批", async () => {
    await render(
      <TooltipProvider>
        <SessionRuntime projectId="p1" sessionId="s1" />
      </TooltipProvider>,
    );
    await flushMicrotasks();

    const firstWatcher = FakeEventSource.instances.find((es) => es.url.includes("/files/watch"));
    const firstStream = FakeEventSource.instances.find((es) => es.url.includes("/events?after="));
    expect(firstWatcher).toBeDefined();
    expect(firstStream?.url).toContain("/events?after=0");

    // 收到 seq=4 的事件后，lastSeq 推进到 4。
    await act(async () => {
      firstStream!.emit("turn.started", envelope(4, "turn.started", "T1"));
    });
    await flushMicrotasks();

    const filesCallsBefore = apiMocks.listFiles.mock.calls.length;
    const changesCallsBefore = apiMocks.listChanges.mock.calls.length;
    const approvalsCallsBefore = apiMocks.listApprovals.mock.calls.length;

    // 隐藏满 10 秒：两条连接都关闭。
    await act(async () => {
      setVisibility("hidden");
      await vi.advanceTimersByTimeAsync(BACKGROUND_DISCONNECT_DELAY_MS);
    });
    expect(firstWatcher!.closed).toBe(true);
    expect(firstStream!.closed).toBe(true);

    // 离开期间账本里多了两条（一条完整的回复、回合结束）。
    apiMocks.sessionEventsHistory.mockClear();
    apiMocks.sessionEventsHistory.mockResolvedValue(
      historyPage([
        envelope(5, "item.completed", "T1", { item: { type: "agentMessage", id: "m1", text: "离开期间写完的回答" } }),
        envelope(6, "turn.completed", "T1", { turn: { id: "T1", status: "completed" } }),
      ]),
    );

    // 回到前台：两条都重建；会话流先经历史接口一次取回 seq 4 之后的内容，再从账本最后一条（6）接实时，
    // 不把离开期间的事件逐条重放；同时触发文件、改动、审批刷新。
    await act(async () => {
      setVisibility("visible");
    });
    await flushMicrotasks();

    const watchers = FakeEventSource.instances.filter((es) => es.url.includes("/files/watch"));
    const streams = FakeEventSource.instances.filter((es) => es.url.includes("/events?after="));
    expect(watchers).toHaveLength(2);
    expect(streams).toHaveLength(2);
    expect(apiMocks.sessionEventsHistory.mock.calls[0]?.slice(0, 2)).toEqual(["s1", { after: 4, limit: 400 }]);
    expect(streams[1]!.url).toContain("/events?after=6");
    expect(container?.textContent).toContain("离开期间写完的回答");
    expect(apiMocks.listFiles.mock.calls.length).toBeGreaterThan(filesCallsBefore);
    expect(apiMocks.listChanges.mock.calls.length).toBeGreaterThan(changesCallsBefore);
    expect(apiMocks.listApprovals.mock.calls.length).toBeGreaterThan(approvalsCallsBefore);
  });
});
