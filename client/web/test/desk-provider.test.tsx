// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AttentionResponse, DeskItemDto, DeskState, ListDeskResponse } from "@suduo/client-contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attentionQuery } from "../src/features/attention/queries.js";
import { NOTIFY_BADGE_KEY, writeNotifySwitch } from "../src/features/settings/notify-preference.js";

const apiMocks = vi.hoisted(() => ({
  desk: vi.fn(),
  attention: vi.fn(),
}));

const badgeMocks = vi.hoisted(() => ({
  syncAppBadge: vi.fn(),
  setBadgeCount: vi.fn(),
  useDesktopBridge: true,
}));

vi.mock("../src/api/client.js", () => ({
  api: apiMocks,
}));

vi.mock("../src/app/push.js", () => ({
  syncAppBadge: badgeMocks.syncAppBadge,
}));

vi.mock("../src/desktop/bridge.js", () => ({
  desktopBridge: () => (badgeMocks.useDesktopBridge ? { setBadgeCount: badgeMocks.setBadgeCount } : undefined),
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
}));

const streamMocks = vi.hoisted(() => ({
  onFrame: null as ((frame: unknown) => void) | null,
}));

vi.mock("../src/features/desk/stream.js", () => ({
  deskStreamState: () => "live",
  subscribeDeskState: () => () => undefined,
  subscribeDeskFrames: (listener: (frame: unknown) => void) => {
    streamMocks.onFrame = listener;
    return () => {
      streamMocks.onFrame = null;
    };
  },
}));

const { DeskProvider, deskKeys } = await import("../src/features/desk/DeskProvider.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeItem(id: string, state: DeskState): DeskItemDto {
  return {
    session: {
      id,
      projectId: "p1",
      title: id,
      state: "active",
      purpose: "general",
      approvalMode: "ask",
      model: null,
      reasoningEffort: null,
      agentId: "codex",
      agent: { id: "codex", displayName: "Codex" },
      createdAt: 1_000,
      updatedAt: 2_000,
      lastActivityAt: 2_000,
      version: 1,
      threads: [],
      project: { id: "p1", name: "P", rootPath: "/code", state: "active", remoteProjectId: "rp1" },
      requirement: null,
      preview: null,
      runStatus: { running: state === "running", pendingApprovals: 0, lastTurnOutcome: null },
      readState: { unread: state === "unread", finishedAt: 2_000, outcome: "completed" },
    } as DeskItemDto["session"],
    treeRunning: state === "running",
    treeRunningSince: state === "running" ? 2_000 : null,
    needs: [],
    mark: { mark: state === "active" || state === "parked" || state === "done" ? state : null, noteFirstLine: null, noteHasMore: false },
    state,
    stateSource: "system",
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let client: QueryClient;

beforeEach(() => {
  window.localStorage.clear();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  apiMocks.desk.mockReset();
  apiMocks.attention.mockReset();
  badgeMocks.syncAppBadge.mockReset();
  badgeMocks.setBadgeCount.mockReset();
  badgeMocks.useDesktopBridge = true;
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  window.localStorage.clear();
});

describe("DeskProvider 应用图标角标（D）", () => {
  it("角标 = 需要我列 + 完成没看列 + 非会话需要我项；手动改走的卡片不被 attention 计入", async () => {
    const deskData: ListDeskResponse = {
      items: [
        makeItem("s-need", "needs_me"),
        makeItem("s-unread", "unread"),
        // 手动搁置的卡片，即使 attention 里仍有它的 failed_turn 也不再计入角标。
        makeItem("s-parked", "parked"),
      ],
    };
    const attentionData: AttentionResponse = {
      count: 4,
      items: [
        { id: "ap:1", kind: "approval", title: "t", summary: "s", url: "/sessions/s-need", createdAt: 1, sessionId: "s-need", directAction: "approve" },
        { id: "ft:1", kind: "failed_turn", title: "t", summary: "s", url: "/sessions/s-parked", createdAt: 2, sessionId: "s-parked", directAction: null },
        { id: "rm:1", kind: "room_mention", title: "t", summary: "s", url: "/rooms/r1", createdAt: 3, roomId: "r1", directAction: null },
        { id: "cp:1", kind: "change_proposal", title: "t", summary: "s", url: "/proposals/p1", createdAt: 4, directAction: null },
      ],
    };
    apiMocks.desk.mockResolvedValue(deskData);
    apiMocks.attention.mockResolvedValue(attentionData);
    client.setQueryData<ListDeskResponse>(deskKeys.all, deskData);
    client.setQueryData<AttentionResponse>(attentionQuery.queryKey, attentionData);

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <QueryClientProvider client={client}>
          <DeskProvider />
        </QueryClientProvider>,
      );
    });

    // 1 (needs_me) + 1 (unread) + 2 (room_mention + change_proposal) = 4；不是 attention.count(4) + unread(1) = 5。
    expect(badgeMocks.setBadgeCount).toHaveBeenLastCalledWith(4);

    // 手动把 s-need 也改走成 parked（看板流推来 desk.item）→ 角标立刻降到 3。
    await act(async () => {
      streamMocks.onFrame?.({ type: "desk.item", item: makeItem("s-need", "parked") });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(badgeMocks.setBadgeCount).toHaveBeenLastCalledWith(3);
  });

  it("关闭角标开关时同步为 0（浏览器端走 syncAppBadge）", async () => {
    badgeMocks.useDesktopBridge = false;
    writeNotifySwitch(NOTIFY_BADGE_KEY, false);
    const deskData: ListDeskResponse = { items: [makeItem("s-need", "needs_me")] };
    const attentionData: AttentionResponse = {
      count: 1,
      items: [{ id: "rm:1", kind: "room_mention", title: "t", summary: "s", url: "/rooms/r1", createdAt: 1, roomId: "r1", directAction: null }],
    };
    apiMocks.desk.mockResolvedValue(deskData);
    apiMocks.attention.mockResolvedValue(attentionData);
    client.setQueryData<ListDeskResponse>(deskKeys.all, deskData);
    client.setQueryData<AttentionResponse>(attentionQuery.queryKey, attentionData);

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <QueryClientProvider client={client}>
          <DeskProvider />
        </QueryClientProvider>,
      );
    });

    expect(badgeMocks.syncAppBadge).toHaveBeenLastCalledWith(0);
  });
});
