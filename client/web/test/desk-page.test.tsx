// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DeskItemDto, DeskState, ListDeskResponse } from "@suduo/client-contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { applyLocalePreference } from "../src/i18n/locale.js";

const apiMocks = vi.hoisted(() => ({
  desk: vi.fn(),
  setDeskState: vi.fn(),
  markAllSessionsSeen: vi.fn(),
  interrupt: vi.fn(),
  listSessionMarks: vi.fn(),
  updateSessionMark: vi.fn(),
}));

const messageMocks = vi.hoisted(() => ({
  showMessage: vi.fn(),
}));

const failureMocks = vi.hoisted(() => ({
  reportFailure: vi.fn(),
}));

const navigateMock = vi.hoisted(() => vi.fn());

vi.mock("../src/api/client.js", () => ({
  api: apiMocks,
}));

vi.mock("../src/ui/message.js", () => messageMocks);
vi.mock("../src/feedback/report.js", () => failureMocks);
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigateMock,
}));
vi.mock("../src/app/project-context.js", () => ({
  useCurrentProject: () => ({ project: { id: "rp1", name: "订单中心" } }),
}));
vi.mock("../src/app/shell/mobile/page-chrome.js", () => ({
  usePageChrome: () => undefined,
}));
vi.mock("../src/features/desk/stream.js", () => ({
  deskStreamState: () => "live",
  subscribeDeskState: () => () => undefined,
  subscribeDeskFrames: () => () => undefined,
}));

const { DeskPage } = await import("../src/features/desk/DeskPage.js");
const { deskKeys } = await import("../src/features/desk/DeskProvider.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = Date.now();
const HOUR = 3_600_000;

function makeItem(
  id: string,
  state: DeskState,
  overrides: {
    title?: string;
    stateSource?: "manual" | "system";
    needs?: DeskItemDto["needs"];
    treeRunning?: boolean;
    unread?: boolean;
    lastActivityAt?: number;
  } = {},
): DeskItemDto {
  return {
    session: {
      id,
      projectId: "local-1",
      title: overrides.title ?? `会话 ${id}`,
      state: "active",
      purpose: "general",
      approvalMode: "ask",
      model: null,
      reasoningEffort: null,
      agentId: "codex",
      agent: { id: "codex", displayName: "Codex" },
      createdAt: NOW - 24 * HOUR,
      updatedAt: NOW - HOUR,
      lastActivityAt: overrides.lastActivityAt ?? NOW - HOUR,
      version: 1,
      threads: [],
      project: { id: "local-1", name: "订单中心", rootPath: "/code", state: "active", remoteProjectId: "rp1" },
      requirement: null,
      preview: null,
      runStatus: { running: overrides.treeRunning ?? state === "running", pendingApprovals: 0, lastTurnOutcome: null },
      readState: { unread: overrides.unread ?? state === "unread", finishedAt: NOW - HOUR, outcome: "completed" },
    } as DeskItemDto["session"],
    treeRunning: overrides.treeRunning ?? state === "running",
    treeRunningSince: state === "running" ? NOW - 30_000 : null,
    needs: overrides.needs ?? [],
    mark: {
      mark: state === "active" || state === "parked" || state === "done" ? state : null,
      noteFirstLine: null,
      noteHasMore: false,
    },
    state,
    stateSource: overrides.stateSource ?? "system",
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let client: QueryClient;

beforeEach(() => {
  window.localStorage.clear();
  window.localStorage.setItem("suduo.desk.notifyHintDismissed", "true");
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  apiMocks.desk.mockReset();
  apiMocks.setDeskState.mockReset();
  apiMocks.markAllSessionsSeen.mockReset();
  apiMocks.interrupt.mockReset();
  apiMocks.listSessionMarks.mockResolvedValue({ items: [] });
  apiMocks.updateSessionMark.mockReset();
  messageMocks.showMessage.mockReset();
  failureMocks.reportFailure.mockReset();
  navigateMock.mockReset();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  window.localStorage.clear();
  applyLocalePreference("zh-CN");
});

async function mount(items: DeskItemDto[], locale: "zh-CN" | "en" = "zh-CN"): Promise<HTMLDivElement> {
  applyLocalePreference(locale);
  apiMocks.desk.mockResolvedValue({ items } satisfies ListDeskResponse);
  client.setQueryData<ListDeskResponse>(deskKeys.all, { items });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <DeskPage />
        </TooltipProvider>
      </QueryClientProvider>,
    );
  });
  return container;
}

async function openTriggerMenu(trigger: HTMLElement | null): Promise<void> {
  expect(trigger).not.toBeNull();
  await act(async () => {
    trigger!.focus();
    trigger!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
}

function cardsInColumn(node: ParentNode, column: string): string[] {
  const section = node.querySelector(`[data-testid="desk-column"][data-column="${column}"]`);
  if (section === null) return [];
  return [...section.querySelectorAll('[data-testid="desk-card"]')].map((el) => el.getAttribute("data-session-id") ?? "");
}

function cardsInFolded(node: ParentNode, group: string): string[] {
  const section = node.querySelector(`[data-testid="desk-folded-group"][data-group="${group}"]`);
  if (section === null) return [];
  return [...section.querySelectorAll('[data-testid="desk-card"]')].map((el) => el.getAttribute("data-session-id") ?? "");
}

describe("进行中看板页面", () => {
  it("渲染四列（需要我 / 在跑 / 完成没看 / 推进中）与英文列名，无「今天看过」，折叠区默认收起且可展开", async () => {
    const items = [
      makeItem("s-need", "needs_me", { needs: [{ id: "n1", kind: "approval", summary: "确认命令", createdAt: NOW - 10_000, sessionId: "s-need" }] }),
      makeItem("s-run", "running"),
      makeItem("s-unread", "unread"),
      makeItem("s-active", "active", { stateSource: "manual" }),
      makeItem("s-parked", "parked", { stateSource: "manual" }),
      makeItem("s-done", "done", { stateSource: "manual" }),
    ];
    const node = await mount(items, "zh-CN");

    const columns = [...node.querySelectorAll('[data-testid="desk-column"]')];
    expect(columns.map((el) => el.getAttribute("data-column"))).toEqual(["needs_me", "running", "unread", "active"]);
    expect(columns.map((el) => el.querySelector("h2")?.textContent?.replace(/\d+$/, "").trim())).toEqual(["需要我", "在跑", "完成没看", "推进中"]);
    expect(node.textContent).not.toContain("今天看过");
    expect(node.querySelector('[data-testid="desk-column-more"]')).toBeNull();

    // 折叠区存在且默认收起（卡片未展开）。
    const parkedGroup = node.querySelector('[data-testid="desk-folded-group"][data-group="parked"]');
    const doneGroup = node.querySelector('[data-testid="desk-folded-group"][data-group="done"]');
    expect(parkedGroup?.textContent).toContain("搁置");
    expect(parkedGroup?.textContent).toContain("1");
    expect(doneGroup?.textContent).toContain("已结束");
    expect(doneGroup?.textContent).toContain("1");
    expect(cardsInFolded(node, "parked")).toEqual([]);
    expect(cardsInFolded(node, "done")).toEqual([]);

    // 展开「搁置」后可以看到卡片，且状态写入 localStorage。
    await act(async () => {
      parkedGroup?.querySelector<HTMLButtonElement>("button")?.click();
    });
    expect(cardsInFolded(node, "parked")).toEqual(["s-parked"]);
    expect(window.localStorage.getItem("suduo.desk.folded.parked")).toBe("true");

    // 英文界面：四列为 Needs me / Running / Unread / In progress，无 Seen today。
    await act(async () => root?.unmount());
    root = null;
    container?.remove();
    const enNode = await mount([makeItem("s1", "active")], "en");
    const enColumns = [...enNode.querySelectorAll('[data-testid="desk-column"]')];
    expect(enColumns.map((el) => el.querySelector("h2")?.textContent?.replace(/\d+$/, "").trim())).toEqual([
      "Needs me",
      "Running",
      "Unread",
      "In progress",
    ]);
    expect(enNode.textContent).not.toContain("Seen today");
    // 搁置与已结束都是 0 时不显示折叠区。
    expect(enNode.querySelectorAll('[data-testid="desk-folded-group"]')).toHaveLength(0);
  });

  it("卡片「…」菜单：needs_me / running 隐藏「完成没看」、其余显示 4 种状态；当前状态打勾；乐观更新、调 setDeskState 并刷新 session-marks、失败恢复", async () => {
    const items = [
      makeItem("s-need", "needs_me", { needs: [{ id: "n1", kind: "approval", summary: "确认", createdAt: NOW - 5_000, sessionId: "s-need" }] }),
      makeItem("s-run", "running"),
      makeItem("s-active", "active"),
    ];
    const node = await mount(items);
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");

    // needs_me 卡片：隐藏「完成没看」，只显示 3 种状态且都不打勾，有「写备注」、无旧「标为已读/未读」。
    const needCard = node.querySelector('[data-testid="desk-card"][data-session-id="s-need"]');
    await openTriggerMenu(needCard?.querySelector<HTMLButtonElement>('[data-testid="desk-card-menu"]') ?? null);
    const needItems = [...document.querySelectorAll<HTMLElement>('[data-testid="desk-card-state"]')];
    expect(needItems.map((el) => el.getAttribute("data-state"))).toEqual(["active", "parked", "done"]);
    expect(needItems.every((el) => el.getAttribute("data-checked") === null)).toBe(true);
    expect(document.querySelector('[data-testid="desk-card-toggle-read"]')).toBeNull();
    expect(document.querySelector('[data-testid="desk-card-note-edit"]')?.textContent).toContain("写备注");

    // 点击「搁置」：先乐观移到搁置折叠区，再等待 setDeskState 返回并 invalidate session-marks。
    let resolveState!: (value: { sessionIds: string[] }) => void;
    apiMocks.setDeskState.mockReturnValueOnce(
      new Promise<{ sessionIds: string[] }>((resolve) => {
        resolveState = resolve;
      }),
    );
    const parkedMenuItem = needItems.find((el) => el.getAttribute("data-state") === "parked")!;
    await act(async () => {
      parkedMenuItem.click();
    });
    expect(apiMocks.setDeskState).toHaveBeenCalledWith({ sessionIds: ["s-need"], state: "parked" });
    expect(cardsInColumn(node, "needs_me")).toEqual([]);
    expect(node.querySelector('[data-testid="desk-folded-group"][data-group="parked"]')).not.toBeNull();
    await act(async () => {
      resolveState({ sessionIds: ["s-need"] });
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["session-marks"] });

    // running 卡片：同样隐藏「完成没看」。
    const runCard = node.querySelector('[data-testid="desk-card"][data-session-id="s-run"]');
    await openTriggerMenu(runCard?.querySelector<HTMLButtonElement>('[data-testid="desk-card-menu"]') ?? null);
    const runItems = [...document.querySelectorAll<HTMLElement>('[data-testid="desk-card-state"]')];
    expect(runItems.map((el) => el.getAttribute("data-state"))).toEqual(["active", "parked", "done"]);

    // 推进中卡片：显示 4 种状态（含「完成没看」），当前项「推进中」打勾；改成「已结束」但接口失败 -> 恢复回「推进中」并 reportFailure。
    const activeCard = node.querySelector('[data-testid="desk-card"][data-session-id="s-active"]');
    await openTriggerMenu(activeCard?.querySelector<HTMLButtonElement>('[data-testid="desk-card-menu"]') ?? null);
    const activeItems = [...document.querySelectorAll<HTMLElement>('[data-testid="desk-card-state"]')];
    expect(activeItems.map((el) => el.getAttribute("data-state"))).toEqual(["active", "parked", "done", "unread"]);
    expect(activeItems.find((el) => el.getAttribute("data-state") === "active")?.getAttribute("data-checked")).toBe("true");
    expect(activeItems.filter((el) => el.getAttribute("data-checked") === "true")).toHaveLength(1);

    apiMocks.setDeskState.mockRejectedValueOnce(new Error("network down"));
    const doneMenuItem = activeItems.find((el) => el.getAttribute("data-state") === "done")!;
    await act(async () => {
      doneMenuItem.click();
    });
    expect(apiMocks.setDeskState).toHaveBeenLastCalledWith({ sessionIds: ["s-active"], state: "done" });
    expect(cardsInColumn(node, "active")).toEqual(["s-active"]);
    expect(node.querySelector('[data-testid="desk-folded-group"][data-group="done"]')).toBeNull();
    expect(failureMocks.reportFailure).toHaveBeenCalledTimes(1);
  });

  it("展开折叠区后可以把卡片从「搁置」改回「推进中」", async () => {
    const node = await mount([makeItem("s-parked", "parked", { stateSource: "manual" })]);
    const parkedGroup = node.querySelector('[data-testid="desk-folded-group"][data-group="parked"]');
    await act(async () => {
      parkedGroup?.querySelector<HTMLButtonElement>("button")?.click();
    });
    expect(cardsInFolded(node, "parked")).toEqual(["s-parked"]);

    apiMocks.setDeskState.mockResolvedValueOnce({ sessionIds: ["s-parked"] });
    const card = node.querySelector('[data-testid="desk-card"][data-session-id="s-parked"]');
    await openTriggerMenu(card?.querySelector<HTMLButtonElement>('[data-testid="desk-card-menu"]') ?? null);
    const activeMenuItem = document.querySelector<HTMLElement>('[data-testid="desk-card-state"][data-state="active"]')!;
    await act(async () => {
      activeMenuItem.click();
    });
    expect(apiMocks.setDeskState).toHaveBeenCalledWith({ sessionIds: ["s-parked"], state: "active" });
    expect(cardsInColumn(node, "active")).toEqual(["s-parked"]);
    expect(node.querySelector('[data-testid="desk-folded-group"][data-group="parked"]')).toBeNull();
  });

  it("多选批量改：支持复选框与卡片空白处切换选中，一次调用 setDeskState 传全部 id，执行后退出多选并提示", async () => {
    const items = [makeItem("s1", "unread"), makeItem("s2", "active"), makeItem("s3", "active")];
    const node = await mount(items);

    // 进入多选
    await act(async () => {
      node.querySelector<HTMLButtonElement>('[data-testid="desk-select-toggle"]')?.click();
    });
    expect(node.querySelectorAll('[data-testid="desk-card-select"]')).toHaveLength(3);
    expect(node.querySelector<HTMLButtonElement>('[data-testid="desk-batch-apply"]')?.disabled).toBe(true);

    // 第一张通过复选框选中，第二张通过点卡片空白处选中
    const card1 = node.querySelector<HTMLElement>('[data-testid="desk-card"][data-session-id="s1"]')!;
    const card2 = node.querySelector<HTMLElement>('[data-testid="desk-card"][data-session-id="s2"]')!;
    await act(async () => {
      card1.querySelector<HTMLButtonElement>('[data-testid="desk-card-select"]')?.click();
    });
    await act(async () => {
      card2.click();
    });
    expect(node.textContent).toContain("已选 2 个");
    expect(node.querySelector<HTMLButtonElement>('[data-testid="desk-batch-apply"]')?.disabled).toBe(false);

    // 批量改成「已结束」
    apiMocks.setDeskState.mockResolvedValueOnce({ sessionIds: ["s1", "s2"] });
    await openTriggerMenu(node.querySelector<HTMLButtonElement>('[data-testid="desk-batch-apply"]'));
    const batchDoneItem = document.querySelector<HTMLElement>('[data-testid="desk-card-state"][data-state="done"]')!;
    await act(async () => {
      batchDoneItem.click();
    });

    expect(apiMocks.setDeskState).toHaveBeenCalledTimes(1);
    expect(apiMocks.setDeskState).toHaveBeenCalledWith({ sessionIds: ["s1", "s2"], state: "done" });
    // 退出多选，复选框消失，s1/s2 移到已结束折叠区，showMessage 提示改了 2 个
    expect(node.querySelectorAll('[data-testid="desk-card-select"]')).toHaveLength(0);
    expect(cardsInColumn(node, "unread")).toEqual([]);
    expect(cardsInColumn(node, "active")).toEqual(["s3"]);
    expect(node.querySelector('[data-testid="desk-folded-group"][data-group="done"]')?.textContent).toContain("2");
    expect(messageMocks.showMessage).toHaveBeenCalledWith("已把 2 个会话改成「已结束」", "success");
  });

  it("多选批量改失败时恢复原列并报错", async () => {
    const items = [makeItem("s1", "active"), makeItem("s2", "unread")];
    const node = await mount(items);

    await act(async () => {
      node.querySelector<HTMLButtonElement>('[data-testid="desk-select-toggle"]')?.click();
    });
    await act(async () => {
      node.querySelector<HTMLElement>('[data-testid="desk-card"][data-session-id="s1"]')?.click();
      node.querySelector<HTMLElement>('[data-testid="desk-card"][data-session-id="s2"]')?.click();
    });

    apiMocks.setDeskState.mockRejectedValueOnce(new Error("server error"));
    await openTriggerMenu(node.querySelector<HTMLButtonElement>('[data-testid="desk-batch-apply"]'));
    await act(async () => {
      document.querySelector<HTMLElement>('[data-testid="desk-card-state"][data-state="parked"]')?.click();
    });

    expect(apiMocks.setDeskState).toHaveBeenCalledWith({ sessionIds: ["s1", "s2"], state: "parked" });
    expect(cardsInColumn(node, "active")).toEqual(["s1"]);
    expect(cardsInColumn(node, "unread")).toEqual(["s2"]);
    expect(node.querySelector('[data-testid="desk-folded-group"][data-group="parked"]')).toBeNull();
    expect(failureMocks.reportFailure).toHaveBeenCalledTimes(1);
  });

  it("E & C：批量菜单全选 needs_me/running 时隐藏「完成没看」；混选时允许并按服务端返回保留被跳过项且刷新 session-marks", async () => {
    const items = [
      makeItem("s-need", "needs_me", { needs: [{ id: "n1", kind: "approval", summary: "确认", createdAt: NOW - 5_000, sessionId: "s-need" }] }),
      makeItem("s-run", "running"),
      makeItem("s-active", "active"),
    ];
    const node = await mount(items);
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");

    await act(async () => {
      node.querySelector<HTMLButtonElement>('[data-testid="desk-select-toggle"]')?.click();
    });
    await act(async () => {
      node.querySelector<HTMLElement>('[data-testid="desk-card"][data-session-id="s-need"]')?.click();
      node.querySelector<HTMLElement>('[data-testid="desk-card"][data-session-id="s-run"]')?.click();
    });

    // 全是 needs_me / running：批量菜单隐藏「完成没看」。
    await openTriggerMenu(node.querySelector<HTMLButtonElement>('[data-testid="desk-batch-apply"]'));
    let batchItems = [...document.querySelectorAll<HTMLElement>('[data-testid="desk-card-state"]')];
    expect(batchItems.map((el) => el.getAttribute("data-state"))).toEqual(["active", "parked", "done"]);

    // 再多选一张 active：批量菜单出现「完成没看」；服务端跳过 s-need / s-run 只返回 s-active。
    await act(async () => {
      node.querySelector<HTMLElement>('[data-testid="desk-card"][data-session-id="s-active"]')?.click();
    });
    await openTriggerMenu(node.querySelector<HTMLButtonElement>('[data-testid="desk-batch-apply"]'));
    batchItems = [...document.querySelectorAll<HTMLElement>('[data-testid="desk-card-state"]')];
    expect(batchItems.map((el) => el.getAttribute("data-state"))).toEqual(["active", "parked", "done", "unread"]);

    apiMocks.setDeskState.mockResolvedValueOnce({ sessionIds: ["s-active"] });
    const unreadItem = batchItems.find((el) => el.getAttribute("data-state") === "unread")!;
    await act(async () => {
      unreadItem.click();
    });

    expect(apiMocks.setDeskState).toHaveBeenCalledWith({ sessionIds: ["s-need", "s-run", "s-active"], state: "unread" });
    expect(cardsInColumn(node, "needs_me")).toEqual(["s-need"]);
    expect(cardsInColumn(node, "running")).toEqual(["s-run"]);
    expect(cardsInColumn(node, "unread")).toEqual(["s-active"]);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["session-marks"] });
    expect(messageMocks.showMessage).toHaveBeenCalledWith("已把 1 个会话改成「完成没看」", "success");
  });
});
