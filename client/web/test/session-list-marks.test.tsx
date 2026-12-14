// @vitest-environment jsdom

import type { SessionListItemDto, SessionMarkDto, SessionPinDto, UpdateSessionMarkResponse } from "@suduo/client-contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ComponentProps, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/api/client.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { SessionList } from "../src/features/sessions/SessionList.js";
import {
  buildSourceList,
  containerKeys,
  DONE_CLEARED_NOTICE_WINDOW,
  endedAtOf,
  freshDoneClears,
  groupMarkCounts,
  sessionFilterParam,
  staleGeneralSessions,
  toSessionMarks,
} from "../src/features/sessions/session-list.js";
import type { ListOrder } from "../src/features/sessions/session-order.js";
import type { SessionUiStatus } from "../src/ui/session-status.js";

/** 会话列表标记与备注卡片、已结束分栏：分组模型按分栏取、搜索备注、顺序回原位，以及小标签、「已结束」分栏、卡片与备注编辑、批量结束。 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = Date.now();
const DAY = 24 * 60 * 60 * 1000;

function item(id: string, patch: Partial<SessionListItemDto> = {}): SessionListItemDto {
  return {
    id,
    projectId: "local-1",
    title: `会话 ${id}`,
    state: "active",
    purpose: "general",
    approvalMode: "ask",
    model: null,
    reasoningEffort: null,
    createdAt: NOW - 3 * DAY,
    updatedAt: NOW - 3 * DAY,
    lastActivityAt: NOW,
    version: 1,
    threads: [],
    project: { id: "local-1", name: "订单中心", rootPath: "/code/order", state: "active", remoteProjectId: "p1" },
    requirement: null,
    preview: null,
    runStatus: { running: false, pendingApprovals: 0, lastTurnOutcome: null },
    ...patch,
  } as SessionListItemDto;
}

function requirementItem(id: string, at: number, requirementId = "r1", patch: Partial<SessionListItemDto> = {}): SessionListItemDto {
  return item(id, { lastActivityAt: at, requirement: { remoteRequirementId: requirementId, number: 12, title: "订单导出" }, ...patch });
}

function larkItem(id: string, at: number, itemId: string, number: number): SessionListItemDto {
  return item(id, {
    lastActivityAt: at,
    externalItem: { externalItemId: itemId, number, title: `行 ${String(number)}`, recordId: `rec-${itemId}`, baseToken: "bas1", tableId: "tbl1" },
  });
}

function mark(kind: SessionMarkDto["kind"], targetId: string, patch: Partial<SessionMarkDto> = {}): SessionMarkDto {
  return { kind, targetId, mark: null, markedAt: null, note: null, noteUpdatedAt: null, doneClearedAt: null, ...patch };
}

const done = (kind: SessionMarkDto["kind"], targetId: string, markedAt: number) => mark(kind, targetId, { mark: "done", markedAt });

function pin(kind: SessionPinDto["kind"], targetId: string, pinnedAt: number): SessionPinDto {
  return { kind, targetId, pinnedAt };
}

const all = { statusMatches: () => true, keyword: "", pins: [] as SessionPinDto[] };

describe("会话列表标记 · 分组模型", () => {
  it("分栏：「全部」不含已结束的（会话自己标的、整组标的），「已结束」只含它们、按结束时间、没有置顶区；「运行中」等两边都含", () => {
    const items = [
      requirementItem("a", NOW),
      requirementItem("b", NOW - 1_000),
      requirementItem("c", NOW - 2_000),
      requirementItem("x", NOW - 3_000, "r2"),
      requirementItem("y", NOW - 4_000, "r3"),
      item("g1", { lastActivityAt: NOW - 5_000 }),
      item("g2", { lastActivityAt: NOW - 6_000 }),
      item("g3", { lastActivityAt: NOW - 7_000 }),
    ];
    const marks = toSessionMarks([
      done("session", "a", 100),
      done("session", "c", 200),
      done("requirement", "r2", 50),
      done("session", "y", 10),
      done("session", "g2", 300),
      done("session", "g3", 400),
      mark("session", "b", { mark: "parked", markedAt: 1 }),
    ]);
    const pins = [pin("session", "g3", 1), pin("requirement", "r3", 2)];
    const ids = (group: { items: SessionListItemDto[] } | undefined) => group?.items.map((entry) => entry.id);

    const active = buildSourceList(items, { ...all, source: "all", pins, marks, view: "active" });
    // 置顶的 g3 结束了、置顶的 r3 组里只有一个结束了的会话：置顶区空了。
    expect(active.pinned).toEqual([]);
    expect(active.groups.map((group) => group.key)).toEqual(["requirement:r1", "general"]);
    const r1 = active.groups.find((group) => group.key === "requirement:r1");
    expect(ids(r1)).toEqual(["b"]);
    // 组卡片的计数看组里全部会话。
    expect(r1?.members.map((entry) => entry.id)).toEqual(["a", "b", "c"]);
    expect(ids(active.groups.find((group) => group.key === "general"))).toEqual(["g1"]);
    // 一处的项不含已结束的（写入时由 keepHidden 放回原位）。
    expect(containerKeys(active, "group:requirement:r1")).toEqual(["session:b"]);
    expect(containerKeys(active, "groups")).toEqual(["requirement:r1", "general"]);

    const ended = buildSourceList(items, { ...all, source: "all", pins, marks, view: "ended" });
    expect(ended.pinned).toEqual([]);
    // 组按组里最近一次结束排（g3 400 > c 200 > r2 整组 50 > y 10），组里后结束的在上。
    expect(ended.groups.map((group) => group.key)).toEqual(["general", "requirement:r1", "requirement:r2", "requirement:r3"]);
    expect(ended.groups.map(ids)).toEqual([["g3", "g2"], ["c", "a"], ["x"], ["y"]]);

    const both = buildSourceList(items, { ...all, source: "all", pins, marks, view: "both" });
    expect(both.pinned.map((entry) => entry.key)).toEqual(["requirement:r3", "session:g3"]);
    expect(both.groups.map((group) => [group.key, ids(group)])).toEqual([
      ["requirement:r1", ["a", "b", "c"]],
      ["requirement:r2", ["x"]],
      ["general", ["g1", "g2"]],
    ]);
  });

  it("整组结束、组里有会话自己也标了：取消整组后自己标的留在「已结束」，其余回「全部」；地址参数认 ended", () => {
    const items = [requirementItem("a", NOW), requirementItem("b", NOW - 1_000)];
    const ids = (view: "active" | "ended", marks: ReturnType<typeof toSessionMarks>) =>
      buildSourceList(items, { ...all, source: "all", marks, view }).groups.flatMap((group) => group.items.map((entry) => entry.id));
    const both = toSessionMarks([done("requirement", "r1", 2), done("session", "a", 1)]);
    expect(ids("active", both)).toEqual([]);
    expect(ids("ended", both)).toEqual(["a", "b"]);
    const groupCleared = toSessionMarks([done("session", "a", 1)]);
    expect(ids("active", groupCleared)).toEqual(["b"]);
    expect(ids("ended", groupCleared)).toEqual(["a"]);

    expect(sessionFilterParam("ended")).toBe("ended");
    expect(sessionFilterParam("needs-me")).toBe("needs-me");
    expect(sessionFilterParam("all")).toBeUndefined();
    expect(sessionFilterParam("done")).toBeUndefined();
  });

  it("搜索也搜备注：会话的备注命中显示这个会话，组的备注命中整组", () => {
    const items = [requirementItem("a", NOW), requirementItem("b", NOW - 1_000), larkItem("l", NOW - 2_000, "x1", 3), item("g", { lastActivityAt: NOW - 3_000 })];
    const marks = toSessionMarks([
      mark("session", "g", { note: "等后端把导出队列合进 main" }),
      mark("external_item", "x1", { note: "字段口径已和小王对过" }),
      mark("session", "b", { note: "压测脚本在 scripts/ 下" }),
    ]);
    const find = (keyword: string) => {
      const model = buildSourceList(items, { ...all, source: "all", keyword, marks });
      return model.groups.flatMap((group) => group.items.map((entry) => entry.id));
    };
    expect(find("导出队列")).toEqual(["g"]);
    expect(find("小王")).toEqual(["l"]);
    expect(find("压测")).toEqual(["b"]);
    expect(find("没有的词")).toEqual([]);
  });

  it("结束时间；要提示的「已结束被自动取消」；组卡片的计数；批量结束的候选", () => {
    const marks = toSessionMarks([done("session", "b", 300), done("requirement", "r2", 200), done("session", "y", 100), done("session", "g", 50)]);
    expect(endedAtOf(requirementItem("a", NOW), marks)).toBeNull();
    expect(endedAtOf(requirementItem("b", NOW), marks)).toBe(300);
    // 整组结束了：组里没标的会话取组的时间；自己也标了的取后标的那个。
    expect(endedAtOf(requirementItem("x", NOW, "r2"), marks)).toBe(200);
    expect(endedAtOf(requirementItem("y", NOW, "r2"), marks)).toBe(200);
    expect(endedAtOf(item("g"), marks)).toBe(50);

    const cleared = mark("requirement", "r1", { doneClearedAt: NOW - 1_000 });
    const stale = mark("session", "s1", { doneClearedAt: NOW - DONE_CLEARED_NOTICE_WINDOW - 1 });
    const remarked = mark("session", "s2", { mark: "done", doneClearedAt: NOW - 1_000 });
    const fresh = freshDoneClears([cleared, stale, remarked, mark("session", "s3")], new Set(), NOW);
    expect(fresh.map((entry) => entry.key)).toEqual([`requirement:r1@${String(NOW - 1_000)}`]);
    expect(freshDoneClears([cleared], new Set(fresh.map((entry) => entry.key)), NOW)).toEqual([]);

    const sessions = [
      requirementItem("1", NOW, "r1", { runStatus: { running: true, pendingApprovals: 0, lastTurnOutcome: null } }),
      requirementItem("2", NOW, "r1", { runStatus: { running: false, pendingApprovals: 2, lastTurnOutcome: null } }),
      requirementItem("3", NOW),
    ];
    const statusOf = (entry: SessionListItemDto): SessionUiStatus => (entry.id === "1" ? "running" : entry.id === "2" ? "approval" : "idle");
    expect(groupMarkCounts(sessions, statusOf, toSessionMarks([mark("session", "3", { mark: "parked" }), done("session", "2", 1)]))).toEqual({
      total: 3,
      running: 1,
      approval: 1,
      error: 0,
      active: 0,
      parked: 1,
      done: 1,
    });

    // 批量结束（会话列表已结束分栏 4.3）：只「普通会话」里、够久没动、没有标记、没置顶、不需要处理的；只有备注的照样算。
    const old = NOW - 10 * DAY;
    const candidates = [
      item("ok", { lastActivityAt: old }),
      item("noted", { lastActivityAt: old }),
      item("recent", { lastActivityAt: NOW - 2 * DAY }),
      item("parked", { lastActivityAt: old }),
      item("ended", { lastActivityAt: old }),
      item("pinned", { lastActivityAt: old }),
      item("waiting", { lastActivityAt: old }),
      requirementItem("req", old),
    ];
    const staleOf = (days: number) =>
      staleGeneralSessions(candidates, {
        days,
        now: NOW,
        marks: toSessionMarks([mark("session", "noted", { note: "备注" }), mark("session", "parked", { mark: "parked" }), done("session", "ended", 1)]),
        pins: [pin("session", "pinned", 1)],
        statusOf: (entry) => (entry.id === "waiting" ? "approval" : "idle"),
      }).map((entry) => entry.id);
    expect(staleOf(7)).toEqual(["ok", "noted"]);
    expect(staleOf(30)).toEqual([]);
  });

});

let root: Root | null = null;
let queryClient: QueryClient;

async function render(element: ReactElement): Promise<HTMLElement> {
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root?.render(
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>{element}</TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  return container;
}

async function rerender(element: ReactElement) {
  await act(async () =>
    root?.render(
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>{element}</TooltipProvider>
      </QueryClientProvider>,
    ),
  );
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const noop = () => undefined;
const baseProps = {
  loading: false,
  error: null,
  hasMore: false,
  loadingMore: false,
  activeSessionId: null,
  live: null,
  keyword: "",
  canCreate: true,
  createDisabledReason: "",
  filter: "all",
  onFilterChange: noop,
  onKeywordChange: noop,
  onLoadMore: noop,
  onOpen: noop,
  onCreate: noop,
  onRename: noop,
  onArchive: noop,
  onDelete: noop,
} satisfies Partial<ComponentProps<typeof SessionList>>;

const rowsOf = (node: ParentNode) => [...node.querySelectorAll('[data-testid="session-row"]')].map((row) => row.getAttribute("data-session-id"));
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
const openMenu = async (label: string) => {
  const trigger = document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
  expect(trigger, label).not.toBeNull();
  await act(async () => {
    trigger?.focus();
    trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
};
const menuItem = (text: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((entry) => entry.textContent === text);
const choose = async (text: string) => {
  const entry = menuItem(text);
  expect(entry, text).toBeDefined();
  await act(async () => entry?.click());
  await settle();
};
const card = () => document.querySelector<HTMLElement>('[data-testid="session-mark-card"]');
const click = async (element: Element | null | undefined) => {
  expect(element).toBeTruthy();
  await act(async () => (element as HTMLElement).click());
  await settle();
};
const typeInto = async (element: HTMLTextAreaElement, value: string) => {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const pointer = (type: string, relatedTarget: EventTarget | null = null) => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, relatedTarget });
  Object.defineProperty(event, "pointerType", { value: "mouse" });
  return event;
};

const response = (item: SessionMarkDto | null, overwrittenNote: UpdateSessionMarkResponse["overwrittenNote"] = null): UpdateSessionMarkResponse => ({ item, overwrittenNote });

describe("会话列表标记 · 界面", () => {
  beforeEach(() => window.localStorage.clear());

  it("标题后的小标签与便签图标；已结束的不在「全部」，「已结束」旁亮状态点；切到「已结束」照样分组、组头是这一栏的数；「需要我」里带已结束小标签", async () => {
    const items = [
      requirementItem("a", NOW),
      requirementItem("b", NOW - 1_000, "r1", { runStatus: { running: false, pendingApprovals: 1, lastTurnOutcome: null } }),
      item("g", { lastActivityAt: NOW - 2_000 }),
    ];
    const marks = toSessionMarks([mark("session", "a", { mark: "active", markedAt: 1, note: "等后端" }), done("session", "b", 1), mark("session", "g", { note: "备注" })]);
    const props = { ...baseProps, items, marks, collapseScope: "p1" };
    const node = await render(<SessionList {...props} />);
    const badge = node.querySelector('[data-session-id="a"] [data-testid="session-mark-badge"]');
    expect(badge?.getAttribute("data-mark")).toBe("active");
    expect(badge?.textContent).toContain("标记：推进中");
    expect(node.querySelector('[data-session-id="a"] [data-testid="session-note-indicator"]')).not.toBeNull();
    expect(node.querySelector('[data-session-id="g"] [data-testid="session-mark-badge"]')).toBeNull();
    expect(node.querySelector('[data-session-id="g"] [data-testid="session-note-indicator"]')).not.toBeNull();
    // b 结束了：不在「全部」；组头数字是这一栏里显示的；「已结束」旁亮「等你确认」；没有「已完成」折叠了。
    expect(rowsOf(node)).toEqual(["a", "g"]);
    expect(node.querySelector('[data-group-key="requirement:r1"] [data-testid="session-group-toggle"]')?.textContent).toContain("1 个会话");
    const attention = node.querySelector('[data-testid="session-ended-attention"]');
    expect(attention?.getAttribute("data-status")).toBe("approval");
    expect(attention?.closest("button")?.textContent).toBe("已结束已结束的会话里有等你确认的");
    expect(node.querySelector('[data-session-filter="all"]')?.getAttribute("title")).toBe("不含已结束的");

    await rerender(<SessionList {...props} filter="ended" />);
    expect(rowsOf(node)).toEqual(["b"]);
    expect(node.querySelector('[data-group-key="requirement:r1"] [data-testid="session-group-toggle"]')?.textContent).toContain("1 个会话");
    // 「已结束」里不再带「已结束」小标签。
    expect(node.querySelector('[data-session-id="b"] [data-testid="session-mark-badge"]')).toBeNull();

    await rerender(<SessionList {...props} filter="needs-me" />);
    expect(rowsOf(node)).toEqual(["b"]);
    expect(node.querySelector('[data-session-id="b"] [data-testid="session-mark-badge"]')?.getAttribute("data-mark")).toBe("done");
  });

  it("整组结束挪进「已结束」；「全部」里搜到已结束的给提示、点了切过去；「已结束」的折叠分开记，打开的会话在折叠的组里时展开一次", async () => {
    const items = [requirementItem("a", NOW), requirementItem("x", NOW - 1_000, "r2"), item("g", { lastActivityAt: NOW - 2_000 })];
    const marks = toSessionMarks([mark("requirement", "r2", { mark: "done", markedAt: 1, note: "已交给测试" })]);
    const onFilterChange = vi.fn();
    const props = { ...baseProps, items, marks, collapseScope: "p1", onFilterChange };
    const node = await render(<SessionList {...props} />);
    expect(rowsOf(node)).toEqual(["a", "g"]);
    expect(node.querySelector('[data-testid="session-ended-matches"]')).toBeNull();
    await rerender(<SessionList {...props} keyword="交给测试" />);
    expect(rowsOf(node)).toEqual([]);
    expect(node.querySelector('[data-testid="sessions-empty"]')?.textContent).toContain("没有找到「交给测试」");
    const hint = node.querySelector('[data-testid="session-ended-matches"]');
    expect(hint?.textContent).toBe("已结束里还有 1 个匹配 ·查看");
    await click(hint);
    expect(onFilterChange).toHaveBeenLastCalledWith("ended");

    await rerender(<SessionList {...props} filter="ended" />);
    expect(rowsOf(node)).toEqual(["x"]);
    await click(node.querySelector('[data-group-key="requirement:r2"] [data-testid="session-group-toggle"]'));
    expect(rowsOf(node)).toEqual([]);
    expect(JSON.parse(window.localStorage.getItem("suduo.sessions.endedCollapsed.p1") ?? "[]")).toEqual(["requirement:r2"]);
    expect(window.localStorage.getItem("suduo.sessions.collapsed.p1")).toBeNull();
    await rerender(<SessionList {...props} filter="ended" activeSessionId="x" />);
    expect(node.querySelector('[data-group-key="requirement:r2"]')?.getAttribute("data-collapsed")).toBe("false");
    expect(rowsOf(node)).toEqual(["x"]);
    // 「已结束」里不能拖、没有「移动」。
    await openMenu("会话「会话 x」的更多操作");
    expect(document.querySelector('[data-testid="session-move"]')).toBeNull();
  });

  it("「…」→「备注与标记…」：卡片里改标记、写备注（带开始编辑时的备注时间）；被别处改过时告知并可恢复那一版", async () => {
    const items = [requirementItem("a", NOW)];
    let current = mark("session", "a", { note: "第一版", noteUpdatedAt: 1_000 });
    const onUpdateMark = vi.fn(async (_kind: string, _targetId: string, change: { mark?: SessionMarkDto["mark"]; note?: string | null }) => {
      current = {
        ...current,
        ...(change.mark === undefined ? {} : { mark: change.mark, markedAt: change.mark === null ? null : 2_000 }),
        ...(change.note === undefined ? {} : { note: change.note, noteUpdatedAt: 3_000 }),
      };
      return response(current, change.note === "我的" ? { note: "别处的", updatedAt: 2_500 } : null);
    });
    const props = { ...baseProps, items, onUpdateMark };
    const node = await render(<SessionList {...props} marks={toSessionMarks([current])} />);
    await openMenu("会话「会话 a」的更多操作");
    await choose("备注与标记…");
    expect(card()?.getAttribute("aria-label")).toBe("「会话 a」的备注与标记");
    expect(card()?.textContent).toContain("第一版");
    expect(card()?.textContent).toContain("属于 REQ-12 订单导出");
    expect(card()?.contains(document.activeElement)).toBe(true);

    await click(card()?.querySelector('[data-testid="session-mark-option"][data-mark="parked"]'));
    expect(onUpdateMark).toHaveBeenLastCalledWith("session", "a", { mark: "parked" }, "会话 a");
    await rerender(<SessionList {...props} marks={toSessionMarks([current])} />);
    expect(card()?.querySelector('[data-mark="parked"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(node.querySelector('[data-session-id="a"] [data-testid="session-mark-badge"]')?.getAttribute("data-mark")).toBe("parked");
    // 再点当前那种 = 去掉。
    await click(card()?.querySelector('[data-testid="session-mark-option"][data-mark="parked"]'));
    expect(onUpdateMark).toHaveBeenLastCalledWith("session", "a", { mark: null }, "会话 a");

    await click(card()?.querySelector('[data-testid="session-note-edit"]'));
    const input = card()?.querySelector<HTMLTextAreaElement>('[data-testid="session-note-input"]');
    expect(input?.value).toBe("第一版");
    if (input === null || input === undefined) throw new Error("no input");
    await typeInto(input, "我的");
    await click(card()?.querySelector('[data-testid="session-note-save"]'));
    expect(onUpdateMark).toHaveBeenLastCalledWith("session", "a", { note: "我的", noteBasis: 1_000 }, "会话 a");
    await rerender(<SessionList {...props} marks={toSessionMarks([current])} />);
    expect(card()?.querySelector('[data-testid="session-note-overwritten"]')?.textContent).toContain("在别处改过");
    expect(card()?.querySelector('[data-testid="session-note-overwritten"]')?.textContent).toContain("别处的");
    // 卡片关了再打开：被盖掉的那一版还在，还能恢复（复核 M4）。
    await act(async () => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await settle();
    expect(card()).toBeNull();
    await openMenu("会话「会话 a」的更多操作");
    await choose("备注与标记…");
    expect(card()?.querySelector('[data-testid="session-note-overwritten"]')).not.toBeNull();
    await click(card()?.querySelector('[data-testid="session-note-restore"]'));
    expect(onUpdateMark).toHaveBeenLastCalledWith("session", "a", { note: "别处的", noteBasis: 3_000 }, "会话 a");
    expect(card()?.querySelector('[data-testid="session-note-overwritten"]')).toBeNull();
    expect(window.localStorage.getItem("suduo.sessions.noteOverwritten.session:a")).toBeNull();

    // Esc 关卡片：焦点回到「…」。
    await act(async () => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await settle();
    expect(card()).toBeNull();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("会话「会话 a」的更多操作");
  });

  it("停在带标记或备注的名字上半秒弹出卡片（不抢焦点）、移开收起；没有的不自动弹", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const items = [requirementItem("a", NOW), requirementItem("b", NOW - 1_000)];
    const node = await render(<SessionList {...baseProps} items={items} marks={toSessionMarks([mark("session", "a", { note: "等后端" })])} onUpdateMark={vi.fn()} />);
    const titleOf = (id: string) => node.querySelector<HTMLElement>(`[data-session-id="${id}"] [data-testid="session-row-title"]`);
    await act(async () => {
      titleOf("b")?.dispatchEvent(pointer("pointerover"));
      vi.advanceTimersByTime(600);
    });
    expect(card()).toBeNull();
    await act(async () => {
      titleOf("b")?.dispatchEvent(pointer("pointerout"));
      titleOf("a")?.dispatchEvent(pointer("pointerover"));
      vi.advanceTimersByTime(300);
    });
    expect(card()).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(card()?.textContent).toContain("等后端");
    expect(card()?.contains(document.activeElement)).toBe(false);
    // 移开名字、还在这一行里（往卡片那边走）：不收（复核 M6）。
    const rowA = node.querySelector<HTMLElement>('[data-session-id="a"]');
    await act(async () => {
      titleOf("a")?.dispatchEvent(pointer("pointerout", rowA?.querySelector("button") ?? null));
      vi.advanceTimersByTime(1_000);
    });
    expect(card()).not.toBeNull();
    // 离开整行：稍等收起。
    await act(async () => {
      rowA?.querySelector("button")?.dispatchEvent(pointer("pointerout", document.body));
      vi.advanceTimersByTime(200);
    });
    expect(card()).not.toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(card()).toBeNull();
  });

  it("一张卡从菜单打开着时，停在别的名字上不再弹第二张（复核 L6）", async () => {
    const items = [requirementItem("a", NOW), requirementItem("b", NOW - 1_000)];
    const node = await render(
      <SessionList {...baseProps} items={items} marks={toSessionMarks([mark("session", "a", { note: "甲" }), mark("session", "b", { note: "乙" })])} onUpdateMark={vi.fn()} />,
    );
    await openMenu("会话「会话 a」的更多操作");
    await choose("备注与标记…");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(async () => {
      node.querySelector('[data-session-id="b"] [data-testid="session-row-title"]')?.dispatchEvent(pointer("pointerover"));
      vi.advanceTimersByTime(800);
    });
    expect(document.querySelectorAll('[data-testid="session-mark-card"]')).toHaveLength(1);
    expect(card()?.textContent).toContain("甲");
  });

  it("在卡片里标已结束：行挪去「已结束」，焦点放到「已结束」分栏上，不落回页面开头（复核 M3）", async () => {
    const items = [requirementItem("a", NOW), requirementItem("b", NOW - 1_000)];
    let marks = toSessionMarks([mark("session", "a", { note: "做完了" })]);
    const onUpdateMark = vi.fn(async () => {
      marks = toSessionMarks([mark("session", "a", { mark: "done", markedAt: 2, note: "做完了" })]);
      return response(marks.get("session:a") ?? null);
    });
    const node = await render(<SessionList {...baseProps} items={items} marks={marks} onUpdateMark={onUpdateMark} />);
    await openMenu("会话「会话 a」的更多操作");
    await choose("备注与标记…");
    await click(card()?.querySelector('[data-testid="session-mark-option"][data-mark="done"]'));
    await rerender(<SessionList {...baseProps} items={items} marks={marks} onUpdateMark={onUpdateMark} />);
    await settle();
    expect(rowsOf(node)).toEqual(["b"]);
    expect(document.activeElement).toBe(node.querySelector('[data-session-filter="ended"]')?.closest("button"));
  });

  it("「…」里一键标为已结束 / 取消已结束；整组结束了、自己没标的会话没有这一项；组头「⋯」里标整组", async () => {
    const items = [
      requirementItem("a", NOW),
      requirementItem("b", NOW - 1_000),
      requirementItem("x", NOW - 2_000, "r2", { requirement: { remoteRequirementId: "r2", number: 9, title: "首页改版" } }),
      item("g"),
    ];
    const onUpdateMark = vi.fn(async () => response(null));
    const props = { ...baseProps, items, onUpdateMark, marks: toSessionMarks([done("session", "b", 1), done("requirement", "r2", 1)]) };
    await render(<SessionList {...props} />);
    await openMenu("会话「会话 a」的更多操作");
    await choose("标为已结束");
    expect(onUpdateMark).toHaveBeenLastCalledWith("session", "a", { mark: "done" }, "会话 a");
    await openMenu("「REQ-12 订单导出」的更多操作");
    await choose("标为已结束");
    expect(onUpdateMark).toHaveBeenLastCalledWith("requirement", "r1", { mark: "done" }, "REQ-12 订单导出");

    await rerender(<SessionList {...props} filter="ended" />);
    await openMenu("会话「会话 b」的更多操作");
    await choose("取消已结束");
    expect(onUpdateMark).toHaveBeenLastCalledWith("session", "b", { mark: null }, "会话 b");
    // x 自己没标、整组结束了：取消要到组头。
    await openMenu("会话「会话 x」的更多操作");
    expect(menuItem("取消已结束")).toBeUndefined();
    expect(menuItem("标为已结束")).toBeUndefined();
    await act(async () => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await settle();
    // r1 自己没标（b 是单独标的）：组头仍是「标为已结束」；r2 整组标了：「取消已结束」。
    await openMenu("「REQ-12 订单导出」的更多操作");
    expect(menuItem("取消已结束")).toBeUndefined();
    await act(async () => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await settle();
    await openMenu("「REQ-9 首页改版」的更多操作");
    await choose("取消已结束");
    expect(onUpdateMark).toHaveBeenLastCalledWith("requirement", "r2", { mark: null }, "REQ-9 首页改版");
  });

  it("「普通会话」组头「⋯」→ 把一段时间没动的标为已结束：选天数、写会标几个，确认后交给页面；只在「全部」里有", async () => {
    const old = NOW - 10 * DAY;
    const items = [item("g1", { lastActivityAt: old }), item("g2", { lastActivityAt: NOW - 40 * DAY }), item("g3", { lastActivityAt: NOW }), item("p", { lastActivityAt: old })];
    const onEndMany = vi.fn();
    const props = { ...baseProps, items, onUpdateMark: vi.fn(), onEndMany, marks: toSessionMarks([mark("session", "p", { mark: "parked" })]) };
    await render(<SessionList {...props} />);
    await openMenu("「普通会话」的更多操作");
    await choose("把一段时间没动的标为已结束…");
    const dialog = () => document.querySelector('[data-testid="session-end-stale-dialog"]');
    const count = () => dialog()?.querySelector('[data-testid="session-end-stale-count"]')?.textContent;
    // 默认 30 天：只有 g2。
    expect(count()).toContain("会标 1 个会话");
    await click(dialog()?.querySelector('button[role="radio"][value="7"]'));
    expect(count()).toContain("会标 2 个会话");
    await click(dialog()?.querySelector('[data-testid="session-end-stale-confirm"]'));
    expect(onEndMany.mock.calls[0]?.[0].map((entry: SessionListItemDto) => entry.id)).toEqual(["g1", "g2"]);
    expect(dialog()).toBeNull();

    await rerender(<SessionList {...props} filter="ended" />);
    expect(document.querySelector('[aria-label="「普通会话」的更多操作"]')).toBeNull();
  });

  it("标记还没读到时不急着展开：读到之后打开的会话已结束，「全部」里它的组照旧折叠，到「已结束」里才看得见（复核 M1）", async () => {
    window.localStorage.setItem("suduo.sessions.collapsed.p1", JSON.stringify(["requirement:r1"]));
    const items = [requirementItem("a", NOW), requirementItem("b", NOW - 1_000)];
    const props = { ...baseProps, items, activeSessionId: "b", collapseScope: "p1" };
    const node = await render(<SessionList {...props} marks={toSessionMarks([])} marksReady={false} />);
    const r1 = () => node.querySelector('[data-group-key="requirement:r1"]')?.getAttribute("data-collapsed");
    expect(r1()).toBe("true");
    await rerender(<SessionList {...props} marks={toSessionMarks([done("session", "b", 1)])} marksReady />);
    expect(r1()).toBe("true");
    expect(rowsOf(node)).toEqual([]);
    await rerender(<SessionList {...props} filter="ended" marks={toSessionMarks([done("session", "b", 1)])} marksReady />);
    expect(r1()).toBe("false");
    expect(rowsOf(node)).toEqual(["b"]);
  });

  it("带回草稿再保存：用的是最初开始编辑时的备注时间，这期间别处改过照样能发现（复核 M5）", async () => {
    window.localStorage.setItem("suduo.sessions.noteDraft.session:g", JSON.stringify({ text: "草稿", basis: 1_000 }));
    const onUpdateMark = vi.fn(async () => response(mark("session", "g", { note: "草稿", noteUpdatedAt: 3_000 })));
    await render(<SessionList {...baseProps} items={[item("g")]} marks={toSessionMarks([mark("session", "g", { note: "别处的新版", noteUpdatedAt: 2_000 })])} onUpdateMark={onUpdateMark} />);
    await openMenu("会话「会话 g」的更多操作");
    await choose("备注与标记…");
    await click(card()?.querySelector('[data-testid="session-note-edit"]'));
    expect(card()?.querySelector<HTMLTextAreaElement>('[data-testid="session-note-input"]')?.value).toBe("草稿");
    await click(card()?.querySelector('[data-testid="session-note-save"]'));
    expect(onUpdateMark).toHaveBeenLastCalledWith("session", "g", { note: "草稿", noteBasis: 1_000 }, "会话 g");
  });

  it("没保存的备注草稿：切走再回来、打开编辑时带回来，可放弃；取消就丢掉", async () => {
    const items = [item("g")];
    const props = { ...baseProps, items, marks: toSessionMarks([]), onUpdateMark: vi.fn(async () => response(null)) };
    await render(<SessionList {...props} />);
    await openMenu("会话「会话 g」的更多操作");
    await choose("备注与标记…");
    expect(card()?.textContent).toContain("还没有备注");
    await click(card()?.querySelector('[data-testid="session-note-add"]'));
    const input = card()?.querySelector<HTMLTextAreaElement>('[data-testid="session-note-input"]');
    if (input === null || input === undefined) throw new Error("no input");
    await typeInto(input, "写了一半");
    expect(JSON.parse(window.localStorage.getItem("suduo.sessions.noteDraft.session:g") ?? "null")).toEqual({ text: "写了一半", basis: null });
    // 切走（列表卸掉）再回来：草稿留着。
    await act(async () => root?.unmount());
    document.body.innerHTML = "";
    await render(<SessionList {...props} />);
    expect(card()).toBeNull();
    await openMenu("会话「会话 g」的更多操作");
    await choose("备注与标记…");
    await click(card()?.querySelector('[data-testid="session-note-add"]'));
    expect(card()?.querySelector<HTMLTextAreaElement>('[data-testid="session-note-input"]')?.value).toBe("写了一半");
    expect(card()?.querySelector('[data-testid="session-note-draft"]')?.textContent).toContain("上次没保存的内容");
    await click([...(card()?.querySelectorAll("button") ?? [])].find((button) => button.textContent === "取消"));
    expect(window.localStorage.getItem("suduo.sessions.noteDraft.session:g")).toBeNull();
  });

  it("组卡片：组里会话的计数、看板上的状态（只读）、打开需求；「普通会话」组没有卡片入口", async () => {
    vi.spyOn(api, "getRequirement").mockResolvedValue({ id: "r1", number: 12, title: "订单导出", status: "in_development" } as unknown as Awaited<
      ReturnType<typeof api.getRequirement>
    >);
    const items = [
      requirementItem("a", NOW, "r1", { runStatus: { running: true, pendingApprovals: 0, lastTurnOutcome: null } }),
      requirementItem("b", NOW - 1_000),
      item("g", { lastActivityAt: NOW - 2_000 }),
    ];
    const onOpenGroup = vi.fn();
    const onUpdateMark = vi.fn(async () => response(mark("requirement", "r1", { mark: "active", markedAt: 1 })));
    await render(
      <SessionList
        {...baseProps}
        items={items}
        marks={toSessionMarks([mark("requirement", "r1", { mark: "active", markedAt: 1, note: "等后端" }), done("session", "b", 1)])}
        onUpdateMark={onUpdateMark}
        onOpenGroup={onOpenGroup}
        onReorder={noop}
      />,
    );
    expect(document.querySelector('[data-group-key="requirement:r1"] [data-testid="session-mark-badge"]')?.getAttribute("data-mark")).toBe("active");
    await openMenu("「REQ-12 订单导出」的更多操作");
    await choose("备注与标记…");
    expect(card()?.querySelector('[data-testid="session-group-card-counts"]')?.textContent).toBe("2 个会话 · 1 运行中 · 1 已结束");
    await settle();
    expect(card()?.querySelector('[data-testid="session-group-board-status"]')?.textContent).toBe("看板上：开发中");
    await click(card()?.querySelector('[data-testid="session-mark-clear"]'));
    expect(onUpdateMark).toHaveBeenLastCalledWith("requirement", "r1", { mark: null }, "REQ-12 订单导出");
    await click([...(card()?.querySelectorAll("button") ?? [])].find((button) => button.textContent === "打开需求"));
    expect(onOpenGroup).toHaveBeenCalledTimes(1);
    // 「普通会话」组的「⋯」（有「移动」）里没有卡片入口。
    await act(async () => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await settle();
    await openMenu("「普通会话」的更多操作");
    expect(menuItem("备注与标记…")).toBeUndefined();
  });

  it("写回顺序时已结束的项留在原位：组里、置顶区", async () => {
    const items = [requirementItem("a", NOW), requirementItem("b", NOW - 1_000), requirementItem("c", NOW - 2_000), item("g1"), item("g2"), item("g3")];
    const order: ListOrder = new Map([
      ["group:requirement:r1", ["session:a", "session:b", "session:c"]],
      ["pinned", ["session:g1", "session:g2", "session:g3"]],
    ]);
    const onReorder = vi.fn();
    await render(
      <SessionList
        {...baseProps}
        items={items}
        order={order}
        onReorder={onReorder}
        pins={[pin("session", "g1", 3), pin("session", "g2", 2), pin("session", "g3", 1)]}
        onPin={noop}
        onUnpin={noop}
        marks={toSessionMarks([done("session", "b", 1), done("session", "g2", 1)])}
      />,
    );
    const move = async (label: string, entry: string) => {
      await openMenu(label);
      await click(document.querySelector('[data-testid="session-move"]'));
      await choose(entry);
    };
    await move("会话「会话 c」的更多操作", "上移");
    expect(onReorder).toHaveBeenLastCalledWith("group:requirement:r1", ["session:c", "session:a", "session:b"]);
    await move("会话「会话 g3」的更多操作", "上移");
    expect(onReorder).toHaveBeenLastCalledWith("pinned", ["session:g3", "session:g1", "session:g2"]);
  });

  it("父会话结束了、子会话没结束：「全部」里照看到的先后挪，子会话占父会话那一格（已结束分栏复核 M1）", async () => {
    const items = [requirementItem("c", NOW, "r1", { parentSessionId: "p", relation: "continue" }), requirementItem("o", NOW - 1_000), requirementItem("p", NOW - 2_000)];
    const onReorder = vi.fn();
    const props = { ...baseProps, items, onReorder, marks: toSessionMarks([done("session", "p", 1)]) };
    const node = await render(<SessionList {...props} />);
    expect(rowsOf(node)).toEqual(["c", "o"]);
    const move = async (label: string, entry: string) => {
      await openMenu(label);
      await click(document.querySelector('[data-testid="session-move"]'));
      await choose(entry);
    };
    // 没拖过：看到的是 c 在上；把 o 上移到 c 上面 = o 排到 p 那一格前面。
    await move("会话「会话 o」的更多操作", "上移");
    expect(onReorder).toHaveBeenLastCalledWith("group:requirement:r1", ["session:o", "session:p"]);
    // 记过顺序之后，c 显示在 p 那一格；把 c 上移 = p 那一格挪上去。
    await rerender(<SessionList {...props} order={new Map([["group:requirement:r1", ["session:o", "session:p"]]])} />);
    expect(rowsOf(node)).toEqual(["o", "c"]);
    await move("会话「会话 c」的更多操作", "上移");
    expect(onReorder).toHaveBeenLastCalledWith("group:requirement:r1", ["session:p", "session:o"]);
  });

  it("没拖过时组这一层按看得见的会话排：最近的会话结束了的组上移照样生效（已结束分栏复核 M1）", async () => {
    const items = [
      requirementItem("a", NOW),
      requirementItem("b", NOW - 5_000),
      requirementItem("x", NOW - 1_000, "r2", { requirement: { remoteRequirementId: "r2", number: 9, title: "首页改版" } }),
    ];
    const onReorder = vi.fn();
    const node = await render(<SessionList {...baseProps} items={items} onReorder={onReorder} marks={toSessionMarks([done("session", "a", 1)])} />);
    expect(rowsOf(node)).toEqual(["x", "b"]);
    await openMenu("「REQ-12 订单导出」的更多操作");
    await click(document.querySelector('[data-testid="session-move"]'));
    await choose("上移");
    expect(onReorder).toHaveBeenLastCalledWith("groups", ["requirement:r1", "requirement:r2"]);
  });

  it("在「全部」与「运行中」之间切换不冲掉记住的折叠；「已结束」里组头没有「组内恢复默认顺序」（已结束分栏复核 M2、L1）", async () => {
    const items = [
      requirementItem("a", NOW, "r1", { runStatus: { running: true, pendingApprovals: 0, lastTurnOutcome: null } }),
      requirementItem("b", NOW - 1_000),
    ];
    const props = {
      ...baseProps,
      items,
      activeSessionId: "a",
      collapseScope: "p1",
      onReorder: noop,
      onResetOrder: noop,
      onUpdateMark: vi.fn(),
      order: new Map([["group:requirement:r1", ["session:b", "session:a"]]]) as ListOrder,
    };
    const node = await render(<SessionList {...props} marks={toSessionMarks([])} />);
    await click(node.querySelector('[data-group-key="requirement:r1"] [data-testid="session-group-toggle"]'));
    expect(JSON.parse(window.localStorage.getItem("suduo.sessions.collapsed.p1") ?? "[]")).toEqual(["requirement:r1"]);
    await rerender(<SessionList {...props} marks={toSessionMarks([])} filter="running" />);
    await rerender(<SessionList {...props} marks={toSessionMarks([])} />);
    expect(node.querySelector('[data-group-key="requirement:r1"]')?.getAttribute("data-collapsed")).toBe("true");
    expect(JSON.parse(window.localStorage.getItem("suduo.sessions.collapsed.p1") ?? "[]")).toEqual(["requirement:r1"]);

    await rerender(<SessionList {...props} marks={toSessionMarks([done("session", "b", 1)])} filter="ended" />);
    await openMenu("「REQ-12 订单导出」的更多操作");
    expect(menuItem("组内恢复默认顺序")).toBeUndefined();
    expect(menuItem("标为已结束")).toBeDefined();
  });
});
