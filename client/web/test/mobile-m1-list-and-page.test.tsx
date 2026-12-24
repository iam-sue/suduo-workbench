// @vitest-environment jsdom

import type * as ApiClientModule from "../src/api/client.js";
import type { SessionDto, SessionListItemDto } from "@suduo/client-contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { historyPage } from "./fixtures/history-page.js";

const apiMocks = vi.hoisted(() => ({
  listAllSessions: vi.fn(),
  listSessions: vi.fn(),
  listSessionPins: vi.fn(),
  listSessionListOrder: vi.fn(),
  listSessionMarks: vi.fn(),
  listLocalAgents: vi.fn(),
  listLocalAgentsDetected: vi.fn(),
  externalBoard: vi.fn(),
  getSession: vi.fn(),
  getSessionContext: vi.fn(),
  sessionMembers: vi.fn(),
  getSettings: vi.fn(),
  listApprovals: vi.fn(),
  decideApproval: vi.fn(),
  listChanges: vi.fn(),
  listFiles: vi.fn(),
  listProjects: vi.fn(),
  listSkills: vi.fn(),
  modelProvider: vi.fn(),
  agentSettings: vi.fn(),
  agentModels: vi.fn(),
  codexModels: vi.fn(),
  openTargets: vi.fn(),
  sessionEventsHistory: vi.fn(),
  getSessionAiRules: vi.fn(),
  listRequirements: vi.fn(),
  createRequirementsProjectSession: vi.fn(),
  sendMessage: vi.fn(),
  pinSessionListItem: vi.fn(),
  unpinSessionListItem: vi.fn(),
  updateSession: vi.fn(),
}));

vi.mock("../src/api/client.js", async () => {
  const actual = await vi.importActual<typeof ApiClientModule>("../src/api/client.js");
  return { ...actual, api: { ...actual.api, ...apiMocks } };
});

vi.mock("../src/app/project-context.js", () => ({
  rememberProjectId: vi.fn(),
  useCurrentProject: () => ({
    project: { id: "rp-1", name: "订单中心", isArchived: false },
    isLoading: false,
  }),
  useRemoteProjectName: () => (_id: string | null, fallback?: string) => fallback ?? "订单中心",
}));

vi.mock("../src/features/project-members/queries.js", () => ({
  useLeftProjectCheck: () => () => false,
}));

const launchSpy = vi.hoisted(() => vi.fn());

vi.mock("../src/app/shell/SessionLauncher.js", () => ({
  useSessionLauncher: () => ({ launch: launchSpy, launching: false }),
}));

vi.mock("../src/features/requirements/cloud-features.js", () => ({
  useCloudFeature: () => false,
  useCloudFeatureState: () => ({ enabled: false, loading: false }),
}));

import { TooltipProvider } from "@/components/ui/tooltip";
import { PageChromeProvider, useCurrentPageChrome } from "../src/app/shell/mobile/page-chrome.js";
import { SessionList } from "../src/features/sessions/SessionList.js";
import { SessionsPage } from "../src/features/sessions/SessionsPage.js";
import { LocaleBoundary } from "../src/i18n/provider.js";
import { DESKTOP_QUERY, PHONE_QUERY } from "../src/ui/layout-tier.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class MockEventSource {
  addEventListener() {}
  removeEventListener() {}
  close() {}
}

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function stubViewport(width: number, touch = width <= 767): void {
  vi.stubGlobal("matchMedia", (query: string) => ({
    media: query,
    matches:
      query === PHONE_QUERY
        ? width <= 767
        : query === DESKTOP_QUERY
          ? width >= 1280
          : query === "(hover: none) and (pointer: coarse)"
            ? touch
            : false,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => true,
  }));
}

function makeItem(id: string, title: string, extra: Partial<SessionListItemDto> = {}): SessionListItemDto {
  return {
    id,
    projectId: "p-1",
    kind: "normal",
    purpose: "general",
    title,
    state: "active",
    agentId: "claude-code",
    agent: { id: "claude-code", displayName: "Claude Code", capabilities: ["model_switch"], readOnlyCapable: true },
    approvalMode: "ask",
    model: null,
    reasoningEffort: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    lastActivityAt: 1_700_000_000_000,
    version: 1,
    threads: [],
    project: { id: "p-1", name: "订单中心", rootPath: "/repo", state: "active", remoteProjectId: "rp-1" },
    requirement: null,
    preview: { role: "assistant", text: "好的，我先看一下代码。" },
    runStatus: { running: false, pendingApprovals: 0, lastTurnOutcome: "completed" },
    ...extra,
  } as SessionListItemDto;
}

function makeSession(id: string, title: string): SessionDto {
  return {
    id,
    projectId: "p-1",
    kind: "normal",
    purpose: "general",
    title,
    state: "active",
    agentId: "claude-code",
    agent: { id: "claude-code", displayName: "Claude Code", capabilities: ["model_switch"], readOnlyCapable: true },
    approvalMode: "ask",
    model: null,
    reasoningEffort: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    lastActivityAt: 1_700_000_000_000,
    version: 1,
    threads: [],
  } as SessionDto;
}

function pointerEvent(type: string, init: { clientX: number; clientY: number; pointerId?: number; pointerType?: string }): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clientX", { value: init.clientX });
  Object.defineProperty(event, "clientY", { value: init.clientY });
  Object.defineProperty(event, "pointerId", { value: init.pointerId ?? 1 });
  Object.defineProperty(event, "pointerType", { value: init.pointerType ?? "touch" });
  Object.defineProperty(event, "button", { value: 0 });
  return event;
}

const originalEventSource = globalThis.EventSource;
const originalResizeObserver = globalThis.ResizeObserver;

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let queryClient: QueryClient | null = null;

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

beforeEach(() => {
  (globalThis as unknown as { EventSource: typeof EventSource }).EventSource = MockEventSource as unknown as typeof EventSource;
  (globalThis as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
  const item1 = makeItem("s-1", "订单导出加 CSV", {
    runStatus: { running: false, pendingApprovals: 2, lastTurnOutcome: "completed" },
  });
  const item2 = makeItem("s-2", "修复登录超时", {
    runStatus: { running: true, pendingApprovals: 0, lastTurnOutcome: null },
  });
  apiMocks.listAllSessions.mockResolvedValue({ items: [item1, item2], nextCursor: null });
  apiMocks.listSessions.mockResolvedValue({ items: [], nextCursor: null });
  apiMocks.listSessionPins.mockResolvedValue({ items: [] });
  apiMocks.listSessionListOrder.mockResolvedValue({ items: [] });
  apiMocks.listSessionMarks.mockResolvedValue({ items: [] });
  apiMocks.listLocalAgents.mockResolvedValue({
    defaultAgentId: "claude-code",
    agents: [
      {
        id: "claude-code",
        displayName: "Claude Code",
        enabled: true,
        runtimeAvailable: true,
        status: "ready",
        capabilities: ["model_switch"],
        readOnlyCapable: true,
      },
    ],
  });
  apiMocks.listLocalAgentsDetected.mockResolvedValue({ agents: [] });
  apiMocks.externalBoard.mockResolvedValue({ board: null });
  apiMocks.getSession.mockResolvedValue(makeSession("s-1", "订单导出加 CSV"));
  apiMocks.getSessionContext.mockResolvedValue({ sessionId: "s-1", kind: "none", contextMode: "tools", remoteProjectId: "rp-1", requirement: null });
  apiMocks.sessionMembers.mockResolvedValue({
    lead: {
      sessionId: "s-1",
      title: "订单导出加 CSV",
      agentId: "claude-code",
      agentName: "Claude Code",
      model: null,
      workMode: "solo",
      running: false,
      pendingApprovals: 0,
      activity: null,
      contextUsage: null,
    },
    workers: [],
    delegationCount: 0,
  });
  apiMocks.getSettings.mockResolvedValue({ approvalModeLocked: false, defaultApprovalMode: "ask" });
  apiMocks.listApprovals.mockResolvedValue({ items: [] });
  apiMocks.listChanges.mockResolvedValue({ items: [], additions: 0, deletions: 0 });
  apiMocks.listFiles.mockResolvedValue({ entries: [] });
  apiMocks.listProjects.mockResolvedValue({ items: [{ id: "p-1", name: "订单中心", rootPath: "/repo" }] });
  apiMocks.listSkills.mockResolvedValue({ items: [] });
  apiMocks.modelProvider.mockResolvedValue(null);
  apiMocks.agentSettings.mockResolvedValue({ agents: [] });
  apiMocks.agentModels.mockResolvedValue({ items: [], models: [], source: "agent" });
  apiMocks.codexModels.mockResolvedValue({ items: [], models: [], source: "agent" });
  apiMocks.openTargets.mockResolvedValue({ targets: ["open"] });
  apiMocks.sessionEventsHistory.mockResolvedValue(historyPage());
  apiMocks.getSessionAiRules.mockResolvedValue(null);
  apiMocks.listRequirements.mockResolvedValue({
    items: [{ id: "req-1", number: 12, title: "订单导出加 CSV" }],
  });
  apiMocks.createRequirementsProjectSession.mockResolvedValue(makeSession("s-new", "新会话"));
  apiMocks.sendMessage.mockResolvedValue({ clientTurnId: "t-1" });
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  queryClient?.clear();
  queryClient = null;
  (globalThis as unknown as { EventSource: typeof EventSource }).EventSource = originalEventSource;
  (globalThis as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver = originalResizeObserver;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function ChromeProbe() {
  const chrome = useCurrentPageChrome();
  const primary = chrome?.primaryAction as { onClick?: () => void } | undefined;
  return (
    <div
      data-testid="chrome-probe"
      data-hide-top-bar={chrome?.hideTopBar === true ? "true" : "false"}
      data-has-primary={chrome?.primaryAction !== undefined ? "true" : "false"}
    >
      <button type="button" data-testid="chrome-primary" onClick={() => primary?.onClick?.()} />
    </div>
  );
}

async function mountSessionsRoute(initialEntry: string, activeSession: SessionDto | null): Promise<HTMLDivElement> {
  const rootRoute = createRootRoute({
    component: () => (
      <PageChromeProvider>
        <ChromeProbe />
        <Outlet />
      </PageChromeProvider>
    ),
  });
  const sessionsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/sessions",
    component: () => <SessionsPage session={null} />,
  });
  const detailRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/sessions/$sessionId",
    component: () => <SessionsPage session={activeSession} />,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([sessionsRoute, detailRoute]),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
  });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root?.render(
      <QueryClientProvider client={queryClient!}>
        <LocaleBoundary>
          <TooltipProvider>
            <RouterProvider router={router} />
          </TooltipProvider>
        </LocaleBoundary>
      </QueryClientProvider>,
    );
  });
  await flush();
  return container;
}

describe("M1a 手机端会话页拆分与列表交互", () => {
  it("手机档按路由二选一：/sessions 只显示全宽列表，/sessions/:id 只显示会话页并隐藏全局顶栏", async () => {
    stubViewport(393, true);
    const listRoot = await mountSessionsRoute("/sessions", null);
    expect(listRoot.querySelector('[data-testid="mobile-sessions-list-page"]')).not.toBeNull();
    expect(listRoot.querySelector('[data-testid="sessions-rail"]')).not.toBeNull();
    expect(listRoot.querySelector('[data-testid="session-runtime"]')).toBeNull();
    expect(listRoot.querySelector('[data-testid="chrome-probe"]')?.getAttribute("data-hide-top-bar")).toBe("false");
    expect(listRoot.querySelector('[data-testid="chrome-probe"]')?.getAttribute("data-has-primary")).toBe("true");

    await act(async () => root?.unmount());
    listRoot.remove();

    const detailRoot = await mountSessionsRoute("/sessions/s-1", makeSession("s-1", "订单导出加 CSV"));
    expect(detailRoot.querySelector('[data-testid="mobile-session-detail-page"]')).not.toBeNull();
    expect(detailRoot.querySelector('[data-testid="session-runtime"]')).not.toBeNull();
    expect(detailRoot.querySelector('[data-testid="sessions-rail"]')).toBeNull();
    expect(detailRoot.querySelector('[data-testid="mobile-session-header"]')).not.toBeNull();
    expect(detailRoot.querySelector('[data-testid="chrome-probe"]')?.getAttribute("data-hide-top-bar")).toBe("true");

    // 点击检查面板按钮把 URL 切到 ?panel=changes（与 M1b URL 契约对齐）
    window.history.replaceState({}, "", "/sessions/s-1");
    const inspectorBtn = detailRoot.querySelector<HTMLButtonElement>('[data-testid="mobile-session-inspector"]')!;
    act(() => inspectorBtn.click());
    expect(window.location.search).toContain("panel=changes");
  });

  it("长 Lark 审批卡与消息流分别滚动，下一张从头显示", async () => {
    stubViewport(393, true);
    const approvals = [1, 2].map((id) => ({
      id: `ap-${id}`,
      kind: "other",
      status: "pending",
      requestedAt: id,
      request: {
        toolCall: {
          tool: "lark_record_update",
          risk: "write",
          larkChange: {
            operation: "update",
            fields: [{ name: "进展", current: null, next: "分批发布的检查记录\n".repeat(50) }],
          },
        },
      },
    }));
    apiMocks.listApprovals.mockResolvedValue({ items: approvals });
    const host = await mountSessionsRoute("/sessions/s-1", makeSession("s-1", "审批"));
    const currentCard = () => host.querySelector<HTMLElement>('[data-testid="approval-card"]')!;
    const first = currentCard();
    expect(first.parentElement?.className).toContain("max-h-");
    // 横屏已有长草稿时底栏还能滚动，卡片不会被压到零高。
    expect(first.parentElement?.classList.contains("overflow-y-auto")).toBe(true);
    expect(first.className).toContain("min-h-28");
    expect(first.classList.contains("overflow-y-auto")).toBe(true);
    expect(first.querySelector('[data-testid="lark-change-row"] .overflow-auto')).toBeNull();
    expect(first.querySelector('[data-testid="lark-change-row"]')?.textContent).toContain("分批发布");
    first.scrollTop = 500;

    // 等待写操作确认按钮解除防误触保护。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 450));
    });
    apiMocks.listApprovals.mockResolvedValue({ items: approvals.slice(1) });
    await act(async () => first.querySelector<HTMLButtonElement>('[data-testid="approval-decline"]')!.click());
    expect(apiMocks.decideApproval).toHaveBeenCalledWith("ap-1", "decline", "decline");
    expect(currentCard().scrollTop).toBe(0);
  });

  it("电脑档保持双栏布局与原 SessionHeader 不变", async () => {
    stubViewport(1440, false);
    const desktopRoot = await mountSessionsRoute("/sessions/s-1", makeSession("s-1", "订单导出加 CSV"));
    expect(desktopRoot.querySelector('[data-testid="sessions-rail"]')).not.toBeNull();
    expect(desktopRoot.querySelector('[data-testid="session-runtime"]')).not.toBeNull();
    expect(desktopRoot.querySelector('[data-testid="mobile-session-header"]')).toBeNull();
    expect(desktopRoot.querySelector('[data-testid="session-search"]')).not.toBeNull();
  });

  it("手机档会话列表支持横向状态筛选标签、长按 500ms 打开操作面板", async () => {
    vi.useFakeTimers();
    stubViewport(393, true);
    const onFilterChange = vi.fn();
    const items = [
      makeItem("s-1", "订单导出加 CSV", {
        runStatus: { running: false, pendingApprovals: 2, lastTurnOutcome: "completed" },
      }),
      makeItem("s-2", "修复登录超时", {
        runStatus: { running: true, pendingApprovals: 0, lastTurnOutcome: null },
      }),
    ];

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    await act(async () => {
      root?.render(
        <QueryClientProvider client={queryClient!}>
          <LocaleBoundary>
            <SessionList
              items={items}
              loading={false}
              error={null}
              hasMore={false}
              loadingMore={false}
              activeSessionId={null}
              live={null}
              filter="all"
              keyword=""
              canCreate
              createDisabledReason=""
              pins={[]}
              onPin={vi.fn()}
              onUnpin={vi.fn()}
              onFilterChange={onFilterChange}
              onKeywordChange={vi.fn()}
              onLoadMore={vi.fn()}
              onOpen={vi.fn()}
              onCreate={vi.fn()}
              onRename={vi.fn()}
              onArchive={vi.fn()}
              onDelete={vi.fn()}
            />
          </LocaleBoundary>
        </QueryClientProvider>,
      );
    });

    // 状态筛选胶囊横向条
    const filters = container.querySelector('[data-testid="mobile-session-filters"]');
    expect(filters).not.toBeNull();
    const pills = container.querySelectorAll<HTMLButtonElement>('[data-testid="mobile-session-filter-pill"]');
    expect(pills.length).toBeGreaterThanOrEqual(4);
    const needsMePill = [...pills].find((btn) => btn.getAttribute("data-session-filter") === "needs-me");
    expect(needsMePill).toBeDefined();
    act(() => needsMePill!.click());
    expect(onFilterChange).toHaveBeenCalledWith("needs-me");

    // 常显行尾「…」按钮
    expect(container.querySelectorAll('[data-testid="mobile-session-row-more"]').length).toBe(2);

    // 长按 500ms 打开同一 AdaptiveMenu 底部面板
    const firstContent = container.querySelector<HTMLElement>('[data-session-id="s-1"] [data-testid="session-swipe-content"]')!;
    act(() => {
      firstContent.dispatchEvent(pointerEvent("pointerdown", { clientX: 120, clientY: 100 }));
    });
    act(() => {
      vi.advanceTimersByTime(520);
    });
    const sheet = document.body.querySelector('[data-slot="adaptive-menu-sheet"]');
    expect(sheet).not.toBeNull();
    expect(sheet?.textContent).toContain("订单导出加 CSV");
    expect(sheet?.textContent).toContain("归档");
  });

  it("手机档左滑超过 64px 露出置顶/归档，不足 64px 回弹，纵向滑动不误触，同一时间只开一行", async () => {
    stubViewport(393, true);
    const onPin = vi.fn();
    const onArchive = vi.fn();
    const items = [
      makeItem("s-1", "订单导出加 CSV"),
      makeItem("s-2", "修复登录超时"),
    ];

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    await act(async () => {
      root?.render(
        <QueryClientProvider client={queryClient!}>
          <LocaleBoundary>
            <SessionList
              items={items}
              loading={false}
              error={null}
              hasMore={false}
              loadingMore={false}
              activeSessionId={null}
              live={null}
              filter="all"
              keyword=""
              canCreate
              createDisabledReason=""
              pins={[]}
              onPin={onPin}
              onUnpin={vi.fn()}
              onFilterChange={vi.fn()}
              onKeywordChange={vi.fn()}
              onLoadMore={vi.fn()}
              onOpen={vi.fn()}
              onCreate={vi.fn()}
              onRename={vi.fn()}
              onArchive={onArchive}
              onDelete={vi.fn()}
            />
          </LocaleBoundary>
        </QueryClientProvider>,
      );
    });

    const row1 = container.querySelector<HTMLElement>('[data-session-id="s-1"]')!;
    const content1 = row1.querySelector<HTMLElement>('[data-testid="session-swipe-content"]')!;
    const row2 = container.querySelector<HTMLElement>('[data-session-id="s-2"]')!;
    const content2 = row2.querySelector<HTMLElement>('[data-testid="session-swipe-content"]')!;

    // 1. 左滑 40px（< 64px）松手回弹
    act(() => {
      content1.dispatchEvent(pointerEvent("pointerdown", { clientX: 200, clientY: 100 }));
      content1.dispatchEvent(pointerEvent("pointermove", { clientX: 160, clientY: 102 }));
      content1.dispatchEvent(pointerEvent("pointerup", { clientX: 160, clientY: 102 }));
    });
    expect(row1.getAttribute("data-swipe-open")).toBe("false");

    // 2. 纵向滚动（dy=80, dx=-20）不误触发左滑
    act(() => {
      content1.dispatchEvent(pointerEvent("pointerdown", { clientX: 200, clientY: 100 }));
      content1.dispatchEvent(pointerEvent("pointermove", { clientX: 180, clientY: 180 }));
      content1.dispatchEvent(pointerEvent("pointerup", { clientX: 180, clientY: 180 }));
    });
    expect(row1.getAttribute("data-swipe-open")).toBe("false");

    // 3. 左滑 90px（>= 64px）松手吸附展开
    act(() => {
      content1.dispatchEvent(pointerEvent("pointerdown", { clientX: 240, clientY: 100 }));
      content1.dispatchEvent(pointerEvent("pointermove", { clientX: 150, clientY: 101 }));
      content1.dispatchEvent(pointerEvent("pointerup", { clientX: 150, clientY: 101 }));
    });
    expect(row1.getAttribute("data-swipe-open")).toBe("true");

    // 4. 滑开第二行时，第一行自动收起（同一时间只开一行）
    act(() => {
      content2.dispatchEvent(pointerEvent("pointerdown", { clientX: 240, clientY: 200 }));
      content2.dispatchEvent(pointerEvent("pointermove", { clientX: 150, clientY: 200 }));
      content2.dispatchEvent(pointerEvent("pointerup", { clientX: 150, clientY: 200 }));
    });
    expect(row2.getAttribute("data-swipe-open")).toBe("true");
    expect(row1.getAttribute("data-swipe-open")).toBe("false");

    // 5. 点第二行的「置顶」快捷按钮触发回调并收起
    const pinBtn = row2.querySelector<HTMLButtonElement>('[data-testid="session-swipe-pin"]')!;
    act(() => pinBtn.click());
    expect(onPin).toHaveBeenCalledWith("session", "s-2");
    expect(row2.getAttribute("data-swipe-open")).toBe("false");
  });

  it("手机顶栏「＋」走与电脑相同的开工流程（含选目录、并行试做、默认分工）", async () => {
    stubViewport(393, true);
    const listRoot = await mountSessionsRoute("/sessions", null);
    const primary = listRoot.querySelector<HTMLButtonElement>('[data-testid="chrome-primary"]')!;
    act(() => primary.click());
    expect(launchSpy).toHaveBeenCalledWith(expect.objectContaining({ kind: "project" }));
  });
});
