// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import type { SessionDto, SessionListItemDto, SessionMembersDto } from "@suduo/client-contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { historyPage } from "./fixtures/history-page.js";

const apiMocks = vi.hoisted(() => ({
  listAllSessions: vi.fn(),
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
  listChanges: vi.fn(),
  listFiles: vi.fn(),
  listProjects: vi.fn(),
  listSkills: vi.fn(),
  modelProvider: vi.fn(),
  agentSettings: vi.fn(),
  openTargets: vi.fn(),
  sessionEventsHistory: vi.fn(),
  getSessionAiRules: vi.fn(),
}));

const cacheMocks = vi.hoisted(() => ({
  loadEventCache: vi.fn(() => []),
  saveEventCache: vi.fn(),
}));

vi.mock("../src/api/client.js", () => ({
  api: apiMocks,
  getInflightCount: () => 0,
  subscribeInflight: () => () => undefined,
  ApiClientError: class ApiClientError extends Error {},
}));
vi.mock("../src/event-projection/cache.js", () => cacheMocks);
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn() }),
  Toaster: () => null,
}));
vi.mock("../src/app/project-context.js", () => ({
  rememberProjectId: vi.fn(),
  useCurrentProject: () => ({
    project: { id: "rp-1", name: "SuDuo", isArchived: false },
    isLoading: false,
  }),
  useRemoteProjectName: () => (_id: string | null | undefined, fallback?: string) => fallback ?? "SuDuo",
}));
vi.mock("../src/features/project-members/queries.js", () => ({
  useLeftProjectCheck: () => () => false,
}));
vi.mock("../src/app/shell/SessionLauncher.js", () => ({
  useSessionLauncher: () => ({ launch: vi.fn() }),
}));
vi.mock("../src/features/lark/board/queries.js", () => ({
  useBoardSource: () => ({ available: false }),
}));

const { SessionsPage } = await import("../src/features/sessions/SessionsPage.js");
const { resetMembersPanelViewState } = await import("../src/features/collab/MembersPanel.js");
const { TooltipProvider } = await import("@/components/ui/tooltip");
const { applyLocalePreference } = await import("../src/i18n/locale.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class MockEventSource {
  onerror: (() => void) | null = null;
  addEventListener(): void {}
  close(): void {}
}

class MockResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const leadSession: SessionDto = {
  id: "lead-1",
  projectId: "p-1",
  title: "主理任务",
  state: "active",
  kind: "normal",
  purpose: "general",
  approvalMode: "auto",
  agentId: "claude-code",
  workMode: "lead",
  workerAgentIds: ["codex"],
  createdAt: 1,
  updatedAt: 1,
  lastActivityAt: null,
  version: 1,
  threads: [],
};

const listItem: SessionListItemDto = {
  id: "lead-1",
  projectId: "p-1",
  title: "主理任务",
  state: "active",
  kind: "normal",
  purpose: "general",
  approvalMode: "auto",
  agentId: "claude-code",
  workMode: "lead",
  workerAgentIds: ["codex"],
  createdAt: Date.now() - 60_000,
  updatedAt: Date.now() - 10_000,
  lastActivityAt: Date.now() - 10_000,
  version: 1,
  threads: [],
  project: { id: "p-1", name: "SuDuo", rootPath: "/repo", state: "active", remoteProjectId: "rp-1" },
  requirement: null,
  preview: null,
  runStatus: { running: false, pendingApprovals: 0, lastTurnOutcome: null },
} as SessionListItemDto;

const membersData: SessionMembersDto = {
  lead: {
    sessionId: "lead-1",
    title: "主理任务",
    agentId: "claude-code",
    agentName: "Claude Code",
    model: "Opus 5.5",
    workMode: "lead",
    running: false,
    pendingApprovals: 0,
    activity: null,
    contextUsage: null,
  },
  workers: [
    {
      agentId: "codex",
      agentName: "Codex",
      modelKey: "gpt-6-sol",
      tasks: [],
    },
  ],
  delegationCount: 0,
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let queryClient: QueryClient | null = null;

const originalEventSource = globalThis.EventSource;
const originalResizeObserver = globalThis.ResizeObserver;

async function settle(ticks = 8): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

beforeEach(() => {
  applyLocalePreference("zh-CN");
  (globalThis as unknown as { EventSource: typeof EventSource }).EventSource = MockEventSource as unknown as typeof EventSource;
  (globalThis as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
  vi.stubGlobal("matchMedia", (query: string) => ({
    media: query,
    matches: query !== "(max-width: 767px)",
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));

  apiMocks.listAllSessions.mockResolvedValue({ items: [listItem], nextCursor: null });
  apiMocks.listSessionPins.mockResolvedValue({ items: [] });
  apiMocks.listSessionListOrder.mockResolvedValue({ items: [] });
  apiMocks.listSessionMarks.mockResolvedValue({ items: [] });
  apiMocks.listLocalAgents.mockResolvedValue({ agents: [] });
  apiMocks.listLocalAgentsDetected.mockResolvedValue({ agents: [] });
  apiMocks.externalBoard.mockResolvedValue({ board: null });
  apiMocks.getSession.mockResolvedValue(leadSession);
  apiMocks.getSessionContext.mockResolvedValue({ sessionId: "lead-1", kind: "none", contextMode: "tools", remoteProjectId: "rp-1", requirement: null });
  apiMocks.sessionMembers.mockResolvedValue(membersData);
  apiMocks.getSettings.mockResolvedValue({ approvalModeLocked: false });
  apiMocks.listApprovals.mockResolvedValue({ items: [] });
  apiMocks.listChanges.mockResolvedValue({ items: [], additions: 0, deletions: 0 });
  apiMocks.listFiles.mockResolvedValue({ entries: [] });
  apiMocks.listProjects.mockResolvedValue({ items: [{ id: "p-1", name: "SuDuo", rootPath: "/repo" }] });
  apiMocks.listSkills.mockResolvedValue({ items: [] });
  apiMocks.modelProvider.mockResolvedValue(null);
  apiMocks.agentSettings.mockResolvedValue(null);
  apiMocks.openTargets.mockResolvedValue({ targets: ["open"] });
  apiMocks.sessionEventsHistory.mockResolvedValue(historyPage());
  apiMocks.getSessionAiRules.mockResolvedValue(null);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  queryClient?.clear();
  queryClient = null;
  resetMembersPanelViewState();
  applyLocalePreference("zh-CN");
  (globalThis as unknown as { EventSource: typeof EventSource }).EventSource = originalEventSource;
  (globalThis as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver = originalResizeObserver;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("SessionsPage 空闲成员视图参数保留（问题 9）", () => {
  it("停在 ?member=codex 时切换来源与筛选，保留地址中的 member 且输入框保持禁用；点回到总对话才清掉 member", async () => {
    const rootRoute = createRootRoute({ component: () => <Outlet /> });
    const sessionsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/sessions",
      component: () => <SessionsPage session={null} />,
    });
    const sessionDetailRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/sessions/$sessionId",
      component: () => <SessionsPage session={leadSession} />,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([sessionsRoute, sessionDetailRoute]),
      history: createMemoryHistory({ initialEntries: ["/sessions/lead-1?member=codex"] }),
    });

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    await act(async () => {
      root?.render(
        <QueryClientProvider client={queryClient!}>
          <TooltipProvider>
            <RouterProvider router={router} />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await settle();

    // 初始停在 member=codex 空状态
    expect(container.querySelector('[data-testid="member-empty-state"]')).not.toBeNull();
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="message-input"]')?.disabled).toBe(true);
    expect((router.state.location.search as { member?: string }).member).toBe("codex");

    // 切换左侧来源（「普通会话」）
    const sourceControl = container.querySelector('[data-testid="session-list-source"]');
    const generalButton = [...(sourceControl?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((btn) =>
      btn.textContent?.includes("普通会话"),
    );
    expect(generalButton).toBeDefined();
    await act(async () => generalButton!.click());
    await settle();

    expect(router.state.location.search).toMatchObject({ source: "general", member: "codex" });
    expect(container.querySelector('[data-testid="member-empty-state"]')).not.toBeNull();
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="message-input"]')?.disabled).toBe(true);

    // 切换左侧筛选（「运行中」）
    const runningButton = [...container.querySelectorAll<HTMLButtonElement>('[data-testid="sessions-rail"] button')].find((btn) =>
      btn.textContent?.includes("运行中"),
    );
    expect(runningButton).toBeDefined();
    await act(async () => runningButton!.click());
    await settle();

    expect(router.state.location.search).toMatchObject({ filter: "running", source: "general", member: "codex" });
    expect(container.querySelector('[data-testid="member-empty-state"]')).not.toBeNull();
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="message-input"]')?.disabled).toBe(true);

    // 点击「回到总对话」后清掉 member，保留 filter/source，输入框恢复可用
    const backLink = container.querySelector<HTMLAnchorElement>('[data-testid="member-empty-back"]');
    expect(backLink).not.toBeNull();
    await act(async () => backLink!.click());
    await settle();

    const finalSearch = router.state.location.search as { filter?: string; source?: string; member?: string };
    expect(finalSearch.filter).toBe("running");
    expect(finalSearch.source).toBe("general");
    expect(finalSearch.member).toBeUndefined();
    expect(container.querySelector('[data-testid="member-empty-state"]')).toBeNull();
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="message-input"]')?.disabled).toBe(false);
  });
});
