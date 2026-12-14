// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { EventEnvelope, JsonValue, LocalSessionShareDto, MessageRoomSourceDto, SessionDto } from "@suduo/client-contracts";
import type { RoomDto } from "@suduo/cloud-contracts";
import { act, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { historyPage } from "./fixtures/history-page.js";
import { TooltipProvider } from "@/components/ui/tooltip";

const apiMocks = vi.hoisted(() => ({
  sessionEventsHistory: vi.fn(),
  getSession: vi.fn(),
  getSettings: vi.fn(),
  listApprovals: vi.fn(),
  listChanges: vi.fn(),
  listFiles: vi.fn(),
  getSessionContext: vi.fn(),
  listRequirementAttachments: vi.fn(),
  readFile: vi.fn(),
  decideApproval: vi.fn(),
  requirementAttachmentDownloadUrl: (id: string) => `/api/v2/attachments/${id}/content`,
  listProjects: vi.fn(),
  listSkills: vi.fn(),
  modelProvider: vi.fn(),
  agentSettings: vi.fn(),
  openTargets: vi.fn(),
  interrupt: vi.fn(),
  sendMessage: vi.fn(),
  getRequirement: vi.fn(),
  gitStatus: vi.fn(),
  gitCheckpoints: vi.fn(),
  listLocalAgents: vi.fn(),
  listLocalAgentsDetected: vi.fn(),
  getSessionAiRules: vi.fn(),
  getAiActivityReporting: vi.fn(),
  delegatedBy: vi.fn(),
  sessionMembers: vi.fn(),
  trialOfSession: vi.fn(),
  listProjectRooms: vi.fn(),
  listSessionRoomShares: vi.fn(),
  shareSessionToRoom: vi.fn(),
  updateSessionRoomShare: vi.fn(),
  closeSessionRoomShare: vi.fn(),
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
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => <a {...(rest as object)}>{children}</a>,
  useNavigate: () => vi.fn(),
}));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn() }),
  Toaster: () => null,
}));

import { SessionRuntime } from "../src/app/SessionRuntime.js";
import { lastManualUserText, projectEvents } from "../src/event-projection/reducer.js";
import { SessionRoomShareBanner } from "../src/features/sessions/SessionRoomShareBanner.js";
import { ShareSessionToRoomDialog } from "../src/features/sessions/ShareSessionToRoomDialog.js";
import { defaultRoomIdOf } from "../src/features/sessions/share-room.js";
import { ConversationStream } from "../src/features/sessions/stream/ConversationStream.js";
import { applyLocalePreference } from "../src/i18n/locale.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
  close(): void {}
}

function makeSession(patch: Partial<SessionDto> = {}): SessionDto {
  return {
    id: "s1",
    projectId: "p1",
    title: "导出接口",
    agentId: "claude-code",
    agent: { id: "claude-code", displayName: "Claude Code", capabilities: ["model_switch"] },
    kind: "normal",
    state: "active",
    purpose: "general",
    approvalMode: "ask",
    createdAt: 1,
    updatedAt: 1,
    lastActivityAt: null,
    version: 1,
    threads: [],
    ...patch,
  };
}

function makeRoom(patch: Partial<RoomDto> = {}): RoomDto {
  return {
    id: "room-default",
    projectId: "rp-1",
    kind: "project_default",
    name: "订单中心",
    requirement: null,
    externalItem: null,
    lastSeq: 1,
    archivedAt: null,
    createdBy: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    memberCount: 3,
    viewer: { joined: true, lastReadSeq: 1, unreadCount: 0, unreadMentionCount: 0 },
    lastMessage: null,
    ...patch,
  };
}

function makeShare(patch: Partial<LocalSessionShareDto> = {}): LocalSessionShareDto {
  return {
    id: "share-1",
    sessionId: "s1",
    roomId: "room-default",
    roomName: "订单中心",
    remoteShareId: "remote-share-1",
    listed: true,
    active: true,
    createdAt: 1_700_000_000_000,
    closedAt: null,
    remote: {
      id: "remote-share-1",
      roomId: "room-default",
      owner: { id: "u-owner", displayName: "陈思远" },
      agent: { id: "a1", owner: { id: "u-owner", displayName: "陈思远" }, kind: "claude-code", deviceName: "Mac", online: true },
      name: "导出接口",
      requirement: null,
      listed: true,
      startedAt: "2026-12-01T08:00:00.000Z",
      expiresAt: null,
      closedAt: null,
      closedReason: null,
    },
    ...patch,
  };
}

function envelope(seq: number, type: string, payload: JsonValue, turnId: string | null = null): EventEnvelope<string, JsonValue> {
  return {
    schemaVersion: 1,
    seq,
    eventId: `evt-${String(seq)}`,
    sessionId: "s1",
    source: "suduo:api",
    type,
    payload,
    threadRef: null,
    turnRef: turnId === null ? null : { threadId: "t1", turnId },
    ts: 1_700_000_000_000 + seq * 1_000,
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function render(element: ReactElement): Promise<HTMLDivElement> {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root?.render(
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>{element}</TooltipProvider>
      </QueryClientProvider>,
    );
  });
  return container;
}

async function settle(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function openDropdown(trigger: HTMLElement): Promise<void> {
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }));
    trigger.click();
  });
  await settle();
}

async function typeInput(element: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

const REQUIREMENT_CONTEXT = {
  sessionId: "s1",
  kind: "requirement" as const,
  contextMode: "tools" as const,
  remoteProjectId: "rp-1",
  requirement: { remoteRequirementId: "req-1", number: 88, title: "导出接口", startVersion: 1, startedAt: 1 },
};

const PROJECT_CONTEXT = {
  sessionId: "s1",
  kind: "project" as const,
  contextMode: "tools" as const,
  remoteProjectId: "rp-1",
  requirement: null,
};

beforeEach(() => {
  applyLocalePreference("zh-CN");
  window.localStorage.clear();
  MockEventSource.instances = [];
  cacheMocks.loadEventCache.mockReturnValue([]);
  apiMocks.sessionEventsHistory.mockResolvedValue(historyPage());
  apiMocks.getSession.mockResolvedValue(makeSession());
  apiMocks.getSettings.mockResolvedValue({ approvalModeLocked: false });
  apiMocks.listApprovals.mockResolvedValue({ items: [] });
  apiMocks.listChanges.mockResolvedValue({ items: [], additions: 0, deletions: 0 });
  apiMocks.listFiles.mockResolvedValue({ entries: [] });
  apiMocks.getSessionContext.mockResolvedValue(REQUIREMENT_CONTEXT);
  apiMocks.getRequirement.mockResolvedValue({ id: "req-1", number: 88, title: "导出接口", status: "draft", version: 1 });
  apiMocks.listRequirementAttachments.mockResolvedValue({ items: [], requirementVersion: 1 });
  apiMocks.listProjects.mockResolvedValue({ items: [{ id: "p1", rootPath: "/repo" }] });
  apiMocks.listSkills.mockResolvedValue({ items: [] });
  apiMocks.gitStatus.mockResolvedValue({ available: false, repo: false, branch: null, dirty: 0, autoCheckpoint: false });
  apiMocks.gitCheckpoints.mockResolvedValue({ items: [] });
  apiMocks.modelProvider.mockResolvedValue(null);
  apiMocks.agentSettings.mockResolvedValue(null);
  apiMocks.openTargets.mockResolvedValue({ targets: ["open"] });
  apiMocks.listLocalAgents.mockResolvedValue({ agents: [] });
  apiMocks.listLocalAgentsDetected.mockResolvedValue({ agents: [] });
  apiMocks.getSessionAiRules.mockResolvedValue(null);
  apiMocks.getAiActivityReporting.mockResolvedValue({ enabled: false });
  apiMocks.delegatedBy.mockResolvedValue({ item: null });
  apiMocks.sessionMembers.mockResolvedValue({
    lead: { sessionId: "s1", title: "导出接口", agentId: "claude-code", agentName: "Claude Code", model: null, workMode: "solo", running: false, pendingApprovals: 0, activity: null, contextUsage: null },
    workers: [],
    delegationCount: 0,
  });
  apiMocks.trialOfSession.mockResolvedValue({ trialId: null });
  apiMocks.listProjectRooms.mockResolvedValue({ items: [makeRoom()] });
  apiMocks.listSessionRoomShares.mockResolvedValue({ items: [] });
  apiMocks.shareSessionToRoom.mockResolvedValue(makeShare());
  apiMocks.closeSessionRoomShare.mockResolvedValue(makeShare({ active: false }));
  vi.stubGlobal("EventSource", MockEventSource);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }));
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("会话头「共享到…」菜单项出现条件", () => {
  it("需求主会话 + 功能标志开启：同时显示「共享到讨论…」与需求共享项", async () => {
    await render(<SessionRuntime projectId="p1" sessionId="s1" sessionSharesEnabled={true} />);
    await settle();

    const trigger = document.querySelector<HTMLElement>('[data-testid="share-session"]');
    expect(trigger).not.toBeNull();
    await openDropdown(trigger!);

    expect(document.querySelector('[data-testid="share-to-room"]')?.textContent).toBe("共享到讨论…");
    expect(document.querySelector('[data-testid="share-write-handoff"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="share-snapshot"]')).not.toBeNull();
  });

  it("项目主会话 + 功能标志开启：可打开共享菜单，只有「共享到讨论…」，不含需求相关项", async () => {
    apiMocks.getSessionContext.mockResolvedValue(PROJECT_CONTEXT);
    await render(<SessionRuntime projectId="p1" sessionId="s1" sessionSharesEnabled={true} />);
    await settle();

    const trigger = document.querySelector<HTMLElement>('[data-testid="share-session"]');
    expect(trigger).not.toBeNull();
    await openDropdown(trigger!);

    expect(document.querySelector('[data-testid="share-to-room"]')?.textContent).toBe("共享到讨论…");
    expect(document.querySelector('[data-testid="share-handoff"]')).toBeNull();
    expect(document.querySelector('[data-testid="share-write-handoff"]')).toBeNull();
    expect(document.querySelector('[data-testid="share-snapshot"]')).toBeNull();
    expect(document.querySelector('[data-testid="share-reporting"]')).toBeNull();
  });

  it("功能标志关闭：需求会话不含「共享到讨论…」，项目会话不显示共享菜单", async () => {
    await render(<SessionRuntime projectId="p1" sessionId="s1" sessionSharesEnabled={false} />);
    await settle();

    const trigger = document.querySelector<HTMLElement>('[data-testid="share-session"]');
    expect(trigger).not.toBeNull();
    await openDropdown(trigger!);
    expect(document.querySelector('[data-testid="share-to-room"]')).toBeNull();
    expect(document.querySelector('[data-testid="share-write-handoff"]')).not.toBeNull();

    await act(async () => root?.unmount());
    container?.remove();
    document.body.innerHTML = "";

    apiMocks.getSessionContext.mockResolvedValue(PROJECT_CONTEXT);
    await render(<SessionRuntime projectId="p1" sessionId="s1" sessionSharesEnabled={false} />);
    await settle();
    expect(document.querySelector('[data-testid="share-session"]')).toBeNull();
  });

  it("子会话、评审、试做、房间任务、已归档会话：即使功能标志开启也不显示「共享到讨论…」", async () => {
    for (const patch of [
      { relation: "delegate" as const },
      { relation: "review" as const },
      { relation: "trial" as const },
      { kind: "room_task" as const },
      { state: "archived" as const },
    ]) {
      apiMocks.listSessionRoomShares.mockClear();
      apiMocks.getSession.mockResolvedValue(makeSession(patch));
      await render(<SessionRuntime projectId="p1" sessionId="s1" sessionSharesEnabled={true} />);
      await settle();

      const trigger = document.querySelector<HTMLElement>('[data-testid="share-session"]');
      if (trigger !== null) {
        await openDropdown(trigger);
      }
      expect(document.querySelector('[data-testid="share-to-room"]')).toBeNull();
      expect(apiMocks.listSessionRoomShares).not.toHaveBeenCalled();

      await act(async () => root?.unmount());
      container?.remove();
      document.body.innerHTML = "";
    }
  });
});

describe("共享对话框：默认选中讨论、参数提交、四条说明与已开共享管理", () => {
  const defaultRoom = makeRoom({ id: "room-default", kind: "project_default", name: "订单中心" });
  const reqRoom = makeRoom({
    id: "room-req-88",
    kind: "requirement",
    name: "REQ-88 导出接口讨论",
    requirement: { id: "req-1", number: 88, title: "导出接口" },
  });
  const archivedReqRoom = makeRoom({
    id: "room-req-archived",
    kind: "requirement",
    name: "已归档需求讨论",
    archivedAt: "2026-11-30T00:00:00.000Z",
    requirement: { id: "req-2", number: 89, title: "旧需求" },
  });

  it("需求会话默认选关联的需求讨论，没有（或已归档）时退回项目默认讨论", () => {
    expect(defaultRoomIdOf([defaultRoom, reqRoom], { requirementId: "req-1" })).toBe("room-req-88");
    expect(defaultRoomIdOf([defaultRoom, reqRoom], { requirementId: "req-missing" })).toBe("room-default");
    expect(defaultRoomIdOf([defaultRoom, archivedReqRoom], { requirementId: "req-2" })).toBe("room-default");
    expect(defaultRoomIdOf([defaultRoom, reqRoom], { requirementId: null })).toBe("room-default");
  });

  it("渲染默认讨论、默认会话名、四条说明（含 Agent 名），改名改时长「今天」后提交正确参数", async () => {
    const onChanged = vi.fn();
    const onOpenChange = vi.fn();
    await render(
      <ShareSessionToRoomDialog
        session={makeSession()}
        rooms={[defaultRoom, reqRoom]}
        requirementId="req-1"
        shares={[]}
        open={true}
        onOpenChange={onOpenChange}
        onChanged={onChanged}
      />,
    );
    await settle();

    // 默认选中需求讨论
    const select = document.querySelector<HTMLElement>('[data-testid="share-room-select"]');
    expect(select?.getAttribute("data-room-id")).toBe("room-req-88");

    // 默认名字是会话标题
    const nameInput = document.querySelector<HTMLInputElement>('[data-testid="share-room-name"]');
    expect(nameInput?.value).toBe("导出接口");

    // 四条说明齐全，且带出 Agent 名字
    const noticeText = document.querySelector('[data-testid="share-room-notice"]')?.textContent ?? "";
    expect(noticeText).toContain("讨论里的人能 @ 它做任何事，权限和工具与你自己用时一样");
    expect(noticeText).toContain("它过去的对话可能随回答出现在讨论里");
    expect(noticeText).toContain("回答和执行过程会存到团队服务器");
    expect(noticeText).toContain("用的是你的 Claude Code 账号和额度");

    // 修改名字、选「今天」并提交
    await typeInput(nameInput!, "导出接口排查");
    const todayRadio = document.querySelector<HTMLButtonElement>('[data-testid="share-room-duration"][data-duration="today"]');
    expect(todayRadio).not.toBeNull();
    await act(async () => {
      todayRadio!.click();
    });

    const confirmButton = document.querySelector<HTMLButtonElement>('[data-testid="share-room-confirm"]');
    await act(async () => {
      confirmButton!.click();
    });
    await settle();

    expect(apiMocks.shareSessionToRoom).toHaveBeenCalledTimes(1);
    const [sessionIdArg, bodyArg] = apiMocks.shareSessionToRoom.mock.calls[0]!;
    expect(sessionIdArg).toBe("s1");
    expect(bodyArg.roomId).toBe("room-req-88");
    expect(bodyArg.name).toBe("导出接口排查");
    expect(bodyArg.duration).toBe("today");
    expect(bodyArg.listed).toBe(true);
    expect(typeof bodyArg.expiresAt).toBe("string");
    const expiresDate = new Date(bodyArg.expiresAt);
    expect(expiresDate.getHours()).toBe(23);
    expect(expiresDate.getMinutes()).toBe(59);
    expect(expiresDate.getSeconds()).toBe(59);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("选择「2 小时」提交时不传 expiresAt；下方列出已开共享并可逐条关闭", async () => {
    const onChanged = vi.fn();
    const shares: LocalSessionShareDto[] = [
      makeShare({ id: "sh-1", roomId: "room-default", roomName: "订单中心", active: true, listed: true }),
      makeShare({ id: "sh-unlisted", roomId: "room-req-88", roomName: "隐藏", active: true, listed: false }),
      makeShare({ id: "sh-closed", roomId: "room-req-88", roomName: "已关闭", active: false, listed: true }),
    ];
    await render(
      <ShareSessionToRoomDialog
        session={makeSession()}
        rooms={[defaultRoom, reqRoom]}
        shares={shares}
        open={true}
        onOpenChange={vi.fn()}
        onChanged={onChanged}
      />,
    );
    await settle();

    // 已开共享列表只显示 active && listed 的那一条
    const rows = document.querySelectorAll('[data-testid="session-share-item"]');
    expect(rows.length).toBe(1);
    expect(rows[0]?.getAttribute("data-share-id")).toBe("sh-1");
    expect(rows[0]?.textContent).toContain("订单中心");

    // 点击关闭共享
    const closeBtn = document.querySelector<HTMLButtonElement>('[data-testid="session-share-close"][data-share-id="sh-1"]');
    await act(async () => {
      closeBtn!.click();
    });
    await settle();
    expect(apiMocks.closeSessionRoomShare).toHaveBeenCalledWith("sh-1");
    expect(onChanged).toHaveBeenCalledTimes(1);

    // 选 2 小时提交
    const twoHoursRadio = document.querySelector<HTMLButtonElement>('[data-testid="share-room-duration"][data-duration="two_hours"]');
    await act(async () => {
      twoHoursRadio!.click();
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="share-room-confirm"]')!.click();
    });
    await settle();
    expect(apiMocks.shareSessionToRoom).toHaveBeenCalledWith("s1", {
      roomId: "room-default",
      name: "导出接口",
      duration: "two_hours",
      listed: true,
    });
  });
});

describe("共享横幅：单条、多条合并、不列出隐藏、点击关闭调接口", () => {
  it("单条 active+listed 显示「已共享到讨论「X」· 直到你关闭 / 到 HH:mm · [关闭共享]」并可关闭", async () => {
    const onCloseShare = vi.fn().mockResolvedValue(undefined);
    const now = new Date(2026, 11, 1, 10, 0, 0);
    const expires = new Date(2026, 11, 1, 12, 30, 0).toISOString();

    await render(
      <SessionRoomShareBanner
        shares={[
          makeShare({
            id: "sh-1",
            roomName: "订单中心",
            remote: { ...makeShare().remote!, expiresAt: expires },
          }),
        ]}
        onCloseShare={onCloseShare}
        now={now}
      />,
    );

    const banner = document.querySelector('[data-testid="session-share-banner"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain("已共享到讨论「订单中心」· 到 12:30");

    const closeBtn = document.querySelector<HTMLButtonElement>('[data-testid="session-share-banner-close"]');
    await act(async () => {
      closeBtn!.click();
    });
    await settle();
    expect(onCloseShare).toHaveBeenCalledWith("sh-1");
  });

  it("多条 active+listed 合并成一行「已共享到 2 个讨论」，点开能看到列表并单独关闭", async () => {
    const onCloseShare = vi.fn().mockResolvedValue(undefined);
    await render(
      <SessionRoomShareBanner
        shares={[
          makeShare({ id: "sh-1", roomId: "r1", roomName: "订单中心" }),
          makeShare({ id: "sh-2", roomId: "r2", roomName: "REQ-88 讨论" }),
        ]}
        onCloseShare={onCloseShare}
      />,
    );

    const banner = document.querySelector('[data-testid="session-share-banner"]');
    expect(banner?.textContent).toContain("已共享到 2 个讨论");
    expect(document.querySelector('[data-testid="session-share-banner-list"]')).toBeNull();

    const toggle = document.querySelector<HTMLButtonElement>('[data-testid="session-share-banner-toggle"]');
    await act(async () => {
      toggle!.click();
    });
    const items = document.querySelectorAll('[data-testid="session-share-banner-item"]');
    expect(items.length).toBe(2);
    expect(items[0]?.textContent).toContain("订单中心");
    expect(items[1]?.textContent).toContain("REQ-88 讨论");

    const closeSecond = document.querySelector<HTMLButtonElement>('[data-testid="session-share-banner-close"][data-share-id="sh-2"]');
    await act(async () => {
      closeSecond!.click();
    });
    await settle();
    expect(onCloseShare).toHaveBeenCalledWith("sh-2");
  });

  it("不列出的共享（listed=false）与已关闭的共享（active=false）不显示横幅", async () => {
    await render(
      <SessionRoomShareBanner
        shares={[
          makeShare({ id: "sh-unlisted", listed: false, active: true }),
          makeShare({ id: "sh-closed", listed: true, active: false }),
        ]}
        onCloseShare={vi.fn()}
      />,
    );
    expect(document.querySelector('[data-testid="session-share-banner"]')).toBeNull();
  });

  it("SessionRuntime 拉取共享并在横幅点击关闭后调 closeSessionRoomShare 并重拉列表", async () => {
    apiMocks.listSessionRoomShares
      .mockResolvedValueOnce({ items: [makeShare({ id: "sh-live", roomName: "订单中心" })] })
      .mockResolvedValueOnce({ items: [] });

    await render(<SessionRuntime projectId="p1" sessionId="s1" sessionSharesEnabled={true} />);
    await settle();

    expect(apiMocks.listSessionRoomShares).toHaveBeenCalledWith("s1");
    expect(document.querySelector('[data-testid="session-share-banner"]')?.textContent).toContain("已共享到讨论「订单中心」· 直到你关闭");

    const closeBtn = document.querySelector<HTMLButtonElement>('[data-testid="session-share-banner-close"]');
    await act(async () => {
      closeBtn!.click();
    });
    await settle();

    expect(apiMocks.closeSessionRoomShare).toHaveBeenCalledWith("sh-live");
    expect(apiMocks.listSessionRoomShares).toHaveBeenCalledTimes(2);
    expect(document.querySelector('[data-testid="session-share-banner"]')).toBeNull();
  });

  it("SessionRuntime 在窗口 focus 与回到可见时重拉共享列表，跟随别处开关变化", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-01T10:00:00.000Z"));
      apiMocks.listSessionRoomShares
        .mockResolvedValueOnce({ items: [] })
        .mockResolvedValueOnce({ items: [makeShare({ id: "sh-opened", roomName: "订单中心" })] })
        .mockResolvedValueOnce({ items: [] });

      await render(<SessionRuntime projectId="p1" sessionId="s1" sessionSharesEnabled={true} />);
      await settle();
      expect(apiMocks.listSessionRoomShares).toHaveBeenCalledTimes(1);
      expect(document.querySelector('[data-testid="session-share-banner"]')).toBeNull();

      // 超过去抖间隔后窗口 focus：重拉并显示新开的共享。
      vi.advanceTimersByTime(2500);
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      await settle();
      expect(apiMocks.listSessionRoomShares).toHaveBeenCalledTimes(2);
      expect(document.querySelector('[data-testid="session-share-banner"]')?.textContent).toContain("订单中心");

      // focus 与 visibilitychange 紧挨着触发时去重，只取一次。
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await settle();
      expect(apiMocks.listSessionRoomShares).toHaveBeenCalledTimes(2);

      // 切到隐藏时不重拉；切回可见时重拉，别处关闭的共享撤掉。
      Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
      vi.advanceTimersByTime(2500);
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await settle();
      expect(apiMocks.listSessionRoomShares).toHaveBeenCalledTimes(2);

      Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await settle();
      expect(apiMocks.listSessionRoomShares).toHaveBeenCalledTimes(3);
      expect(document.querySelector('[data-testid="session-share-banner"]')).toBeNull();
    } finally {
      Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
      vi.useRealTimers();
    }
  });

  it("SessionRuntime 在横幅共享到期那一刻自动重拉，换会话或卸载时清掉定时器", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-01T10:00:00.000Z"));
      const expiresAt = "2026-12-01T10:05:00.000Z";
      apiMocks.listSessionRoomShares
        .mockResolvedValueOnce({
          items: [
            makeShare({
              id: "sh-expiring",
              roomName: "订单中心",
              remote: { ...makeShare().remote!, expiresAt },
            }),
          ],
        })
        .mockResolvedValueOnce({ items: [] });

      await render(<SessionRuntime projectId="p1" sessionId="s1" sessionSharesEnabled={true} />);
      await settle();
      expect(apiMocks.listSessionRoomShares).toHaveBeenCalledTimes(1);
      expect(document.querySelector('[data-testid="session-share-banner"]')).not.toBeNull();

      // 到期前 1 秒还不重拉。
      await act(async () => {
        vi.advanceTimersByTime(5 * 60 * 1000 - 1000);
      });
      await settle();
      expect(apiMocks.listSessionRoomShares).toHaveBeenCalledTimes(1);
      expect(document.querySelector('[data-testid="session-share-banner"]')).not.toBeNull();

      // 到期那一刻自动重拉并撤掉横幅。
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
      await settle();
      expect(apiMocks.listSessionRoomShares).toHaveBeenCalledTimes(2);
      expect(document.querySelector('[data-testid="session-share-banner"]')).toBeNull();

      // 卸载时清掉定时器，到期后不再为旧会话重拉。
      await act(async () => root?.unmount());
      container?.remove();
      document.body.innerHTML = "";

      apiMocks.listSessionRoomShares.mockClear();
      apiMocks.listSessionRoomShares.mockResolvedValue({
        items: [
          makeShare({
            id: "sh-cleanup",
            roomName: "订单中心",
            remote: { ...makeShare().remote!, expiresAt: "2026-12-01T10:10:00.000Z" },
          }),
        ],
      });
      await render(<SessionRuntime projectId="p1" sessionId="s1" sessionSharesEnabled={true} />);
      await settle();
      expect(apiMocks.listSessionRoomShares).toHaveBeenCalledTimes(1);

      await act(async () => root?.unmount());
      container?.remove();
      root = null;
      container = null;
      await act(async () => {
        vi.advanceTimersByTime(10 * 60 * 1000);
      });
      await settle();
      expect(apiMocks.listSessionRoomShares).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("讨论来的消息投影与显示（byOwner true / false、老消息、回到讨论标记）", () => {
  const ownerSource: MessageRoomSourceDto = {
    kind: "room",
    roomId: "room-1",
    roomName: "订单中心",
    threadRootId: "msg-root-1",
    messageId: "msg-1",
    runId: "run-1",
    author: { id: "u-owner", displayName: "陈思远" },
    byOwner: true,
  };
  const otherSource: MessageRoomSourceDto = {
    kind: "room",
    roomId: "room-1",
    roomName: "订单中心",
    threadRootId: "msg-root-2",
    messageId: "msg-2",
    runId: "run-2",
    author: { id: "u-wang", displayName: "小王" },
    byOwner: false,
  };

  it("投影读取 message.submitted.payload.source，按 byOwner 区分气泡并给对应回合标「回到讨论」，老消息照旧", async () => {
    const events: EventEnvelope<string, JsonValue>[] = [
      // 1. 老消息（无 source）
      envelope(1, "message.submitted", { clientTurnId: "c1", content: [{ type: "text", text: "老消息内容" }] }),
      envelope(2, "turn.started", {}, "T1"),
      envelope(3, "item.completed", { item: { id: "u1", type: "userMessage", clientId: "c1" } }, "T1"),
      envelope(4, "item.completed", { item: { id: "a1", type: "agentMessage", text: "普通回复" } }, "T1"),
      envelope(5, "turn.completed", {}, "T1"),
      // 2. 主人自己在讨论里 @ 会话（byOwner=true）
      envelope(6, "message.submitted", {
        clientTurnId: "c2",
        content: [{ type: "text", text: "主人从讨论发来的指令" }],
        source: ownerSource as unknown as JsonValue,
      }),
      envelope(7, "turn.started", {}, "T2"),
      envelope(8, "item.completed", { item: { id: "u2", type: "userMessage", clientId: "c2" } }, "T2"),
      envelope(9, "item.completed", { item: { id: "a2", type: "agentMessage", text: "回到讨论的回复一" } }, "T2"),
      envelope(10, "turn.completed", {}, "T2"),
      // 3. 别人在讨论里 @ 会话（byOwner=false）
      envelope(11, "message.submitted", {
        clientTurnId: "c3",
        content: [{ type: "text", text: "按上面的讨论改成游标分页" }],
        source: otherSource as unknown as JsonValue,
      }),
      envelope(12, "turn.started", {}, "T3"),
      envelope(13, "item.completed", { item: { id: "u3", type: "userMessage", clientId: "c3" } }, "T3"),
      envelope(14, "item.completed", { item: { id: "a3", type: "agentMessage", text: "已改为游标分页" } }, "T3"),
      envelope(15, "turn.completed", {}, "T3"),
    ];

    const projection = projectEvents(events);
    expect(lastManualUserText(projection.messages)).toBe("老消息内容");

    await render(
      <ConversationStream
        timeline={projection.timeline}
        historyLoading={false}
        now={Date.now()}
        actions={{}}
        empty={null}
      />,
    );

    const userBubbles = [...document.querySelectorAll<HTMLElement>('[data-testid="user-message"]')];
    expect(userBubbles.length).toBe(3);

    // 1. 老消息：照旧右对齐、无来源标签、无发件人行
    const legacy = userBubbles[0]!;
    expect(legacy.getAttribute("data-room-source")).toBeNull();
    expect(legacy.className).toContain("items-end");
    expect(legacy.querySelector('[data-testid="user-message-room-source"]')).toBeNull();
    expect(legacy.querySelector('[data-testid="user-message-sender"]')).toBeNull();

    // 2. 主人自己从讨论发：照常显示成自己的气泡（右对齐 bg-muted），带「来自讨论 · 房间名」标签
    const fromOwner = userBubbles[1]!;
    expect(fromOwner.getAttribute("data-room-source")).toBe("owner");
    expect(fromOwner.className).toContain("items-end");
    expect(fromOwner.querySelector('[data-testid="user-message-room-source"]')?.textContent).toBe("来自讨论 · 订单中心");
    expect(fromOwner.querySelector('[data-testid="user-message-sender"]')).toBeNull();

    // 3. 别人从讨论发：左对齐、独立气泡样式（border bg-card 而非 bg-muted），发件人写「小王 · 来自讨论「订单中心」」
    const fromOther = userBubbles[2]!;
    expect(fromOther.getAttribute("data-room-source")).toBe("other");
    expect(fromOther.className).toContain("items-start");
    expect(fromOther.querySelector('[data-testid="user-message-sender"]')?.textContent).toBe("小王 · 来自讨论「订单中心」");
    const otherBubbleBox = fromOther.querySelector<HTMLElement>("div");
    expect(otherBubbleBox?.className).toContain("bg-card");
    expect(otherBubbleBox?.className).not.toContain("bg-muted");

    // 回合的「回到讨论」标记：普通回合没有，两个讨论回合都有
    const turns = [...document.querySelectorAll<HTMLElement>('[data-testid="turn"]')];
    expect(turns.length).toBe(3);
    expect(turns[0]!.querySelector('[data-testid="turn-reply-to-room"]')).toBeNull();
    expect(turns[1]!.querySelector('[data-testid="turn-reply-to-room"]')?.textContent).toBe("回到讨论");
    expect(turns[2]!.querySelector('[data-testid="turn-reply-to-room"]')?.textContent).toBe("回到讨论");
  });

  it("带 request 的讨论消息：气泡只显示请求本身，点开才显示交给 Agent 的整段内容", async () => {
    const fullText = "讨论『订单中心』里的 小王 @ 了这个会话，下面是 TA 的请求\n[话题消息（共 3 条）]\n……\n[触发消息]\n按上面的讨论改成游标分页";
    const events: EventEnvelope<string, JsonValue>[] = [
      envelope(1, "message.submitted", {
        clientTurnId: "c1",
        content: [{ type: "text", text: fullText }],
        source: { ...otherSource, request: "按上面的讨论改成游标分页" } as unknown as JsonValue,
      }),
      envelope(2, "turn.started", {}, "T1"),
      envelope(3, "item.completed", { item: { id: "u1", type: "userMessage", clientId: "c1" } }, "T1"),
      envelope(4, "turn.completed", {}, "T1"),
    ];
    const projection = projectEvents(events);
    await render(
      <ConversationStream timeline={projection.timeline} historyLoading={false} now={Date.now()} actions={{}} empty={null} />,
    );
    const bubble = document.querySelector<HTMLElement>('[data-testid="user-message"]')!;
    expect(bubble.textContent).toContain("按上面的讨论改成游标分页");
    expect(bubble.textContent).not.toContain("[话题消息");
    const toggle = bubble.querySelector<HTMLButtonElement>('[data-testid="user-message-room-full"]')!;
    expect(toggle.textContent).toBe("查看交给 Agent 的完整内容");
    await act(async () => {
      toggle.click();
    });
    expect(bubble.textContent).toContain("[话题消息（共 3 条）]");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });

  it("英文界面下横幅与讨论来源消息均显示英文文案", async () => {
    applyLocalePreference("en");
    const events: EventEnvelope<string, JsonValue>[] = [
      envelope(1, "message.submitted", {
        clientTurnId: "c1",
        content: [{ type: "text", text: "Please switch to cursor pagination" }],
        source: otherSource as unknown as JsonValue,
      }),
      envelope(2, "turn.started", {}, "T1"),
      envelope(3, "item.completed", { item: { id: "a1", type: "agentMessage", text: "Done" } }, "T1"),
      envelope(4, "turn.completed", {}, "T1"),
    ];
    const projection = projectEvents(events);
    await render(
      <>
        <SessionRoomShareBanner shares={[makeShare({ roomName: "Order Center" })]} onCloseShare={vi.fn()} />
        <ConversationStream timeline={projection.timeline} historyLoading={false} now={Date.now()} actions={{}} empty={null} />
      </>,
    );

    expect(document.querySelector('[data-testid="session-share-banner"]')?.textContent).toContain(
      "Shared to room “Order Center” · Until you close it",
    );
    expect(document.querySelector('[data-testid="user-message-sender"]')?.textContent).toBe("小王 · From room “订单中心”");
    expect(document.querySelector('[data-testid="turn-reply-to-room"]')?.textContent).toBe("Reply to room");
  });
});
