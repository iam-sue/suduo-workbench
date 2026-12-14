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
import type { MyInvitationDto, RequirementsEventDto } from "@suduo/cloud-contracts";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({
  acceptInvitation: vi.fn(),
  attention: vi.fn(),
  changePassword: vi.fn(),
  declineInvitation: vi.fn(),
  getMyWorkbench: vi.fn(),
  getSettings: vi.fn(),
  joinByInviteLink: vi.fn(),
  larkConnection: vi.fn(),
  listAllSessions: vi.fn(),
  listLocalAgents: vi.fn(),
  listMyInvitations: vi.fn(),
  listProjectRooms: vi.fn(),
  listRequirements: vi.fn(),
  listRequirementsMappings: vi.fn(),
  listRequirementsProjects: vi.fn(),
  loginRequirements: vi.fn(),
  logoutRequirements: vi.fn(),
  previewInviteLink: vi.fn(),
  registerRequirements: vi.fn(),
  requirementsSettings: vi.fn(),
  runDoctor: vi.fn(),
  scheduler: vi.fn(),
  testRequirementsSettings: vi.fn(),
  updateRequirementsSettings: vi.fn(),
}));

const toastMocks = vi.hoisted(() => ({
  toast: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
}));

vi.mock("../src/api/client.js", () => {
  class ApiClientError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      message: string,
      readonly details?: Record<string, unknown>,
    ) {
      super(message);
      this.name = "ApiClientError";
    }
  }
  return { api: apiMocks, ApiClientError };
});

vi.mock("sonner", () => ({
  toast: Object.assign(toastMocks.toast, {
    success: toastMocks.success,
    error: toastMocks.error,
    warning: toastMocks.warning,
  }),
  Toaster: () => null,
}));

vi.mock("../src/features/desk/DeskProvider.js", () => ({
  DeskProvider: () => null,
  useDesk: () => ({ columns: undefined }),
}));

vi.mock("../src/features/lark/LarkReminder.js", () => ({
  LarkReminder: () => null,
}));

vi.mock("../src/features/rooms/window/RoomLauncher.js", () => ({
  RoomLauncher: () => null,
}));

vi.mock("../src/features/rooms/window/RoomWindow.js", () => ({
  RoomWindow: () => null,
}));

import { ApiClientError, type RequirementsProjectDto } from "../src/api/client.js";
import { LoginForm } from "../src/app/pages/LoginForm.js";
import { LoginPage } from "../src/app/pages/LoginPage.js";
import { SetupPage, validateSetupSearch } from "../src/app/pages/SetupPage.js";
import { queryKeys } from "../src/app/queries.js";
import { AppShell } from "../src/app/shell/AppShell.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import {
  clearPendingInviteCode,
  ConfirmJoinProjectDialog,
  onInvitationsChanged,
  parseInviteLink,
  projectInvitationKeys,
  readPendingInviteCode,
  savePendingInviteCode,
} from "../src/features/project-invitations/index.js";
import { NoProjectsNotice } from "../src/features/project-members/NoProjectsNotice.js";
import { AccountSection } from "../src/features/settings/sections/AccountSection.js";
import { applyLocalePreference } from "../src/i18n/locale.js";
import { DESKTOP_QUERY, PHONE_QUERY } from "../src/ui/layout-tier.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const VALID_CODE = "k3Jx9aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789ab";
const ME = { id: "u-lin", loginName: "lin", displayName: "小林", createdAt: "2026-10-01T00:00:00.000Z" };

function makeProject(id = "p1", name = "商城"): RequirementsProjectDto {
  return {
    id,
    name,
    isArchived: false,
    createdBy: { id: "u-aming", displayName: "阿明" },
    updatedBy: { id: "u-aming", displayName: "阿明" },
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    version: 1,
    myRole: "member",
  };
}

function makeInvitation(patch: Partial<MyInvitationDto> = {}): MyInvitationDto {
  return {
    id: "inv-1",
    project: { id: "p-shop", name: "商城" },
    role: "member",
    invitedBy: { id: "u-aming", displayName: "阿明" },
    createdAt: "2026-12-13T08:00:00.000Z",
    ...patch,
  };
}

function signedInSettings(baseUrl = "https://suduo.example.com") {
  return {
    configured: true,
    baseUrl,
    session: { user: ME, expiresAt: "2026-12-31T00:00:00.000Z" },
    mappingCount: 0,
  };
}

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

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let activeQueryClient: QueryClient | null = null;
const proto = Element.prototype as { scrollIntoView?: () => void };

async function settle(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function mountInRouter(element: ReactElement, initialPath = "/my") {
  activeQueryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const routeTree = rootRoute.addChildren([
    createRoute({ getParentRoute: () => rootRoute, path: "/my", component: () => element }),
    createRoute({ getParentRoute: () => rootRoute, path: "/login", component: () => element }),
    createRoute({
      getParentRoute: () => rootRoute,
      path: "/setup",
      validateSearch: validateSetupSearch,
      component: () => element,
    }),
    createRoute({
      getParentRoute: () => rootRoute,
      path: "/p/$projectId/requirements",
      component: () => <div data-testid="project-requirements-stub" />,
    }),
    createRoute({
      getParentRoute: () => rootRoute,
      path: "/p/$projectId/overview",
      component: () => <div data-testid="project-overview-stub" />,
    }),
    createRoute({
      getParentRoute: () => rootRoute,
      path: "/p/$projectId/rooms",
      component: () => <div data-testid="project-rooms-stub" />,
    }),
    createRoute({ getParentRoute: () => rootRoute, path: "/desk", component: () => null }),
    createRoute({ getParentRoute: () => rootRoute, path: "/sessions", component: () => null }),
    createRoute({ getParentRoute: () => rootRoute, path: "/settings", component: () => null }),
    createRoute({ getParentRoute: () => rootRoute, path: "/attention", component: () => null }),
    createRoute({ getParentRoute: () => rootRoute, path: "/search", component: () => null }),
  ]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <QueryClientProvider client={activeQueryClient!}>
        <TooltipProvider>
          <RouterProvider router={router} />
        </TooltipProvider>
      </QueryClientProvider>,
    );
  });
  await settle();
  return { node: container, router, queryClient: activeQueryClient };
}

async function mountShell(initialPath = "/my") {
  activeQueryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const shellRoute = createRoute({ getParentRoute: () => rootRoute, id: "shell", component: AppShell });
  const routeTree = rootRoute.addChildren([
    shellRoute.addChildren([
      createRoute({ getParentRoute: () => shellRoute, path: "/my", component: () => <div data-testid="my-page">我的工作</div> }),
      createRoute({
        getParentRoute: () => shellRoute,
        path: "/p/$projectId/requirements",
        component: () => <div data-testid="project-requirements-stub" />,
      }),
      createRoute({ getParentRoute: () => shellRoute, path: "/desk", component: () => null }),
      createRoute({ getParentRoute: () => shellRoute, path: "/sessions", component: () => null }),
      createRoute({ getParentRoute: () => shellRoute, path: "/settings", component: () => null }),
      createRoute({ getParentRoute: () => shellRoute, path: "/attention", component: () => null }),
      createRoute({ getParentRoute: () => shellRoute, path: "/search", component: () => null }),
    ]),
  ]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <QueryClientProvider client={activeQueryClient!}>
        <TooltipProvider>
          <RouterProvider router={router} />
        </TooltipProvider>
      </QueryClientProvider>,
    );
  });
  await settle();
  return { node: container, router, queryClient: activeQueryClient };
}

beforeEach(() => {
  applyLocalePreference("zh-CN");
  localStorage.clear();
  sessionStorage.clear();
  clearPendingInviteCode();
  localStorage.setItem("suduo.sidebar.collapsed", "false");
  proto.scrollIntoView = () => undefined;
  stubViewport(1440);

  apiMocks.requirementsSettings.mockResolvedValue(signedInSettings());
  apiMocks.testRequirementsSettings.mockResolvedValue({
    baseUrl: "https://suduo.example.com",
    reachable: true,
    message: "ok",
    version: "0.19.0",
    features: ["project_invitations_v1", "account_security_v1"],
  });
  apiMocks.listRequirementsProjects.mockResolvedValue({ items: [makeProject("p1", "订单中心")], nextCursor: null });
  apiMocks.listMyInvitations.mockResolvedValue({ items: [] });
  apiMocks.acceptInvitation.mockResolvedValue({
    member: {
      userId: ME.id,
      loginName: ME.loginName,
      displayName: ME.displayName,
      role: "member",
      addedBy: { id: "u-aming", displayName: "阿明" },
      addedAt: "2026-12-14T00:00:00.000Z",
      updatedAt: "2026-12-14T00:00:00.000Z",
    },
  });
  apiMocks.declineInvitation.mockResolvedValue(undefined);
  apiMocks.previewInviteLink.mockResolvedValue({
    project: { id: "p-shop", name: "商城" },
    invitedBy: { id: "u-aming", displayName: "阿明" },
    alreadyMember: false,
  });
  apiMocks.joinByInviteLink.mockResolvedValue({
    joined: true,
    member: {
      userId: ME.id,
      loginName: ME.loginName,
      displayName: ME.displayName,
      role: "member",
      addedBy: { id: "u-aming", displayName: "阿明" },
      addedAt: "2026-12-14T00:00:00.000Z",
      updatedAt: "2026-12-14T00:00:00.000Z",
    },
  });
  apiMocks.changePassword.mockResolvedValue({ user: ME, expiresAt: "2027-01-01T00:00:00.000Z" });
  apiMocks.loginRequirements.mockResolvedValue({ user: ME, expiresAt: "2027-01-01T00:00:00.000Z" });
  apiMocks.registerRequirements.mockResolvedValue({ user: ME, expiresAt: "2027-01-01T00:00:00.000Z" });
  apiMocks.updateRequirementsSettings.mockResolvedValue({
    configured: true,
    baseUrl: "https://suduo.example.com",
    session: null,
    mappingCount: 0,
  });
  apiMocks.attention.mockResolvedValue({ items: [], count: 0 });
  apiMocks.getMyWorkbench.mockResolvedValue({
    actions: { status: "ready", data: [] },
    requirements: { status: "ready", data: [] },
    sessions: { status: "ready", data: [] },
  });
  apiMocks.listAllSessions.mockResolvedValue({ items: [], nextCursor: null });
  apiMocks.listProjectRooms.mockResolvedValue({ items: [] });
  apiMocks.listRequirements.mockResolvedValue({ items: [], nextCursor: null });
  apiMocks.listRequirementsMappings.mockResolvedValue({ items: [] });
  apiMocks.larkConnection.mockResolvedValue({ kind: "no_app" });
  apiMocks.listLocalAgents.mockResolvedValue({ defaultAgentId: "codex", agents: [] });
  apiMocks.runDoctor.mockResolvedValue({ status: "PASS", checks: [] });
  apiMocks.scheduler.mockResolvedValue({ running: [], queued: [] });
  apiMocks.getSettings.mockResolvedValue({});
  apiMocks.logoutRequirements.mockResolvedValue(undefined);
});

afterEach(async () => {
  if (root !== null) {
    await act(async () => root?.unmount());
  }
  container?.remove();
  root = null;
  container = null;
  activeQueryClient?.clear();
  activeQueryClient = null;
  delete proto.scrollIntoView;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  sessionStorage.clear();
  localStorage.clear();
  clearPendingInviteCode();
  applyLocalePreference("system");
  document.body.innerHTML = "";
});

describe("parseInviteLink", () => {
  it("解析标准邀请链接、带路径前缀、末尾斜杠与前后空白", () => {
    expect(parseInviteLink(`https://suduo.example.com/join/${VALID_CODE}`)).toEqual({
      baseUrl: "https://suduo.example.com",
      code: VALID_CODE,
    });
    expect(parseInviteLink(`  https://suduo.example.com/team/suduo/join/${VALID_CODE}/  `)).toEqual({
      baseUrl: "https://suduo.example.com/team/suduo",
      code: VALID_CODE,
    });
    expect(parseInviteLink(`http://192.168.1.10:4100/sub/join/${VALID_CODE}///`)).toEqual({
      baseUrl: "http://192.168.1.10:4100/sub",
      code: VALID_CODE,
    });
  });

  it("拒绝非法码、多余路径段、非 http(s) 与非链接文本", () => {
    expect(parseInviteLink("")).toBeNull();
    expect(parseInviteLink("   ")).toBeNull();
    expect(parseInviteLink("not a url")).toBeNull();
    expect(parseInviteLink(`ftp://suduo.example.com/join/${VALID_CODE}`)).toBeNull();
    expect(parseInviteLink("https://suduo.example.com/join/short")).toBeNull();
    expect(parseInviteLink(`https://suduo.example.com/join/${"a".repeat(65)}`)).toBeNull();
    expect(parseInviteLink("https://suduo.example.com/join/bad!code!1234567890123")).toBeNull();
    expect(parseInviteLink(`https://suduo.example.com/join/${VALID_CODE}/extra`)).toBeNull();
    expect(parseInviteLink("https://suduo.example.com/projects/123")).toBeNull();
  });
});

describe("暂存邀请码（带服务地址、旧格式清理）", () => {
  it("暂存时保存 JSON（含 baseUrl 与 code），读取返回归一化对象且引用稳定", () => {
    savePendingInviteCode({ baseUrl: "https://SUDUO.EXAMPLE.COM/team/", code: VALID_CODE });
    const raw = sessionStorage.getItem("suduo.pendingInviteCode");
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw!)).toEqual({ baseUrl: "https://suduo.example.com/team", code: VALID_CODE });

    const first = readPendingInviteCode();
    const second = readPendingInviteCode();
    expect(first).toEqual({ baseUrl: "https://suduo.example.com/team", code: VALID_CODE });
    expect(second).toBe(first);
  });

  it("读到旧格式（纯字符串）或损坏数据时当作无效并清掉", () => {
    sessionStorage.setItem("suduo.pendingInviteCode", VALID_CODE);
    expect(readPendingInviteCode()).toBeNull();
    expect(sessionStorage.getItem("suduo.pendingInviteCode")).toBeNull();

    sessionStorage.setItem("suduo.pendingInviteCode", JSON.stringify({ code: VALID_CODE }));
    expect(readPendingInviteCode()).toBeNull();
    expect(sessionStorage.getItem("suduo.pendingInviteCode")).toBeNull();

    sessionStorage.setItem("suduo.pendingInviteCode", "{not-json");
    expect(readPendingInviteCode()).toBeNull();
    expect(sessionStorage.getItem("suduo.pendingInviteCode")).toBeNull();
  });
});

describe("邀请提醒（侧栏、手机端、NoProjectsNotice 与实时刷新）", () => {
  it("侧栏显示待接受邀请数量，点开可加入并切到该项目", async () => {
    apiMocks.listMyInvitations.mockResolvedValue({ items: [makeInvitation()] });
    const { router } = await mountShell("/my");

    const trigger = document.querySelector<HTMLButtonElement>('[data-testid="invitations-trigger"]');
    expect(trigger).not.toBeNull();
    expect(document.querySelector('[data-testid="invitations-count"]')?.textContent).toBe("1");

    await act(async () => trigger?.click());
    await settle();

    const popover = document.querySelector('[data-testid="invitations-popover"]');
    expect(popover?.textContent).toContain("阿明邀请你加入 商城");

    apiMocks.listMyInvitations.mockResolvedValue({ items: [] });
    await act(async () => {
      popover?.querySelector<HTMLButtonElement>('[data-testid="invitation-accept"]')?.click();
    });
    await settle();

    expect(apiMocks.acceptInvitation).toHaveBeenCalledWith("inv-1");
    expect(router.state.location.pathname).toBe("/p/p-shop/requirements");
    expect(localStorage.getItem("suduo.v2.remoteProjectId")).toBe("p-shop");
  });

  it("侧栏邀请提醒可拒绝邀请并刷新列表", async () => {
    apiMocks.listMyInvitations.mockResolvedValue({ items: [makeInvitation()] });
    await mountShell("/my");

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="invitations-trigger"]')?.click();
    });
    await settle();

    apiMocks.listMyInvitations.mockResolvedValue({ items: [] });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="invitation-decline"]')?.click();
    });
    await settle();

    expect(apiMocks.declineInvitation).toHaveBeenCalledWith("inv-1");
    expect(document.querySelector('[data-testid="invitations-trigger"]')).toBeNull();
  });

  it("手机端外壳顶栏菜单带提示点，抽屉内项目切换器附近显示邀请入口", async () => {
    stubViewport(393);
    apiMocks.listMyInvitations.mockResolvedValue({ items: [makeInvitation()] });
    await mountShell("/my");

    expect(document.querySelector('[data-testid="mobile-topbar-invitations-dot"]')).not.toBeNull();
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="mobile-topbar-menu"]')?.click();
    });
    await settle();

    const drawer = document.querySelector('[data-testid="mobile-nav-drawer"]');
    expect(drawer?.querySelector('[data-testid="invitations-trigger"]')).not.toBeNull();
    expect(drawer?.querySelector('[data-testid="invitations-count"]')?.textContent).toBe("1");
  });

  it("NoProjectsNotice 列出待接受的邀请，支持加入与拒绝", async () => {
    apiMocks.listMyInvitations.mockResolvedValue({
      items: [makeInvitation({ id: "inv-1" }), makeInvitation({ id: "inv-2", project: { id: "p-pay", name: "支付" } })],
    });
    const { router } = await mountInRouter(<NoProjectsNotice />);

    const block = document.querySelector('[data-testid="no-projects-invitations"]');
    expect(block).not.toBeNull();
    expect(block?.textContent).toContain("待接受的邀请 · 2");
    expect(block?.textContent).toContain("阿明邀请你加入 商城");
    expect(block?.textContent).toContain("阿明邀请你加入 支付");

    const items = block?.querySelectorAll<HTMLElement>('[data-testid="invitation-item"]');
    await act(async () => {
      items?.[1]?.querySelector<HTMLButtonElement>('[data-testid="invitation-decline"]')?.click();
    });
    await settle();
    expect(apiMocks.declineInvitation).toHaveBeenCalledWith("inv-2");

    await act(async () => {
      items?.[0]?.querySelector<HTMLButtonElement>('[data-testid="invitation-accept"]')?.click();
    });
    await settle();
    expect(apiMocks.acceptInvitation).toHaveBeenCalledWith("inv-1");
    expect(router.state.location.pathname).toBe("/p/p-shop/requirements");
  });

  it("project.invitations_changed 实时事件到来时只对当事人失效我的邀请查询", async () => {
    apiMocks.listMyInvitations.mockResolvedValue({ items: [] });
    const { queryClient } = await mountShell("/my");
    queryClient.setQueryData(queryKeys.settings, signedInSettings());
    queryClient.setQueryData(projectInvitationKeys.mine, []);

    const otherEvent: RequirementsEventDto = {
      id: "ev-other",
      type: "project.invitations_changed",
      projectId: "p-shop",
      userId: "u-other",
      occurredAt: "2026-12-14T00:00:00.000Z",
    };
    onInvitationsChanged(queryClient, otherEvent);
    expect(queryClient.getQueryState(projectInvitationKeys.mine)?.isInvalidated).toBe(false);

    const mineEvent: RequirementsEventDto = {
      id: "ev-me",
      type: "project.invitations_changed",
      projectId: "p-shop",
      userId: ME.id,
      occurredAt: "2026-12-14T00:00:00.000Z",
    };
    onInvitationsChanged(queryClient, mineEvent);
    expect(queryClient.getQueryState(projectInvitationKeys.mine)?.isInvalidated).toBe(true);
  });

  it("旧云端（不含 project_invitations_v1）不请求、不显示邀请提醒与切换器入口", async () => {
    apiMocks.testRequirementsSettings.mockResolvedValue({
      baseUrl: "https://suduo.example.com",
      reachable: true,
      message: "ok",
      version: "0.18.0",
      features: [],
    });
    await mountShell("/my");

    expect(apiMocks.listMyInvitations).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="invitations-trigger"]')).toBeNull();

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="project-switcher"]')?.click();
    });
    await settle();
    expect(document.querySelector('[data-testid="project-switcher-join-link"]')).toBeNull();
  });
});

describe("ConfirmJoinProjectDialog（确认加入对话框）", () => {
  it("站内邀请失效（INVITATION_INVALID）显示统一失效文案", async () => {
    apiMocks.acceptInvitation.mockRejectedValueOnce(new ApiClientError(404, "INVITATION_INVALID", "not found"));
    await mountInRouter(
      <ConfirmJoinProjectDialog open target={{ kind: "invitation", invitation: makeInvitation() }} onOpenChange={() => undefined} />,
    );

    expect(document.querySelector('[data-testid="invite-confirm-dialog"]')?.textContent).toContain("阿明邀请你加入「商城」");
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="invite-confirm-submit"]')?.click();
    });
    await settle();

    expect(document.querySelector('[data-testid="invite-confirm-error"]')?.textContent).toContain(
      "这个邀请已失效，请向项目管理员要新的",
    );
  });

  it("邀请链接失效（INVITE_LINK_INVALID）显示统一失效文案", async () => {
    apiMocks.previewInviteLink.mockRejectedValueOnce(new ApiClientError(404, "INVITE_LINK_INVALID", "invalid"));
    await mountInRouter(
      <ConfirmJoinProjectDialog open target={{ kind: "link", code: VALID_CODE }} onOpenChange={() => undefined} />,
    );

    expect(document.querySelector('[data-testid="invite-confirm-error"]')?.textContent).toContain(
      "这个邀请已失效，请向项目管理员要新的",
    );
  });

  it("链接已是成员时显示「你已在这个项目里」并可直接「打开项目」", async () => {
    apiMocks.previewInviteLink.mockResolvedValueOnce({
      project: { id: "p-shop", name: "商城" },
      invitedBy: { id: "u-aming", displayName: "阿明" },
      alreadyMember: true,
    });
    const { router } = await mountInRouter(
      <ConfirmJoinProjectDialog open target={{ kind: "link", code: VALID_CODE }} onOpenChange={() => undefined} />,
    );

    const dialog = document.querySelector('[data-testid="invite-confirm-dialog"]');
    expect(dialog?.textContent).toContain("你已在这个项目里");
    expect(dialog?.querySelector('[data-testid="invite-confirm-submit"]')).toBeNull();

    await act(async () => {
      dialog?.querySelector<HTMLButtonElement>('[data-testid="invite-confirm-open-project"]')?.click();
    });
    await settle();

    expect(apiMocks.joinByInviteLink).not.toHaveBeenCalled();
    expect(router.state.location.pathname).toBe("/p/p-shop/requirements");
  });
});

describe("用邀请链接加入（项目切换器 + SetupPage + LoginPage）", () => {
  it("项目切换器粘贴不同服务器的链接提示「这个链接属于另一个服务器 {地址}」且不加入", async () => {
    await mountShell("/my");

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="project-switcher"]')?.click();
    });
    await settle();
    await act(async () => {
      document.querySelector<HTMLElement>('[data-testid="project-switcher-join-link"]')?.click();
    });
    await settle();

    const input = document.querySelector<HTMLInputElement>('[data-testid="join-link-input"]');
    expect(input).not.toBeNull();
    await act(async () => {
      setInputValue(input!, `https://other.example.com/sub/join/${VALID_CODE}`);
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="join-link-submit"]')?.click();
    });
    await settle();

    expect(document.querySelector('[data-testid="inline-error"]')?.textContent).toContain(
      "这个链接属于另一个服务器 https://other.example.com/sub",
    );
    expect(apiMocks.previewInviteLink).not.toHaveBeenCalled();
    expect(apiMocks.joinByInviteLink).not.toHaveBeenCalled();
  });

  it("项目切换器粘贴同服务器链接 → 预览 → 确认加入 → 切到该项目", async () => {
    const { router } = await mountShell("/my");

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="project-switcher"]')?.click();
    });
    await settle();
    await act(async () => {
      document.querySelector<HTMLElement>('[data-testid="project-switcher-join-link"]')?.click();
    });
    await settle();

    const input = document.querySelector<HTMLInputElement>('[data-testid="join-link-input"]');
    await act(async () => {
      setInputValue(input!, `https://suduo.example.com/join/${VALID_CODE}`);
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="join-link-submit"]')?.click();
    });
    await settle();

    expect(apiMocks.previewInviteLink).toHaveBeenCalledWith(VALID_CODE);
    const confirmDialog = document.querySelector('[data-testid="invite-confirm-dialog"]');
    expect(confirmDialog?.textContent).toContain("阿明邀请你加入「商城」");

    await act(async () => {
      confirmDialog?.querySelector<HTMLButtonElement>('[data-testid="invite-confirm-submit"]')?.click();
    });
    await settle();

    expect(apiMocks.joinByInviteLink).toHaveBeenCalledWith(VALID_CODE);
    expect(router.state.location.pathname).toBe("/p/p-shop/requirements");
  });

  it("SetupPage 识别邀请链接自动填地址并暂存 code，登录成功后弹确认对话框并清掉暂存", async () => {
    apiMocks.requirementsSettings.mockResolvedValue({
      configured: false,
      baseUrl: null,
      session: null,
      mappingCount: 0,
    });
    await mountInRouter(<SetupPage />, "/setup");

    const urlInput = document.querySelector<HTMLInputElement>('input[placeholder*="192.168"]');
    expect(urlInput).not.toBeNull();
    await act(async () => {
      setInputValue(urlInput!, `https://suduo.example.com/team/join/${VALID_CODE}`);
    });
    await settle(2);

    expect(urlInput?.value).toBe("https://suduo.example.com/team");
    expect(readPendingInviteCode()).toEqual({ baseUrl: "https://suduo.example.com/team", code: VALID_CODE });
    expect(document.querySelector('[data-testid="setup-invite-link-detected"]')).not.toBeNull();

    // 测试连接并保存地址
    apiMocks.testRequirementsSettings.mockResolvedValueOnce({
      baseUrl: "https://suduo.example.com/team",
      reachable: true,
      message: "ok",
      version: "0.19.0",
      features: ["project_invitations_v1", "account_security_v1"],
    });
    apiMocks.updateRequirementsSettings.mockResolvedValueOnce({
      configured: true,
      baseUrl: "https://suduo.example.com/team",
      session: null,
      mappingCount: 0,
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[type="submit"]')?.click();
    });
    await settle();
    const nextButton = Array.from(document.querySelectorAll("button")).find((button) => button.textContent === "下一步");
    await act(async () => nextButton?.click());
    await settle();

    // 现在在第 1 步展示登录表单：登录成功后刷新 settings → 弹出确认加入对话框
    apiMocks.requirementsSettings.mockResolvedValue(signedInSettings("https://suduo.example.com/team"));
    const loginInput = document.querySelector<HTMLInputElement>("#requirements-login-name");
    const passwordInput = document.querySelector<HTMLInputElement>("#requirements-password");
    expect(loginInput).not.toBeNull();
    await act(async () => {
      setInputValue(loginInput!, "lin");
      setInputValue(passwordInput!, "password123");
    });
    const loginSubmit = document.querySelector<HTMLButtonElement>('button[type="submit"]');
    await act(async () => loginSubmit?.click());
    await settle();

    expect(apiMocks.previewInviteLink).toHaveBeenCalledWith(VALID_CODE);
    const confirmDialog = document.querySelector('[data-testid="invite-confirm-dialog"]');
    expect(confirmDialog?.textContent).toContain("阿明邀请你加入「商城」");

    await act(async () => {
      confirmDialog?.querySelector<HTMLButtonElement>('[data-testid="invite-confirm-submit"]')?.click();
    });
    await settle();

    expect(apiMocks.joinByInviteLink).toHaveBeenCalledWith(VALID_CODE);
    expect(readPendingInviteCode()).toBeNull();
  });

  it("LoginPage 展示邀请链接说明，登录进入 AppShell 时暂存 code 弹确认对话框", async () => {
    apiMocks.requirementsSettings.mockResolvedValue({ ...signedInSettings(), session: null });
    await mountInRouter(<LoginPage />, "/login");
    expect(document.querySelector('[data-testid="login-invite-link-hint"]')?.textContent).toBe(
      "有邀请链接？粘贴到服务器地址里",
    );

    // 清理后测试进入 AppShell 时带暂存 code 自动弹确认对话框
    await act(async () => root?.unmount());
    container?.remove();
    root = null;
    container = null;

    apiMocks.requirementsSettings.mockResolvedValue(signedInSettings());
    savePendingInviteCode({ baseUrl: "https://SUDUO.EXAMPLE.COM/", code: VALID_CODE });
    await mountShell("/my");

    expect(apiMocks.previewInviteLink).toHaveBeenCalledWith(VALID_CODE);
    expect(document.querySelector('[data-testid="invite-confirm-dialog"]')?.textContent).toContain("阿明邀请你加入「商城」");
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="invite-confirm-cancel"]')?.click();
    });
    await settle();
    expect(readPendingInviteCode()).toBeNull();
  });

  it("暂存邀请码与当前登录服务器不一致时不请求、不弹确认并清掉暂存", async () => {
    apiMocks.requirementsSettings.mockResolvedValue(signedInSettings("https://new.example.com"));
    apiMocks.testRequirementsSettings.mockResolvedValue({
      baseUrl: "https://new.example.com",
      reachable: true,
      message: "ok",
      version: "0.19.0",
      features: ["project_invitations_v1"],
    });
    savePendingInviteCode({ baseUrl: "https://old.example.com", code: VALID_CODE });
    await mountShell("/my");

    expect(apiMocks.previewInviteLink).not.toHaveBeenCalled();
    expect(apiMocks.joinByInviteLink).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="invite-confirm-dialog"]')).toBeNull();
    expect(readPendingInviteCode()).toBeNull();
    expect(toastMocks.toast).not.toHaveBeenCalled();
  });

  it("SetupPage 识别邀请链接后若把服务地址改成别的服务器，立即清掉暂存", async () => {
    apiMocks.requirementsSettings.mockResolvedValue({
      configured: false,
      baseUrl: null,
      session: null,
      mappingCount: 0,
    });
    await mountInRouter(<SetupPage />, "/setup");

    const urlInput = document.querySelector<HTMLInputElement>('input[placeholder*="192.168"]')!;
    await act(async () => {
      setInputValue(urlInput, `https://suduo.example.com/team/join/${VALID_CODE}`);
    });
    await settle(2);
    expect(readPendingInviteCode()).toEqual({ baseUrl: "https://suduo.example.com/team", code: VALID_CODE });

    // 末尾多打一个斜杠仍指向同一服务器，不误清。
    await act(async () => {
      setInputValue(urlInput, "https://suduo.example.com/team/");
    });
    await settle(2);
    expect(readPendingInviteCode()).toEqual({ baseUrl: "https://suduo.example.com/team", code: VALID_CODE });

    // 改成另一台服务器地址时立即清掉暂存。
    await act(async () => {
      setInputValue(urlInput, "https://other.example.com");
    });
    await settle(2);
    expect(readPendingInviteCode()).toBeNull();
    expect(document.querySelector('[data-testid="setup-invite-link-detected"]')).toBeNull();
  });

  it("旧云端（不支持 project_invitations_v1）时 PendingInviteJoinDialog 不请求新接口、清掉暂存并提示", async () => {
    apiMocks.requirementsSettings.mockResolvedValue(signedInSettings("https://suduo.example.com"));
    apiMocks.testRequirementsSettings.mockResolvedValue({
      baseUrl: "https://suduo.example.com",
      reachable: true,
      message: "ok",
      version: "0.18.0",
      features: [],
    });
    savePendingInviteCode({ baseUrl: "https://suduo.example.com", code: VALID_CODE });
    await mountShell("/my");

    expect(apiMocks.previewInviteLink).not.toHaveBeenCalled();
    expect(apiMocks.joinByInviteLink).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="invite-confirm-dialog"]')).toBeNull();
    expect(readPendingInviteCode()).toBeNull();
    expect(toastMocks.toast).toHaveBeenCalledTimes(1);
    const toastElement = toastMocks.toast.mock.calls[0]?.[0] as { props?: { children?: string } } | undefined;
    expect(toastElement?.props?.children).toBe("这个服务器还不支持邀请链接");
  });
});

describe("设置 → 账号改密码与限频提示", () => {
  it("改密码：两次不一致与不足 8 位前端拦下；当前密码错显示在当前密码下；成功提示其它设备需要重新登录", async () => {
    await mountInRouter(<AccountSection />);

    expect(document.querySelector('[data-testid="settings-change-password"]')).not.toBeNull();
    const current = document.querySelector<HTMLInputElement>('[data-testid="settings-current-password"]')!;
    const next = document.querySelector<HTMLInputElement>('[data-testid="settings-new-password"]')!;
    const confirm = document.querySelector<HTMLInputElement>('[data-testid="settings-confirm-password"]')!;
    const submit = document.querySelector<HTMLButtonElement>('[data-testid="settings-change-password-submit"]')!;

    // 两次不一致前端拦下
    await act(async () => {
      setInputValue(current, "oldpass123");
      setInputValue(next, "newpass123");
      setInputValue(confirm, "mismatch123");
    });
    await act(async () => submit.click());
    await settle(2);
    expect(apiMocks.changePassword).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("两次输入的新密码不一致");

    // 少于 8 位前端拦下
    await act(async () => {
      setInputValue(next, "short7");
      setInputValue(confirm, "short7");
    });
    await act(async () => submit.click());
    await settle(2);
    expect(apiMocks.changePassword).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("新密码至少 8 位");

    // 当前密码不对（PASSWORD_INCORRECT）显示在当前密码下
    apiMocks.changePassword.mockRejectedValueOnce(new ApiClientError(400, "PASSWORD_INCORRECT", "wrong"));
    await act(async () => {
      setInputValue(current, "wrongpass");
      setInputValue(next, "newpass123");
      setInputValue(confirm, "newpass123");
    });
    await act(async () => submit.click());
    await settle();
    expect(apiMocks.changePassword).toHaveBeenCalledWith({ currentPassword: "wrongpass", newPassword: "newpass123" });
    const currentField = current.closest("div");
    expect(currentField?.textContent).toContain("当前密码不对");

    // 限频（AUTH_RATE_LIMITED）：向上取整到分钟
    apiMocks.changePassword.mockRejectedValueOnce(
      new ApiClientError(429, "AUTH_RATE_LIMITED", "rate limited", { retryAfterSeconds: 61 }),
    );
    await act(async () => submit.click());
    await settle();
    expect(document.querySelector('[data-testid="inline-error"]')?.textContent).toBe("尝试太频繁，请 2 分钟后再试");

    // 修改成功
    await act(async () => {
      setInputValue(current, "oldpass123");
    });
    await act(async () => submit.click());
    await settle();
    expect(document.querySelector('[data-testid="settings-password-changed"]')?.textContent).toContain(
      "已修改。其它设备需要重新登录",
    );
    expect(current.value).toBe("");
    expect(next.value).toBe("");
    expect(confirm.value).toBe("");
  });

  it("旧云端（不含 account_security_v1）不显示修改密码", async () => {
    apiMocks.testRequirementsSettings.mockResolvedValue({
      baseUrl: "https://suduo.example.com",
      reachable: true,
      message: "ok",
      version: "0.18.0",
      features: [],
    });
    await mountInRouter(<AccountSection />);

    expect(document.querySelector('[data-testid="settings-change-password"]')).toBeNull();
  });

  it("LoginForm 登录与注册遇 AUTH_RATE_LIMITED 显示向上取整后的分钟数（至少 1 分钟）", async () => {
    apiMocks.loginRequirements.mockRejectedValueOnce(
      new ApiClientError(429, "AUTH_RATE_LIMITED", "too many", { retryAfterSeconds: 12 }),
    );
    await mountInRouter(<LoginForm onAuthenticated={vi.fn()} />);

    const loginInput = document.querySelector<HTMLInputElement>("#requirements-login-name")!;
    const passwordInput = document.querySelector<HTMLInputElement>("#requirements-password")!;
    await act(async () => {
      setInputValue(loginInput, "lin");
      setInputValue(passwordInput, "wrong");
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[type="submit"]')?.click();
    });
    await settle();
    expect(document.querySelector('[data-testid="inline-error"]')?.textContent).toBe("尝试太频繁，请 1 分钟后再试");

    // 切到注册模式测试 retryAfterSeconds = 185 → 4 分钟
    apiMocks.registerRequirements.mockRejectedValueOnce(
      new ApiClientError(429, "AUTH_RATE_LIMITED", "too many", { retryAfterSeconds: 185 }),
    );
    const registerTab = Array.from(document.querySelectorAll("button")).find((button) => button.textContent === "注册新账号");
    await act(async () => registerTab?.click());
    await settle(2);
    await act(async () => {
      setInputValue(document.querySelector<HTMLInputElement>("#requirements-display-name")!, "小林");
      setInputValue(document.querySelector<HTMLInputElement>("#requirements-password")!, "password123");
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[type="submit"]')?.click();
    });
    await settle();
    expect(document.querySelector('[data-testid="inline-error"]')?.textContent).toBe("尝试太频繁，请 4 分钟后再试");
  });
});
