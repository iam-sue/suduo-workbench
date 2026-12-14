// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RequirementsProjectDto } from "../src/api/client.js";

const apiMocks = vi.hoisted(() => ({
  getPlaybookInfo: vi.fn(),
  listLocalAgents: vi.fn(),
  listProjectMemberActivity: vi.fn(),
  listProjectMembers: vi.fn(),
  listRequirementsMappings: vi.fn(),
  listRequirementsProjects: vi.fn(),
  requirementsHealth: vi.fn(),
  requirementsSettings: vi.fn(),
  runDoctor: vi.fn(),
  saveRequirementsMapping: vi.fn(),
  testRequirementsSettings: vi.fn(),
}));

vi.mock("../src/api/client.js", () => ({ api: apiMocks }));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn() }),
  Toaster: () => null,
}));

import { ProjectSettingsDialog } from "../src/app/shell/ProjectSettingsDialog.js";
import { SetupPage, validateSetupSearch } from "../src/app/pages/SetupPage.js";
import { applyLocalePreference } from "../src/i18n/locale.js";
import { DESKTOP_QUERY, PHONE_QUERY } from "../src/ui/layout-tier.js";
import { settle } from "./settings-harness.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function stubViewport(width: number): void {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches:
      query === PHONE_QUERY
        ? width <= 767
        : query === DESKTOP_QUERY
          ? width >= 1280
          : false,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
}

function makeProject(myRole: "admin" | "member"): RequirementsProjectDto {
  return {
    id: "proj-1",
    name: "订单中心",
    isArchived: false,
    version: 1,
    playbook: "light",
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    createdBy: { id: "u1", displayName: "小苏" },
    updatedBy: { id: "u1", displayName: "小苏" },
    myRole,
  };
}

async function mountProjectSettings(project: RequirementsProjectDto) {
  const rootRoute = createRootRoute({
    component: () => (
      <ProjectSettingsDialog project={project} open onOpenChange={() => undefined} />
    ),
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const container = document.createElement("div");
  document.body.append(container);
  const root: Root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
  });
  await settle();
  return {
    container,
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
      queryClient.clear();
    },
  };
}

async function mountSetup(path: string) {
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const routeTree = rootRoute.addChildren([
    createRoute({
      getParentRoute: () => rootRoute,
      path: "/setup",
      validateSearch: validateSetupSearch,
      component: SetupPage,
    }),
    createRoute({
      getParentRoute: () => rootRoute,
      path: "/my",
      component: () => <div data-testid="my-stub" />,
    }),
    createRoute({
      getParentRoute: () => rootRoute,
      path: "/settings/$section",
      component: () => <div data-testid="settings-stub" />,
    }),
  ]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const container = document.createElement("div");
  document.body.append(container);
  const root: Root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
  });
  await settle();
  return {
    container,
    router,
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
      queryClient.clear();
    },
  };
}

describe("M4b 手机端项目设置与首启向导", () => {
  beforeEach(() => {
    applyLocalePreference("zh-CN");
    window.localStorage.clear();
    apiMocks.requirementsSettings.mockResolvedValue({
      configured: true,
      baseUrl: "https://requirements.example.com",
      session: { user: { id: "u1", loginName: "sue", displayName: "小苏" }, expiresAt: "2026-12-31T00:00:00.000Z" },
      mappingCount: 0,
    });
    apiMocks.requirementsHealth.mockResolvedValue({ status: "ok", features: ["external_board_v1", "ai_collab_v1", "ops_accounts_v1"] });
    apiMocks.testRequirementsSettings.mockResolvedValue({
      baseUrl: "https://requirements.example.com",
      reachable: true,
      message: "ok",
      version: "0.19.0",
      features: ["external_board_v1", "ai_collab_v1", "ops_accounts_v1", "project_invitations_v1"],
    });
    apiMocks.listRequirementsMappings.mockResolvedValue({ items: [] });
    apiMocks.listRequirementsProjects.mockResolvedValue({ items: [makeProject("admin")] });
    apiMocks.listProjectMembers.mockResolvedValue({
      items: [
        {
          userId: "u1",
          loginName: "sue",
          displayName: "小苏",
          role: "admin",
          addedAt: "2026-10-01T00:00:00.000Z",
          addedBy: null,
        },
      ],
    });
    apiMocks.listProjectMemberActivity.mockResolvedValue({ items: [] });
    apiMocks.getPlaybookInfo.mockResolvedValue({ rules: [], skills: [] });
    apiMocks.listLocalAgents.mockResolvedValue({ defaultAgentId: "codex", agents: [] });
    apiMocks.runDoctor.mockResolvedValue({ checks: [] });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    document.body.innerHTML = "";
  });

  it("项目设置手机档为全屏两级导航：页签列表 → 内容页 → 返回列表，且非管理员置灰说明照旧", async () => {
    stubViewport(393);
    const app = await mountProjectSettings(makeProject("member"));
    try {
      const dialog = document.querySelector('[data-testid="project-settings-dialog"]');
      expect(dialog).not.toBeNull();
      expect(dialog?.getAttribute("data-sheet-size")).toBe("full");

      // 第一级：页签列表
      const list = document.querySelector('[data-testid="project-settings-mobile-list"]');
      expect(list).not.toBeNull();
      const generalItem = list?.querySelector<HTMLButtonElement>('[data-testid="project-settings-tab"][data-tab="general"]');
      expect(generalItem).not.toBeNull();

      // 点进「常规」内容页：非管理员改名与归档置灰且显示原因
      await act(async () => {
        generalItem?.click();
      });
      await settle(4);
      const panel = document.querySelector('[data-testid="project-settings-panel"][data-tab="general"]');
      expect(panel).not.toBeNull();
      expect(panel?.querySelector<HTMLInputElement>('[data-testid="project-settings-name"]')?.disabled).toBe(true);
      expect(panel?.querySelector<HTMLButtonElement>('[data-testid="project-settings-archive"]')?.disabled).toBe(true);
      expect(panel?.querySelector('[data-testid="project-settings-admin-only"]')?.textContent).toContain("只有项目管理员可以修改");

      // 点顶部「‹ 返回」回到页签列表
      const backBtn = document.querySelector<HTMLButtonElement>('[data-testid="project-settings-mobile-back"]');
      expect(backBtn).not.toBeNull();
      await act(async () => {
        backBtn?.click();
      });
      await settle(4);
      expect(document.querySelector('[data-testid="project-settings-mobile-list"]')).not.toBeNull();
      expect(document.querySelector('[data-testid="project-settings-panel"]')).toBeNull();

      // 点进「成员」页签再返回
      const membersItem = document.querySelector<HTMLButtonElement>('[data-testid="project-settings-tab"][data-tab="members"]');
      await act(async () => {
        membersItem?.click();
      });
      await settle(6);
      expect(document.querySelector('[data-testid="project-settings-panel"][data-tab="members"]')).not.toBeNull();
      expect(document.querySelector('[data-testid="project-members-tab"]')).not.toBeNull();
    } finally {
      await app.unmount();
    }
  });

  it("项目设置电脑档保持原 Tabs 对话框不变", async () => {
    stubViewport(1440);
    const app = await mountProjectSettings(makeProject("admin"));
    try {
      expect(document.querySelector('[data-testid="project-settings-dialog"]')).not.toBeNull();
      expect(document.querySelector('[data-testid="project-settings-mobile-list"]')).toBeNull();
      expect(document.querySelector('[role="tablist"]')).not.toBeNull();
      expect(document.querySelector('[data-testid="project-settings-panel"][data-tab="general"]')).not.toBeNull();
    } finally {
      await app.unmount();
    }
  });

  it("首启向导关联代码目录步骤在手机档展示提示并可跳过直达完成页", async () => {
    stubViewport(393);
    const app = await mountSetup("/setup?step=4");
    try {
      const hint = app.container.querySelector('[data-testid="setup-project-mobile-hint"]');
      expect(hint).not.toBeNull();
      expect(hint?.textContent).toContain("建议在 Mac 上完成：手机上选不了本机目录");

      const skipBtn = app.container.querySelector<HTMLButtonElement>('[data-testid="setup-project-mobile-skip"]');
      expect(skipBtn).not.toBeNull();
      expect(skipBtn?.textContent).toContain("跳过，稍后在 Mac 上关联");

      await act(async () => {
        skipBtn?.click();
      });
      await settle(6);

      // 已跳到第 5 步完成页，并且可以走通进入「我的工作」
      expect(app.router.state.location.search).toEqual({ step: 5 });
      expect(app.container.querySelector('[data-testid="setup-done-summary"]')).not.toBeNull();
    } finally {
      await app.unmount();
    }
  });

  it("首启向导电脑档关联目录步骤保持原表单不变", async () => {
    stubViewport(1440);
    const app = await mountSetup("/setup?step=4");
    try {
      expect(app.container.querySelector('[data-testid="setup-project-mobile-hint"]')).toBeNull();
      expect(app.container.querySelector('[data-testid="setup-project-mobile-skip"]')).toBeNull();
      expect(app.container.querySelector('input[placeholder="/Users/you/code/项目目录"]')).not.toBeNull();
    } finally {
      await app.unmount();
    }
  });
});
