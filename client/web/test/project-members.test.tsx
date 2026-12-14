// @vitest-environment jsdom

import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider, type AnyRouter } from "@tanstack/react-router";
import { act, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectInvitationDto, ProjectInviteLinkDto, ProjectMemberDto, RequirementsEventDto, RoomMessageDto } from "@suduo/cloud-contracts";

const apiMocks = vi.hoisted(() => ({
  requirementsSettings: vi.fn(),
  testRequirementsSettings: vi.fn(),
  listRequirementsProjects: vi.fn(),
  getRequirementsProject: vi.fn(),
  updateRequirementsProject: vi.fn(),
  listRequirementsMappings: vi.fn(),
  listProjectMembers: vi.fn(),
  addProjectMember: vi.fn(),
  updateProjectMember: vi.fn(),
  removeProjectMember: vi.fn(),
  listProjectInvitations: vi.fn(),
  createProjectInvitation: vi.fn(),
  revokeProjectInvitation: vi.fn(),
  getProjectInviteLink: vi.fn(),
  createProjectInviteLink: vi.fn(),
  revokeProjectInviteLink: vi.fn(),
  listUsers: vi.fn(),
  listRequirementsAudit: vi.fn(),
  externalBoard: vi.fn(),
  larkConnection: vi.fn(),
  listAllSessions: vi.fn(),
}));
const toastMocks = vi.hoisted(() => ({ toast: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn() }));

vi.mock("../src/api/client.js", () => {
  class ApiClientError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      message: string,
      readonly details?: Record<string, unknown>,
    ) {
      super(message);
    }
  }
  return { api: apiMocks, ApiClientError };
});
vi.mock("sonner", () => ({
  toast: Object.assign(toastMocks.toast, { success: toastMocks.success, error: toastMocks.error, warning: toastMocks.warning }),
  Toaster: () => null,
}));

import { ApiClientError, type RequirementsProjectDto } from "../src/api/client.js";
import { projectsQuery, queryKeys } from "../src/app/queries.js";
import { ProjectSettingsDialog } from "../src/app/shell/ProjectSettingsDialog.js";
import { useProjectSettingsTarget } from "../src/app/shell/project-settings-target.js";
import { parseRequirementsEvent } from "../src/components/requirements-v2/requirements-events.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { LarkBoardSetting } from "../src/features/lark/board/LarkBoardSetting.js";
import { projectAccessOf } from "../src/features/project-members/access.js";
import { memberActivityText, memberJoinedText } from "../src/features/project-members/MembersTab.js";
import { NoProjectsNotice } from "../src/features/project-members/NoProjectsNotice.js";
import { buildInviteLinkUrl, consumeLeaving, markLeaving, projectMemberKeys, useLeftProjectCheck } from "../src/features/project-members/queries.js";
import { onInvitationsChanged } from "../src/features/project-members/realtime.js";
import { AssigneeMenu } from "../src/features/requirements/components/AssigneeMenu.js";
import { invalidateForEvent } from "../src/features/requirements/realtime.js";
import { systemMessageText } from "../src/features/rooms/model.js";
import { applyLocalePreference } from "../src/i18n/locale.js";
import { messagesFor } from "../src/i18n/messages/index.js";

/**
 * 项目成员与角色（M2）：项目设置分页签与「成员」页（管理员 / 成员两种视角、最后一位管理员、旧云端、已不在项目里）、
 * 管理类入口置灰、负责人候选与「已不在项目里」、没有项目时的空状态、`project.members_changed` 的处理、系统消息与成员变动的文字。
 */

const ME = "u-me";
const LIN = "u-lin";
const ZHOU = "u-zhou";

function member(
  userId: string,
  displayName: string,
  role: "admin" | "member",
  addedBy: { id: string; displayName: string } | null = null,
  joinMethod?: ProjectMemberDto["joinMethod"],
): ProjectMemberDto {
  return {
    userId,
    loginName: displayName === "阿明" ? "aming" : displayName === "小林" ? "lin" : "zhou",
    displayName,
    role,
    addedBy,
    addedAt: "2026-10-01T08:00:00.000Z",
    updatedAt: "2026-10-01T08:00:00.000Z",
    ...(joinMethod === undefined ? {} : { joinMethod }),
  };
}

function invitation(patch: Partial<ProjectInvitationDto> = {}): ProjectInvitationDto {
  return {
    id: "inv-1",
    projectId: "p1",
    invitee: { id: "u-wang", displayName: "小王", loginName: "wang" },
    role: "member",
    invitedBy: { id: ME, displayName: "阿明" },
    status: "pending",
    createdAt: "2026-12-13T08:00:00.000Z",
    updatedAt: "2026-12-13T08:00:00.000Z",
    ...patch,
  };
}

function inviteLink(patch: Partial<ProjectInviteLinkDto> = {}): ProjectInviteLinkDto {
  return {
    id: "link-1",
    projectId: "p1",
    code: "k3JxAbCdEfGhIjKlMnOpQrStUv",
    createdBy: { id: ME, displayName: "阿明" },
    createdAt: "2026-12-13T08:00:00.000Z",
    joinedCount: 2,
    ...patch,
  };
}

function project(patch: Partial<RequirementsProjectDto> = {}): RequirementsProjectDto {
  const user = { id: ME, displayName: "阿明" };
  return { id: "p1", name: "商城", isArchived: false, createdBy: user, updatedBy: user, createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z", version: 1, myRole: "admin", ...patch };
}

let root: Root | null = null;
let node: HTMLDivElement | null = null;
let queryClient: QueryClient | null = null;

async function flush(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function render(element: ReactNode): Promise<void> {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rootRoute = createRootRoute({ component: () => <>{element}</> });
  const router: AnyRouter = createRouter({
    routeTree: rootRoute.addChildren([createRoute({ getParentRoute: () => rootRoute, path: "/p/$projectId/requirements", component: () => null })]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () =>
    root!.render(
      <QueryClientProvider client={queryClient!}>
        <TooltipProvider>
          <RouterProvider router={router} />
        </TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  await flush();
}

const $ = (testid: string) => document.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
const $$ = (testid: string) => Array.from(document.querySelectorAll<HTMLElement>(`[data-testid="${testid}"]`));
const row = (userId: string) => document.querySelector<HTMLElement>(`[data-testid="project-member-row"][data-user-id="${userId}"]`);
const tab = (id: string) => document.querySelector<HTMLElement>(`[data-testid="project-settings-tab"][data-tab="${id}"]`);
const buttonByText = (text: string) => Array.from(document.querySelectorAll("button")).find((button) => button.textContent?.trim() === text) ?? null;

/** Radix 的页签、下拉触发与菜单项点按的是 pointerdown / mousedown。 */
async function press(element: Element | null | undefined): Promise<void> {
  expect(element).toBeTruthy();
  await act(async () => {
    element!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    element!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    element!.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerType: "mouse" }));
    element!.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
    (element as HTMLElement).click();
  });
  await flush();
}

/** 行上的操作（Radix 下拉）：聚焦触发后按 Enter 打开（键盘可用，与设置页测试同一做法）。 */
async function openMenu(trigger: Element | null | undefined): Promise<void> {
  expect(trigger).toBeTruthy();
  await act(async () => {
    (trigger as HTMLElement).focus();
    trigger!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await flush();
}

async function click(element: Element | null | undefined): Promise<void> {
  expect(element).toBeTruthy();
  await act(async () => (element as HTMLElement).click());
  await flush();
}

function toastTexts(mock: ReturnType<typeof vi.fn>): string[] {
  return mock.mock.calls.map((call) => String((call[0] as ReactElement<{ children: unknown }>).props.children));
}

// cmdk 的列表用到 scrollIntoView；jsdom 没有。
const proto = Element.prototype as { scrollIntoView?: () => void };

beforeEach(() => {
  proto.scrollIntoView = () => undefined;
  applyLocalePreference("zh-CN");
  apiMocks.requirementsSettings.mockResolvedValue({
    configured: true,
    baseUrl: "https://cloud.test",
    session: { user: { id: ME, displayName: "阿明", loginName: "aming", createdAt: "2026-10-01T00:00:00.000Z" }, expiresAt: "2030-01-01T00:00:00.000Z" },
    mappingCount: 1,
  });
  apiMocks.testRequirementsSettings.mockResolvedValue({ reachable: true, features: [], version: null });
  apiMocks.listRequirementsMappings.mockResolvedValue({ items: [] });
  apiMocks.listProjectMembers.mockResolvedValue({ items: [member(ME, "阿明", "admin"), member(LIN, "小林", "member", { id: ME, displayName: "阿明" })] });
  apiMocks.listUsers.mockResolvedValue({
    items: [
      { id: ME, displayName: "阿明", loginName: "aming" },
      { id: LIN, displayName: "小林", loginName: "lin" },
      { id: ZHOU, displayName: "老周", loginName: "zhou" },
    ],
  });
  apiMocks.listRequirementsAudit.mockResolvedValue({ items: [], nextCursor: null });
  apiMocks.addProjectMember.mockResolvedValue(member(ZHOU, "老周", "admin"));
  apiMocks.updateProjectMember.mockResolvedValue(member(LIN, "小林", "admin"));
  apiMocks.removeProjectMember.mockResolvedValue(undefined);
  apiMocks.listProjectInvitations.mockResolvedValue({ items: [] });
  apiMocks.createProjectInvitation.mockResolvedValue({ alreadyMember: false, invitation: invitation() });
  apiMocks.revokeProjectInvitation.mockResolvedValue(undefined);
  apiMocks.getProjectInviteLink.mockResolvedValue({ link: null });
  apiMocks.createProjectInviteLink.mockResolvedValue(inviteLink());
  apiMocks.revokeProjectInviteLink.mockResolvedValue(undefined);
  apiMocks.externalBoard.mockResolvedValue({ board: null });
  apiMocks.larkConnection.mockResolvedValue({ kind: "not_configured" });
});

afterEach(async () => {
  if (root !== null) await act(async () => root!.unmount());
  root = null;
  node?.remove();
  node = null;
  document.body.innerHTML = "";
  queryClient?.clear();
  // 「退出项目」记下的标记只给随后那一条推送用，测试之间不留。
  consumeLeaving("p1");
  vi.clearAllMocks();
  applyLocalePreference("system");
});

describe("我在项目里的角色（K11）", () => {
  it("管理员能管；成员不能；旧云端（没有 myRole）照旧能管并标为旧云端", () => {
    expect(projectAccessOf(project({ myRole: "admin" }))).toEqual({ myRole: "admin", canManage: true, legacyCloud: false });
    expect(projectAccessOf(project({ myRole: "member" }))).toEqual({ myRole: "member", canManage: false, legacyCloud: false });
    const legacy = project();
    delete legacy.myRole;
    expect(projectAccessOf(legacy)).toEqual({ myRole: undefined, canManage: true, legacyCloud: true });
    expect(projectAccessOf(null)).toMatchObject({ canManage: true, legacyCloud: false });
  });
});

describe("项目设置 › 成员（管理员视角）", () => {
  it("分页签：常规 / 成员 / 运维账号（云端不支持外部看板、AI 规范时不显示那两个）；常规页不置灰", async () => {
    await render(<ProjectSettingsDialog project={project()} open onOpenChange={() => undefined} />);
    expect($$("project-settings-tab").map((item) => item.dataset["tab"])).toEqual(["general", "members", "ops", "knowledge", "memory"]);
    expect($("project-settings-admin-only")).toBeNull();
    expect(($("project-settings-name") as HTMLInputElement).disabled).toBe(false);
    expect(($("project-settings-archive") as HTMLButtonElement).disabled).toBe(false);
  });

  it("名单：显示名、登录名、角色、由谁加入；旧云端全量本地过滤、只有直接添加，已是成员不可选", async () => {
    await render(<ProjectSettingsDialog project={project()} open onOpenChange={() => undefined} />);
    await press(tab("members"));
    expect($("project-members-tab")?.dataset["myRole"]).toBe("admin");
    expect(row(ME)?.dataset["role"]).toBe("admin");
    expect(row(ME)?.textContent).toContain("阿明（你）");
    expect(row(ME)?.textContent).toContain("aming");
    expect(row(LIN)?.textContent).toContain("由阿明加入");
    expect(row(LIN)?.querySelector('[data-testid="project-member-role"]')?.textContent).toBe("成员");
    expect(document.body.textContent).toContain("成员 · 2 人");
    expect($("project-members-member-note")).toBeNull();
    // 旧云端（无 project_invitations_v1）：不显示邀请链接、待接受邀请区块与发送邀请按钮。
    expect($("project-invite-link-open")).toBeNull();
    expect($("project-invitations-section")).toBeNull();

    await click($("project-member-add"));
    expect(apiMocks.listUsers).toHaveBeenCalledWith();
    expect($("project-member-invite-submit")).toBeNull();
    expect($("project-member-add-submit")?.textContent).toBe("直接添加");
    const candidates = $$("project-member-candidate");
    expect(candidates.map((item) => item.dataset["userId"])).toEqual([ME, LIN, ZHOU]);
    const linCandidate = candidates.find((item) => item.dataset["userId"] === LIN)!;
    expect(linCandidate.dataset["alreadyMember"]).toBe("true");
    expect(linCandidate.textContent).toContain("已是成员");
    expect(($("project-member-add-submit") as HTMLButtonElement).disabled).toBe(true);
    // 已是成员的候选不能选。
    await click(linCandidate);
    expect(($("project-member-add-submit") as HTMLButtonElement).disabled).toBe(true);

    const zhouCandidate = candidates.find((item) => item.dataset["userId"] === ZHOU)!;
    await click(zhouCandidate);
    await click(Array.from($("project-member-add-role")!.querySelectorAll("button")).find((button) => button.textContent === "管理员"));
    apiMocks.listProjectMembers.mockResolvedValue({ items: [member(ME, "阿明", "admin"), member(ZHOU, "老周", "admin", { id: ME, displayName: "阿明" }), member(LIN, "小林", "member")] });
    await click($("project-member-add-submit"));
    expect(apiMocks.addProjectMember).toHaveBeenCalledWith("p1", { userId: ZHOU, role: "admin" });
    expect(row(ZHOU)?.dataset["role"]).toBe("admin");
    expect(toastTexts(toastMocks.success)).toContain("已把 老周 加为管理员");
  });

  it("添加成员按显示名或登录名搜（旧云端本地过滤）：候选显示登录名", async () => {
    apiMocks.listUsers.mockResolvedValue({
      items: [
        { id: ME, displayName: "阿明", loginName: "aming" },
        { id: ZHOU, displayName: "老周", loginName: "zhou" },
        { id: "u-wang", displayName: "小王", loginName: "xiaowang" },
      ],
    });
    await render(<ProjectSettingsDialog project={project()} open onOpenChange={() => undefined} />);
    await press(tab("members"));
    await click($("project-member-add"));
    const candidates = () => $$("project-member-candidate").map((item) => item.dataset["userId"]);
    expect(candidates()).toEqual([ME, ZHOU, "u-wang"]);
    expect($$("project-member-candidate").find((item) => item.dataset["userId"] === ZHOU)?.textContent).toContain("zhou");
    const search = (value: string) =>
      act(async () => {
        const input = $("project-member-search") as HTMLInputElement;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    await search("xiaowang");
    await flush();
    expect(candidates()).toEqual(["u-wang"]);
    await search("老周");
    await flush();
    expect(candidates()).toEqual([ZHOU]);
  });

  it("改角色、移出（确认）；最后一位管理员 409 照原样显示云端的说明（在项目设置对话框里点）", async () => {
    await render(<ProjectSettingsDialog project={project()} open onOpenChange={() => undefined} />);
    await press(tab("members"));
    await openMenu(row(LIN)?.querySelector('[data-testid="project-member-more"]'));
    await click($("project-member-make-admin"));
    expect(apiMocks.updateProjectMember).toHaveBeenCalledWith("p1", LIN, { role: "admin" });
    expect(toastTexts(toastMocks.success)).toContain("已把 小林 设为管理员");

    await openMenu(row(LIN)?.querySelector('[data-testid="project-member-more"]'));
    await click($("project-member-remove"));
    expect($("confirm-dialog")?.textContent).toContain("把 小林 移出项目？");
    await click(buttonByText("移出"));
    expect(apiMocks.removeProjectMember).toHaveBeenCalledWith("p1", LIN);

    // 自己这一行没有「移出项目」（用「退出项目」）。
    await openMenu(row(ME)?.querySelector('[data-testid="project-member-more"]'));
    expect($("project-member-make-member")).not.toBeNull();
    expect($("project-member-remove")).toBeNull();
    apiMocks.updateProjectMember.mockRejectedValueOnce(new ApiClientError(409, "PROJECT_LAST_ADMIN", "项目至少要有一位管理员，请先指定另一位管理员"));
    // 把自己降为成员先确认（复核低 1）。
    apiMocks.updateProjectMember.mockClear();
    await click($("project-member-make-member"));
    expect(apiMocks.updateProjectMember).not.toHaveBeenCalled();
    expect($("confirm-dialog")?.textContent).toContain("把自己设为成员？");
    await click(buttonByText("设为成员"));
    expect(apiMocks.updateProjectMember).toHaveBeenCalledWith("p1", ME, { role: "member" });
    expect($("inline-error")?.textContent).toBe("项目至少要有一位管理员，请先指定另一位管理员");
  });
});

describe("项目设置（成员视角）", () => {
  it("改名、归档置灰并写「只有项目管理员可以修改」；成员页没有添加与行菜单，写明只有管理员能管；可以退出（确认）", async () => {
    const onOpenChange = vi.fn();
    apiMocks.listProjectMembers.mockResolvedValue({ items: [member(LIN, "小林", "admin"), member(ME, "阿明", "member")] });
    await render(<ProjectSettingsDialog project={project({ myRole: "member" })} open onOpenChange={onOpenChange} />);
    expect($("project-settings-dialog")?.dataset["myRole"]).toBe("member");
    expect($("project-settings-admin-only")?.textContent).toBe("只有项目管理员可以修改");
    expect(($("project-settings-name") as HTMLInputElement).disabled).toBe(true);
    expect(($("project-settings-archive") as HTMLButtonElement).disabled).toBe(true);

    await press(tab("members"));
    expect($("project-member-add")).toBeNull();
    expect($$("project-member-more")).toHaveLength(0);
    expect($("project-members-member-note")?.textContent).toBe("只有项目管理员可以添加成员、改角色或移除成员");
    await click($("project-member-leave"));
    expect($("confirm-dialog")?.textContent).toContain("退出「商城」？");
    await click(buttonByText("退出"));
    expect(apiMocks.removeProjectMember).toHaveBeenCalledWith("p1", ME);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(toastTexts(toastMocks.success)).toContain("已退出「商城」");
  });

  it("Lark 看板：成员视角下接入置灰并写旁注；管理员可用", async () => {
    apiMocks.testRequirementsSettings.mockResolvedValue({ reachable: true, features: ["external_board_v1"], version: null });
    await render(<LarkBoardSetting projectId="p1" onLeave={() => undefined} canManage={false} />);
    expect($("lark-board-admin-only")?.textContent).toBe("只有项目管理员可以修改");
    expect(($("lark-board-connect") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => root!.unmount());
    root = null;
    await render(<LarkBoardSetting projectId="p1" onLeave={() => undefined} />);
    expect($("lark-board-admin-only")).toBeNull();
    expect(($("lark-board-connect") as HTMLButtonElement).disabled).toBe(false);
  });

  it("Lark 看板已接入时：成员视角下改字段对应、换表、断开都置灰", async () => {
    apiMocks.testRequirementsSettings.mockResolvedValue({ reachable: true, features: ["external_board_v1"], version: null });
    apiMocks.externalBoard.mockResolvedValue({
      board: {
        id: "board-1",
        projectId: "p1",
        source: "lark",
        site: "lark",
        baseToken: "bascnBase1",
        tableId: "tblReq",
        viewId: null,
        url: "https://acme.larksuite.com/base/bascnBase1?table=tblReq",
        tableName: "需求",
        fieldMapping: { title: "fldTitle", column: "fldStatus" },
        createdBy: { id: ME, displayName: "阿明" },
        updatedBy: { id: ME, displayName: "阿明" },
        createdAt: "2026-10-17T00:00:00.000Z",
        updatedAt: "2026-10-17T00:00:00.000Z",
      },
    });
    await render(<LarkBoardSetting projectId="p1" onLeave={() => undefined} canManage={false} />);
    for (const id of ["lark-board-edit", "lark-board-change", "lark-board-disconnect"]) {
      expect(($(id) as HTMLButtonElement).disabled, id).toBe(true);
    }
    expect($("lark-board-admin-only")?.textContent).toBe("只有项目管理员可以修改");
  });

  it("已归档的项目：成员视角下「恢复」置灰", async () => {
    await render(<ProjectSettingsDialog project={project({ myRole: "member", isArchived: true })} open onOpenChange={() => undefined} />);
    expect(($("project-settings-restore") as HTMLButtonElement).disabled).toBe(true);
  });

  it("从 Lark 页的入口打开时停在「外部看板」页签（initialTab）；云端不支持时回到「常规」", async () => {
    apiMocks.testRequirementsSettings.mockResolvedValue({ reachable: true, features: ["external_board_v1"], version: null });
    await render(<ProjectSettingsDialog project={project()} open initialTab="board" onOpenChange={() => undefined} />);
    expect(tab("board")?.getAttribute("data-state")).toBe("active");
    expect($("lark-board-setting")).not.toBeNull();
    await act(async () => root!.unmount());
    root = null;
    apiMocks.testRequirementsSettings.mockResolvedValue({ reachable: true, features: [], version: null });
    await render(<ProjectSettingsDialog project={project()} open initialTab="board" onOpenChange={() => undefined} />);
    expect(tab("general")?.getAttribute("data-state")).toBe("active");
  });

  it("云端支持外部看板时有「外部看板」页签，里面按角色置灰", async () => {
    apiMocks.testRequirementsSettings.mockResolvedValue({ reachable: true, features: ["external_board_v1"], version: null });
    await render(<ProjectSettingsDialog project={project({ myRole: "member" })} open onOpenChange={() => undefined} />);
    expect($$("project-settings-tab").map((item) => item.dataset["tab"])).toEqual(["general", "members", "ops", "board", "knowledge", "memory"]);
    await press(tab("board"));
    expect(($("lark-board-connect") as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("旧云端与已不在项目里", () => {
  it("没有 myRole（旧云端）：成员页提示升级云端、不去取名单；管理类入口不置灰", async () => {
    const legacy = project();
    delete legacy.myRole;
    await render(<ProjectSettingsDialog project={legacy} open onOpenChange={() => undefined} />);
    expect(($("project-settings-name") as HTMLInputElement).disabled).toBe(false);
    await press(tab("members"));
    expect($("project-members-legacy")?.textContent).toBe("云端版本较旧，升级云端后可以管理成员与角色");
    expect(apiMocks.listProjectMembers).not.toHaveBeenCalled();
  });

  it("成员接口是框架默认的 404（云端没有这个接口）：同样提示升级云端", async () => {
    apiMocks.listProjectMembers.mockRejectedValue(new ApiClientError(404, "NOT_FOUND", "找不到", { remoteRouteMissing: true }));
    await render(<ProjectSettingsDialog project={project()} open onOpenChange={() => undefined} />);
    await press(tab("members"));
    expect($("project-members-legacy")).not.toBeNull();
  });

  it("云端说不存在（已被移出）：写「你已不在这个项目里」", async () => {
    apiMocks.listProjectMembers.mockRejectedValue(new ApiClientError(404, "NOT_FOUND", "找不到"));
    await render(<ProjectSettingsDialog project={project()} open onOpenChange={() => undefined} />);
    await press(tab("members"));
    expect($("project-members-not-member")?.textContent).toBe("你已不在这个项目里");
  });
});

describe("项目设置对话框管的项目（复核低 6）", () => {
  function Target() {
    const target = useProjectSettingsTarget();
    const projects = useQuery(projectsQuery);
    return (
      <div>
        <button type="button" data-testid="open-settings" onClick={() => target.openFor(projects.data?.[0] ?? null, "members")}>open</button>
        <span data-testid="target">{`${String(target.open)}:${target.project?.name ?? "-"}:${target.tab}`}</span>
      </div>
    );
  }

  it("打开时记下项目与页签；项目从列表里没了就关上，之后回来也不自己弹出", async () => {
    apiMocks.listRequirementsProjects.mockResolvedValue({ items: [project()], nextCursor: null });
    await render(<Target />);
    await click($("open-settings"));
    expect($("target")?.textContent).toBe("true:商城:members");
    apiMocks.listRequirementsProjects.mockResolvedValue({ items: [], nextCursor: null });
    await act(async () => queryClient!.invalidateQueries({ queryKey: queryKeys.projects }));
    await flush();
    expect($("target")?.textContent).toBe("false:-:members");
    apiMocks.listRequirementsProjects.mockResolvedValue({ items: [project()], nextCursor: null });
    await act(async () => queryClient!.invalidateQueries({ queryKey: queryKeys.projects }));
    await flush();
    expect($("target")?.textContent).toBe("false:商城:members");
  });
});

describe("负责人候选是项目成员（K7）", () => {
  it("只列项目成员；现在的负责人已不在项目里时仍列出并标「已不在项目里」", async () => {
    await render(
      <AssigneeMenu projectId="p1" assignee={{ id: ZHOU, displayName: "老周" }} currentUserId={ME} onChange={() => undefined}>
        <button type="button" data-testid="assignee-trigger">负责人</button>
      </AssigneeMenu>,
    );
    await click($("assignee-trigger"));
    expect(apiMocks.listProjectMembers).toHaveBeenCalledWith("p1");
    expect(apiMocks.listUsers).not.toHaveBeenCalled();
    expect($("assignee-departed")?.textContent).toContain("老周已不在项目里");
    const options = Array.from(document.querySelectorAll('[cmdk-item=""]')).map((item) => item.textContent ?? "");
    expect(options.some((text) => text.includes("小林"))).toBe(true);
  });

  it("旧云端没有成员接口：退回全站用户", async () => {
    apiMocks.listProjectMembers.mockRejectedValue(new ApiClientError(404, "NOT_FOUND", "找不到", { remoteRouteMissing: true }));
    await render(
      <AssigneeMenu projectId="p1" assignee={null} currentUserId={ME} onChange={() => undefined}>
        <button type="button" data-testid="assignee-trigger">负责人</button>
      </AssigneeMenu>,
    );
    await click($("assignee-trigger"));
    expect(apiMocks.listUsers).toHaveBeenCalled();
    expect(document.body.textContent).toContain("老周");
    expect($("assignee-departed")).toBeNull();
  });
});

describe("会话所属的项目已不在我的项目列表里（4.6）", () => {
  function Probe({ ids }: { ids: string[] }) {
    useQuery(projectsQuery);
    const left = useLeftProjectCheck();
    return <div data-testid="probe">{ids.map((id) => `${id}:${String(left(id))}`).join(",")}</div>;
  }

  it("项目不在列表里、且本机为当前服务器记着它的目录关联才标；别的服务器的项目不误标", async () => {
    apiMocks.listRequirementsProjects.mockResolvedValue({ items: [project()], nextCursor: null });
    apiMocks.listRequirementsMappings.mockResolvedValue({ items: [{ remoteProjectId: "p1" }, { remoteProjectId: "p-gone" }] });
    await render(<Probe ids={["p1", "p-gone", "p-other-server"]} />);
    expect($("probe")?.textContent).toBe("p1:false,p-gone:true,p-other-server:false");
  });
});

describe("没有加入任何项目", () => {
  it("说明请项目管理员加进来或新建项目", async () => {
    await render(<NoProjectsNotice />);
    expect($("no-projects-notice")?.textContent).toContain("你还没有加入任何项目");
    expect($("no-projects-notice")?.textContent).toContain("请项目管理员把你加进来，或新建一个项目。");
    applyLocalePreference("en");
    expect(messagesFor("en").projectMembers.noProjects.body).toBe("Ask a project admin to add you, or create a new project.");
  });
});

describe("推来 project.members_changed", () => {
  const event = (userId: string): RequirementsEventDto => ({ id: "e1", type: "project.members_changed", projectId: "p1", userId, occurredAt: "2026-10-25T00:00:00.000Z" });

  function Projects() {
    const projects = useQuery(projectsQuery);
    return <div data-testid="projects">{(projects.data ?? []).map((item) => item.name).join(",")}</div>;
  }

  it("解析认得这个事件", () => {
    expect(parseRequirementsEvent(JSON.stringify(event(ME)))).toMatchObject({ type: "project.members_changed", userId: ME });
  });

  it("当事人是我、项目从列表里没了：提示「你已不在「商城」里」；成员名单失效", async () => {
    apiMocks.listRequirementsProjects.mockResolvedValue({ items: [project()], nextCursor: null });
    await render(<Projects />);
    queryClient!.setQueryData(queryKeys.settings, await apiMocks.requirementsSettings());
    queryClient!.setQueryData(["project-members", "p1", "list"], { legacy: false, items: [] });
    expect($("projects")?.textContent).toBe("商城");
    apiMocks.listRequirementsProjects.mockResolvedValue({ items: [], nextCursor: null });
    await act(async () => invalidateForEvent(queryClient!, event(ME)));
    await flush();
    expect($("projects")?.textContent).toBe("");
    expect(toastTexts(toastMocks.warning)).toContain("你已不在「商城」里");
    expect(queryClient!.getQueryState(["project-members", "p1", "list"])?.isInvalidated).toBe(true);
  });

  it("推送比自己退出后的刷新晚到（项目已不在列表里）：照样用掉退出记号，不留到之后（复核低 2）", async () => {
    apiMocks.listRequirementsProjects.mockResolvedValue({ items: [], nextCursor: null });
    await render(<Projects />);
    queryClient!.setQueryData(queryKeys.settings, await apiMocks.requirementsSettings());
    markLeaving("p1");
    await act(async () => invalidateForEvent(queryClient!, event(ME)));
    await flush();
    expect(consumeLeaving("p1")).toBe(false);
    expect(toastMocks.warning).not.toHaveBeenCalled();
  });

  it("自己点的退出不再提示；被加入时提示「你已加入」；别人的变动不重取我的项目列表", async () => {
    apiMocks.listRequirementsProjects.mockResolvedValue({ items: [project()], nextCursor: null });
    await render(<Projects />);
    queryClient!.setQueryData(queryKeys.settings, await apiMocks.requirementsSettings());
    markLeaving("p1");
    apiMocks.listRequirementsProjects.mockResolvedValue({ items: [], nextCursor: null });
    await act(async () => invalidateForEvent(queryClient!, event(ME)));
    await flush();
    expect(toastMocks.warning).not.toHaveBeenCalled();

    apiMocks.listRequirementsProjects.mockResolvedValue({ items: [project()], nextCursor: null });
    await act(async () => invalidateForEvent(queryClient!, event(ME)));
    await flush();
    expect(toastTexts(toastMocks.toast)).toContain("你已加入「商城」");

    apiMocks.listRequirementsProjects.mockClear();
    await act(async () => invalidateForEvent(queryClient!, event(LIN)));
    await flush();
    expect(apiMocks.listRequirementsProjects).not.toHaveBeenCalled();
  });
});

describe("文字（中英）", () => {
  it("讨论里的「Agent 已停止共享」按看的人的语言写", () => {
    const message = {
      body: "fallback",
      system: { kind: "agent_share_closed", params: { agentId: "a1", ownerName: "老周", deviceName: "MacBook", agentKind: "codex", reason: "owner_left_project" } },
    } as unknown as Pick<RoomMessageDto, "body" | "system">;
    expect(systemMessageText(message, messagesFor("zh-CN"))).toBe("老周 的 Codex · MacBook 已停止在这里共享：老周 已不在这个项目里");
    expect(systemMessageText(message, messagesFor("en"))).toBe("老周's Codex · MacBook is no longer shared here: 老周 is no longer a member of this project");
  });

  it("成员变动：加入、自己加入、移出、退出、改角色", () => {
    const zh = messagesFor("zh-CN");
    const en = messagesFor("en");
    const actor = { id: ME, displayName: "阿明" };
    const snap = (role: "admin" | "member") => ({ userId: LIN, displayName: "小林", role });
    expect(memberActivityText({ action: "project_member.added", actor, resourceId: LIN, before: null, after: snap("member") }, zh)).toBe("阿明 把 小林 加为成员");
    expect(memberActivityText({ action: "project_member.added", actor, resourceId: ME, before: null, after: { userId: ME, displayName: "阿明", role: "admin" } }, zh)).toBe("阿明 加入了项目（管理员）");
    expect(memberActivityText({ action: "project_member.removed", actor, resourceId: LIN, before: snap("member"), after: null }, zh)).toBe("阿明 把 小林 移出了项目");
    expect(memberActivityText({ action: "project_member.left", actor: { id: LIN, displayName: "小林" }, resourceId: LIN, before: snap("member"), after: null }, zh)).toBe("小林 退出了项目");
    expect(memberActivityText({ action: "project_member.role_changed", actor, resourceId: LIN, before: snap("member"), after: snap("admin") }, zh)).toBe("阿明 把 小林 从成员改为管理员");
    expect(memberActivityText({ action: "project_member.added", actor, resourceId: LIN, before: null, after: snap("admin") }, en)).toBe("阿明 added 小林 as an admin");
    expect(memberActivityText({ action: "project_member.role_changed", actor, resourceId: LIN, before: snap("admin"), after: snap("member") }, en)).toBe("阿明 changed 小林 from admin to member");
  });

  it("成员加入说明按 joinMethod（direct / invitation / link；缺省按 direct）中英文案", () => {
    const zh = messagesFor("zh-CN").projectMembers.tab;
    const en = messagesFor("en").projectMembers.tab;
    const inviter = { id: ME, displayName: "阿明" };
    expect(memberJoinedText({ userId: LIN, addedBy: inviter }, "12月13日", zh)).toBe("12月13日 由阿明加入");
    expect(memberJoinedText({ userId: LIN, addedBy: inviter, joinMethod: "direct" }, "12月13日", zh)).toBe("12月13日 由阿明加入");
    expect(memberJoinedText({ userId: LIN, addedBy: inviter, joinMethod: "invitation" }, "12月13日", zh)).toBe("12月13日 接受了阿明的邀请");
    expect(memberJoinedText({ userId: ZHOU, addedBy: inviter, joinMethod: "link" }, "12月13日", zh)).toBe("12月13日 通过邀请链接加入");
    expect(memberJoinedText({ userId: LIN, addedBy: inviter, joinMethod: "invitation" }, "Dec 13, 2026", en)).toBe("Accepted 阿明's invitation on Dec 13, 2026");
    expect(memberJoinedText({ userId: ZHOU, addedBy: inviter, joinMethod: "link" }, "Dec 13, 2026", en)).toBe("Joined via invite link on Dec 13, 2026");
  });
});

describe("项目邀请与邀请链接（project_invitations_v1）", () => {
  beforeEach(() => {
    apiMocks.testRequirementsSettings.mockResolvedValue({
      reachable: true,
      features: ["project_invitations_v1"],
      version: null,
    });
  });

  const typeSearch = (value: string) =>
    act(async () => {
      const input = $("project-member-search") as HTMLInputElement;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

  it("服务端搜索：输入防抖后带 q 与 limit: 20 查询，支持加载更多，已是成员标「已是成员」且不可选", async () => {
    apiMocks.listUsers.mockImplementation(async (query: { q?: string; limit?: number; cursor?: string } = {}) => {
      if (query.q === "小" && query.cursor === "cur-2") {
        return { items: [{ id: "u-li", displayName: "小李", loginName: "xiaoli" }], nextCursor: null };
      }
      if (query.q === "小") {
        return {
          items: [
            { id: LIN, displayName: "小林", loginName: "lin" },
            { id: "u-wang", displayName: "小王", loginName: "wang" },
          ],
          nextCursor: "cur-2",
        };
      }
      return {
        items: [
          { id: ME, displayName: "阿明", loginName: "aming" },
          { id: LIN, displayName: "小林", loginName: "lin" },
          { id: ZHOU, displayName: "老周", loginName: "zhou" },
        ],
        nextCursor: null,
      };
    });

    await render(<ProjectSettingsDialog project={project()} open onOpenChange={() => undefined} />);
    await press(tab("members"));
    await click($("project-member-add"));
    expect(apiMocks.listUsers).toHaveBeenCalledWith({ limit: 20 });

    apiMocks.listUsers.mockClear();
    await typeSearch("小");
    // 防抖期间不会立刻发请求。
    expect(apiMocks.listUsers).not.toHaveBeenCalled();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    await flush();
    expect(apiMocks.listUsers).toHaveBeenCalledWith({ q: "小", limit: 20 });

    const linItem = $$("project-member-candidate").find((item) => item.dataset["userId"] === LIN)!;
    expect(linItem.dataset["alreadyMember"]).toBe("true");
    expect(linItem.textContent).toContain("已是成员");
    await click(linItem);
    expect(($("project-member-add-submit") as HTMLButtonElement).disabled).toBe(true);
    expect(($("project-member-invite-submit") as HTMLButtonElement).disabled).toBe(true);

    // 下一页游标：点「加载更多」带 cursor 拉下一页并追加。
    expect($("project-member-search-more")).not.toBeNull();
    await click($("project-member-search-more"));
    expect(apiMocks.listUsers).toHaveBeenCalledWith({ q: "小", limit: 20, cursor: "cur-2" });
    expect($$("project-member-candidate").map((item) => item.dataset["userId"])).toEqual([LIN, "u-wang", "u-li"]);
    expect($("project-member-search-more")).toBeNull();
  });

  it("发送邀请与直接添加两条路径，返回 alreadyMember: true 时提示「{名字}已是成员」", async () => {
    await render(<ProjectSettingsDialog project={project()} open onOpenChange={() => undefined} />);
    await press(tab("members"));

    // 1. 发送邀请
    await click($("project-member-add"));
    expect($("project-member-add-submit")?.textContent).toBe("直接添加");
    expect($("project-member-invite-submit")?.textContent).toContain("发送邀请");
    const zhouItem = () => $$("project-member-candidate").find((item) => item.dataset["userId"] === ZHOU)!;
    await click(zhouItem());
    await click(Array.from($("project-member-add-role")!.querySelectorAll("button")).find((button) => button.textContent === "管理员"));
    await click($("project-member-invite-submit"));
    expect(apiMocks.createProjectInvitation).toHaveBeenCalledWith("p1", { userId: ZHOU, role: "admin" });
    expect(toastTexts(toastMocks.success)).toContain("已向 老周 发送管理员邀请");

    // 2. alreadyMember: true 提示
    apiMocks.createProjectInvitation.mockResolvedValueOnce({ alreadyMember: true, member: member(ZHOU, "老周", "member") });
    await click($("project-member-add"));
    await click(zhouItem());
    await click($("project-member-invite-submit"));
    expect(toastTexts(toastMocks.toast)).toContain("老周已是成员");

    // 3. 直接添加
    await click($("project-member-add"));
    await click(zhouItem());
    await click($("project-member-add-submit"));
    expect(apiMocks.addProjectMember).toHaveBeenCalledWith("p1", { userId: ZHOU, role: "member" });
    expect(toastTexts(toastMocks.success)).toContain("已把 老周 加为成员");
  });

  it("待接受的邀请区块：有邀请时管理员可见、支持撤回待接受；已拒绝无撤回；普通成员不可见", async () => {
    const pendingItem = invitation({ id: "inv-pending", invitee: { id: "u-wang", displayName: "小王", loginName: "wang" }, status: "pending", role: "member" });
    const declinedItem = invitation({ id: "inv-declined", invitee: { id: ZHOU, displayName: "老周", loginName: "zhou" }, status: "declined", role: "admin" });
    apiMocks.listProjectInvitations.mockResolvedValue({ items: [pendingItem, declinedItem] });

    await render(<ProjectSettingsDialog project={project()} open onOpenChange={() => undefined} />);
    await press(tab("members"));
    const section = $("project-invitations-section")!;
    expect(section).not.toBeNull();
    expect(section.textContent).toContain("待接受的邀请 · 2");

    const pendingRow = section.querySelector<HTMLElement>('[data-testid="project-invitation-row"][data-invitation-id="inv-pending"]')!;
    expect(pendingRow.textContent).toContain("小王");
    expect(pendingRow.textContent).toContain("wang");
    expect(pendingRow.textContent).toContain("阿明");
    expect(pendingRow.querySelector('[data-testid="project-invitation-status"]')?.textContent).toBe("待接受");
    expect(pendingRow.querySelector('[data-testid="project-invitation-revoke"]')).not.toBeNull();

    const declinedRow = section.querySelector<HTMLElement>('[data-testid="project-invitation-row"][data-invitation-id="inv-declined"]')!;
    expect(declinedRow.querySelector('[data-testid="project-invitation-status"]')?.textContent).toBe("已拒绝");
    expect(declinedRow.querySelector('[data-testid="project-invitation-revoke"]')).toBeNull();

    apiMocks.listProjectInvitations.mockResolvedValue({ items: [declinedItem] });
    await click(pendingRow.querySelector('[data-testid="project-invitation-revoke"]'));
    expect(apiMocks.revokeProjectInvitation).toHaveBeenCalledWith("p1", "inv-pending");
    expect(toastTexts(toastMocks.success)).toContain("已撤回对 小王 的邀请");
    expect($$("project-invitation-row").map((el) => el.dataset["invitationId"])).toEqual(["inv-declined"]);

    // 成员视角不显示邀请区块与邀请链接按钮，也不调 listProjectInvitations。
    await act(async () => root!.unmount());
    root = null;
    apiMocks.listProjectInvitations.mockClear();
    await render(<ProjectSettingsDialog project={project({ myRole: "member" })} open onOpenChange={() => undefined} />);
    await press(tab("members"));
    expect($("project-invitations-section")).toBeNull();
    expect($("project-invite-link-open")).toBeNull();
    expect(apiMocks.listProjectInvitations).not.toHaveBeenCalled();
  });

  it("邀请链接对话框：生成、完整地址拼接与复制、重新生成确认、作废确认、显示加入人数", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    apiMocks.requirementsSettings.mockResolvedValue({
      configured: true,
      baseUrl: "https://cloud.test/",
      session: { user: { id: ME, displayName: "阿明", loginName: "aming", createdAt: "2026-10-01T00:00:00.000Z" }, expiresAt: "2030-01-01T00:00:00.000Z" },
      mappingCount: 1,
    });
    apiMocks.getProjectInviteLink.mockResolvedValue({ link: null });

    await render(<ProjectSettingsDialog project={project()} open onOpenChange={() => undefined} />);
    await press(tab("members"));
    await click($("project-invite-link-open"));

    const dialog = $("project-invite-link-dialog")!;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain("拿到链接的人都能以「成员」加入，直到你作废它");
    expect($("project-invite-link-create")).not.toBeNull();

    // 生成链接
    const firstLink = inviteLink({ code: "k3JxAbCdEfGhIjKlMnOpQrStUv", joinedCount: 2 });
    apiMocks.createProjectInviteLink.mockResolvedValueOnce(firstLink);
    apiMocks.getProjectInviteLink.mockResolvedValue({ link: firstLink });
    await click($("project-invite-link-create"));
    expect(apiMocks.createProjectInviteLink).toHaveBeenCalledWith("p1");
    expect($("project-invite-link-url")?.textContent).toBe("https://cloud.test/join/k3JxAbCdEfGhIjKlMnOpQrStUv");
    expect($("project-invite-link-meta")?.textContent).toContain("阿明");
    expect($("project-invite-link-meta")?.textContent).toContain("已有 2 人通过它加入");

    // 复制完整地址
    await click($("project-invite-link-copy"));
    expect(writeText).toHaveBeenCalledWith("https://cloud.test/join/k3JxAbCdEfGhIjKlMnOpQrStUv");
    expect(toastTexts(toastMocks.success)).toContain("已复制邀请链接");

    // 重新生成（需确认）
    const nextLink = inviteLink({ id: "link-2", code: "z9YwVuTsRqPoNmLkJiHgFeDcBa", joinedCount: 0 });
    apiMocks.createProjectInviteLink.mockClear();
    apiMocks.createProjectInviteLink.mockResolvedValueOnce(nextLink);
    apiMocks.getProjectInviteLink.mockResolvedValue({ link: nextLink });
    await click($("project-invite-link-regenerate"));
    expect(apiMocks.createProjectInviteLink).not.toHaveBeenCalled();
    expect($("confirm-dialog")?.textContent).toContain("旧链接会立刻失效");
    await click($("confirm-dialog")!.querySelector('button[data-variant="danger"]'));
    expect(apiMocks.createProjectInviteLink).toHaveBeenCalledWith("p1");
    expect($("project-invite-link-url")?.textContent).toBe("https://cloud.test/join/z9YwVuTsRqPoNmLkJiHgFeDcBa");
    expect($("project-invite-link-meta")?.textContent).toContain("已有 0 人通过它加入");

    // 作废（需确认）
    apiMocks.getProjectInviteLink.mockResolvedValue({ link: null });
    await click($("project-invite-link-revoke"));
    expect(apiMocks.revokeProjectInviteLink).not.toHaveBeenCalled();
    expect($("confirm-dialog")?.textContent).toContain("作废邀请链接");
    await click($("confirm-dialog")!.querySelector('button[data-variant="danger"]'));
    expect(apiMocks.revokeProjectInviteLink).toHaveBeenCalledWith("p1");
    expect($("project-invite-link-create")).not.toBeNull();
    expect($("project-invite-link-url")).toBeNull();
  });

  it("成员行在界面上按 joinMethod 显示三种加入说明", async () => {
    apiMocks.listProjectMembers.mockResolvedValue({
      items: [
        member(ME, "阿明", "admin", null, "direct"),
        member(LIN, "小林", "member", { id: ME, displayName: "阿明" }, "invitation"),
        member(ZHOU, "老周", "member", { id: ME, displayName: "阿明" }, "link"),
      ],
    });
    await render(<ProjectSettingsDialog project={project()} open onOpenChange={() => undefined} />);
    await press(tab("members"));
    expect(row(LIN)?.textContent).toContain("接受了阿明的邀请");
    expect(row(ZHOU)?.textContent).toContain("通过邀请链接加入");
  });

  it("buildInviteLinkUrl 去掉末尾斜杠并保留路径前缀", () => {
    expect(buildInviteLinkUrl("https://suduo.example.com/", "abc123")).toBe("https://suduo.example.com/join/abc123");
    expect(buildInviteLinkUrl("https://example.com/suduo/", "abc123")).toBe("https://example.com/suduo/join/abc123");
  });

  it("实时 project.invitations_changed：解析认得该事件并重取邀请列表与邀请链接", async () => {
    const event: RequirementsEventDto = {
      id: "e-inv-1",
      type: "project.invitations_changed",
      projectId: "p1",
      userId: ZHOU,
      occurredAt: "2026-12-14T00:00:00.000Z",
    };
    expect(parseRequirementsEvent(JSON.stringify(event))).toMatchObject({ type: "project.invitations_changed", projectId: "p1", userId: ZHOU });

    await render(<div />);
    queryClient!.setQueryData(projectMemberKeys.invitations("p1"), { items: [] });
    queryClient!.setQueryData(projectMemberKeys.inviteLink("p1"), { link: null });
    queryClient!.setQueryData(projectMemberKeys.list("p1"), { legacy: false, items: [] });
    onInvitationsChanged(queryClient!, event);
    expect(queryClient!.getQueryState(projectMemberKeys.invitations("p1"))?.isInvalidated).toBe(true);
    expect(queryClient!.getQueryState(projectMemberKeys.inviteLink("p1"))?.isInvalidated).toBe(true);
    expect(queryClient!.getQueryState(projectMemberKeys.list("p1"))?.isInvalidated).toBe(false);
  });
});
