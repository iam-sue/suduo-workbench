// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectMemoryDto, ProjectMemoryOpeningDto, ProjectMemoryResponse } from "@suduo/client-contracts";

const apiMocks = vi.hoisted(() => ({
  getProjectMemory: vi.fn(),
  updateProjectMemorySettings: vi.fn(),
  createProjectMemory: vi.fn(),
  updateProjectMemory: vi.fn(),
  deleteProjectMemory: vi.fn(),
  restoreProjectMemory: vi.fn(),
  listProjectMemoryRevisions: vi.fn(),
}));
const toastMocks = vi.hoisted(() => ({ toast: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }));
const navigateMock = vi.hoisted(() => vi.fn());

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
  toast: Object.assign(toastMocks.toast, { success: toastMocks.success, error: toastMocks.error, warning: toastMocks.warning, info: toastMocks.info }),
  Toaster: () => null,
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigateMock }));
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { dynamicToolTitle } from "../src/event-projection/suduo-tools.js";
import {
  EMPTY_MEMORY_DRAFT,
  endedRequirementKeySet,
  isRequirementEnded,
  memoryDraftErrors,
  memoryLength,
  memoryOpeningSummary,
  memorySourceLabel,
  openingShownIdSet,
  sameMemoryDraft,
} from "../src/features/project-memory/logic.js";
import { ProjectMemorySetting } from "../src/features/project-memory/ProjectMemorySetting.js";
import { applyLocalePreference } from "../src/i18n/locale.js";
import { messagesFor } from "../src/i18n/messages/index.js";

/** 项目设置「记忆」（ADR-0028；需求「项目记忆、知识库与工作方式」4.1.4、4.1.5）：列表、开关、新建 / 编辑、删除与恢复、时间线动作名。 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const zh = messagesFor("zh-CN").projectMemory;
const NOW = Date.now();

function item(overrides: Partial<ProjectMemoryDto> = {}): ProjectMemoryDto {
  return {
    id: "m1",
    projectId: "p1",
    name: "本机跑测试先设 TMPDIR",
    description: "附件测试要真实路径",
    type: "feedback",
    content: "export TMPDIR=…",
    requirementKey: null,
    source: { kind: "agent", sessionId: "s1", sessionTitle: "修复附件上传", agentId: "claude-code" },
    createdAt: NOW - 120_000,
    updatedAt: NOW - 120_000,
    deletedAt: null,
    secretHits: 0,
    ...overrides,
  };
}

function emptyOpening(overrides: Partial<ProjectMemoryOpeningDto> = {}): ProjectMemoryOpeningDto {
  return {
    shownIds: [],
    hidden: { user: 0, feedback: 0, project: 0, reference: 0 },
    endedHidden: 0,
    stableHidden: 0,
    ...overrides,
  };
}

function overview(overrides: Partial<ProjectMemoryResponse> = {}): ProjectMemoryResponse {
  const settings = overrides.settings ?? { enabled: true, autoSave: true };
  const items = overrides.items ?? [item()];
  const opening = overrides.opening ?? emptyOpening({ shownIds: settings.enabled ? items.map((entry) => entry.id) : [] });
  return { settings, items, deleted: [], opening, endedRequirementKeys: [], ...overrides };
}

let root: Root | null = null;
let node: HTMLElement | null = null;
let queryClient: QueryClient | null = null;

beforeEach(() => {
  applyLocalePreference("zh-CN");
  for (const mock of [...Object.values(apiMocks), ...Object.values(toastMocks), navigateMock]) mock.mockReset();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  node?.remove();
  node = null;
  queryClient?.clear();
  document.body.innerHTML = "";
});

async function flush(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function render(element: ReactNode): Promise<void> {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () =>
    root!.render(
      <QueryClientProvider client={queryClient!}>
        <TooltipProvider>{element}</TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  await flush();
}

const $ = (testid: string, scope: ParentNode = document) => scope.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
const $$ = (testid: string, scope: ParentNode = document) => Array.from(scope.querySelectorAll<HTMLElement>(`[data-testid="${testid}"]`));

async function click(element: Element | null | undefined): Promise<void> {
  expect(element).toBeTruthy();
  await act(async () => (element as HTMLElement).click());
  await flush();
}

async function typeInto(element: HTMLElement | null, value: string): Promise<void> {
  expect(element).toBeTruthy();
  const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
    element!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush(2);
}

function toastTexts(mock: ReturnType<typeof vi.fn>): string[] {
  return mock.mock.calls.map((call) => String((call[0] as ReactElement<{ children: unknown }>).props.children));
}

describe("表单逻辑", () => {
  it("字段校验与本机服务一致：空、超长；字数按字符算", () => {
    const text = zh.dialog;
    expect(memoryDraftErrors(EMPTY_MEMORY_DRAFT, text)).toEqual({ name: text.nameRequired, description: text.descriptionRequired, content: text.contentRequired, requirementKey: null });
    const ok = { name: "发版流程", description: "打包再发布", type: "reference" as const, content: "正文", requirementKey: "" };
    expect(memoryDraftErrors(ok, text)).toEqual({ name: null, description: null, content: null, requirementKey: null });
    expect(memoryDraftErrors({ ...ok, requirementKey: "lk-12" }, text).requirementKey).toBeNull();
    expect(memoryDraftErrors({ ...ok, requirementKey: "十二" }, text).requirementKey).toBe(text.requirementInvalid);
    expect(memoryDraftErrors({ ...ok, name: "好".repeat(81) }, text).name).toBe(text.tooLong(80));
    expect(memoryDraftErrors({ ...ok, name: "😀".repeat(80) }, text).name).toBeNull();
    expect(memoryDraftErrors({ ...ok, description: "x".repeat(201) }, text).description).toBe(text.tooLong(200));
    expect(memoryDraftErrors({ ...ok, content: "x".repeat(8001) }, text).content).toBe(text.tooLong(8000));
    expect(memoryLength("😀a")).toBe(2);
    expect(sameMemoryDraft(ok, { ...ok })).toBe(true);
    expect(sameMemoryDraft(ok, { ...ok, type: "project" })).toBe(false);
  });

  it("来源的说法", () => {
    expect(memorySourceLabel({ kind: "user" }, zh.source)).toBe("我写的");
    expect(memorySourceLabel({ kind: "agent", sessionId: "s1", sessionTitle: "修复附件上传", agentId: "claude-code" }, zh.source)).toBe("Claude Code · 修复附件上传");
    expect(memorySourceLabel({ kind: "agent", sessionId: null, sessionTitle: null, agentId: null }, zh.source)).toBe("Codex · 会话已删除");
  });

  it("开场汇总、进开场集合与需求已结束判断", () => {
    const items = [item({ id: "m1" }), item({ id: "m2" }), item({ id: "m3", requirementKey: "LK-12" })];
    // 关着或空列表：不显示汇总，进开场集合为空。
    expect(memoryOpeningSummary(overview({ settings: { enabled: false, autoSave: true }, items, opening: emptyOpening({ shownIds: ["m1"] }) }))).toBeNull();
    expect(openingShownIdSet(overview({ settings: { enabled: false, autoSave: true }, items, opening: emptyOpening({ shownIds: ["m1"] }) })).size).toBe(0);
    expect(memoryOpeningSummary(overview({ items: [], opening: emptyOpening() }))).toBeNull();

    // 全部进开场。
    expect(memoryOpeningSummary(overview({ items, opening: emptyOpening({ shownIds: ["m1", "m2", "m3"] }) }))).toEqual({
      total: 3,
      shown: 3,
      rest: 0,
      endedHidden: 0,
      stableHidden: 0,
      allShown: true,
    });

    // 部分进开场（含已结束需求与超额稳定类）。
    const partial = overview({
      items,
      opening: emptyOpening({ shownIds: ["m1"], endedHidden: 1, stableHidden: 1 }),
      endedRequirementKeys: ["LK-12"],
    });
    expect(memoryOpeningSummary(partial)).toEqual({
      total: 3,
      shown: 1,
      rest: 2,
      endedHidden: 1,
      stableHidden: 1,
      allShown: false,
    });
    expect([...openingShownIdSet(partial)]).toEqual(["m1"]);

    const ended = endedRequirementKeySet(["LK-12"]);
    expect(isRequirementEnded("LK-12", ended)).toBe(true);
    expect(isRequirementEnded("REQ-3", ended)).toBe(false);
    expect(isRequirementEnded(null, ended)).toBe(false);
  });
});

describe("时间线上的动作名", () => {
  it("记忆工具：动作名后接是哪一条（压成一行、太长截断）；列记忆只有动作名", () => {
    const t = messagesFor("zh-CN");
    expect(dynamicToolTitle("suduo_memory_save", t, undefined, { name: "本机跑测试先设 TMPDIR", content: "…" })).toBe("记一条记忆 · 本机跑测试先设 TMPDIR");
    expect(dynamicToolTitle("suduo_memory_read", t, undefined, { name: " 发版\n流程 " })).toBe("读记忆 · 发版 流程");
    expect(dynamicToolTitle("suduo_memory_delete", t, undefined, { name: "x".repeat(80) })).toBe(`删一条记忆 · ${"x".repeat(60)}…`);
    expect(dynamicToolTitle("suduo_memory_list", t, undefined, { query: "tmp" })).toBe("列记忆");
    expect(dynamicToolTitle("suduo_memory_save", messagesFor("en"), undefined, { name: "Release steps" })).toBe("Save a memory · Release steps");
    // 别的工具不受影响。
    expect(dynamicToolTitle("suduo_requirement_get", t, undefined, { name: "x" })).toBe("查看需求");
  });
});

describe("项目设置 › 记忆", () => {
  it("列出记忆：名字、类型、说明、来源（可点进会话）、疑似密钥提示；没有记忆时给说明", async () => {
    apiMocks.getProjectMemory.mockResolvedValue(
      overview({ items: [item({ secretHits: 2 }), item({ id: "m2", name: "我的偏好", type: "user", source: { kind: "user" } })] }),
    );
    const onLeave = vi.fn();
    await render(<ProjectMemorySetting projectId="p1" onLeave={onLeave} />);
    const rows = $$("project-memory-item");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain("本机跑测试先设 TMPDIR");
    expect(rows[0]?.textContent).toContain("做法");
    expect(rows[0]?.textContent).toContain("附件测试要真实路径");
    expect($("project-memory-secret-hint", rows[0]!)?.textContent).toBe(zh.secretHint(2));
    expect(rows[1]?.textContent).toContain("我写的");
    expect($("project-memory-source-session", rows[1]!)).toBeNull();

    await click($("project-memory-source-session", rows[0]!));
    expect(onLeave).toHaveBeenCalledTimes(1);
    expect(navigateMock).toHaveBeenCalledWith({ to: "/sessions/$sessionId", params: { sessionId: "s1" } });
  });

  it("没有记忆 / 关着时的空状态；读不出来时说明", async () => {
    apiMocks.getProjectMemory.mockResolvedValue(overview({ items: [] }));
    await render(<ProjectMemorySetting projectId="p1" />);
    expect($("project-memory-empty")?.textContent).toBe(zh.empty);
    await act(async () => root?.unmount());

    apiMocks.getProjectMemory.mockResolvedValue(overview({ items: [], settings: { enabled: false, autoSave: true } }));
    await render(<ProjectMemorySetting projectId="p1" />);
    expect($("project-memory-empty")?.textContent).toBe(zh.emptyDisabled);
    expect(($("project-memory-auto-save") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => root?.unmount());

    apiMocks.getProjectMemory.mockRejectedValue(new Error("boom"));
    await render(<ProjectMemorySetting projectId="p1" />);
    expect($("inline-error")?.textContent).toContain("记忆读不出来");
  });

  it("开关：各改各的，改完重取", async () => {
    apiMocks.getProjectMemory.mockResolvedValue(overview());
    apiMocks.updateProjectMemorySettings.mockResolvedValue({ enabled: true, autoSave: false });
    await render(<ProjectMemorySetting projectId="p1" />);
    expect($("project-memory-enabled")?.getAttribute("aria-checked")).toBe("true");
    await click($("project-memory-auto-save"));
    expect(apiMocks.updateProjectMemorySettings).toHaveBeenCalledWith("p1", { autoSave: false });
    expect(apiMocks.getProjectMemory).toHaveBeenCalledTimes(2);
    await click($("project-memory-enabled"));
    expect(apiMocks.updateProjectMemorySettings).toHaveBeenLastCalledWith("p1", { enabled: false });
  });

  it("新建：空着不提交并标出来；填好后保存；名字被占用时告知改成了什么", async () => {
    apiMocks.getProjectMemory.mockResolvedValue(overview({ items: [] }));
    apiMocks.createProjectMemory.mockResolvedValue({ item: item({ id: "m9", name: "发版流程 (2)", source: { kind: "user" } }), renamedFrom: "发版流程", overwritten: null, restored: false });
    await render(<ProjectMemorySetting projectId="p1" />);
    await click($("project-memory-add"));
    expect($("project-memory-dialog")).toBeTruthy();
    await click($("project-memory-save"));
    expect(apiMocks.createProjectMemory).not.toHaveBeenCalled();
    expect($$("inline-error").length + document.querySelectorAll('[aria-invalid="true"]').length).toBeGreaterThan(0);

    await typeInto($("project-memory-name"), "发版流程");
    await typeInto($("project-memory-description"), "打包、发布、回滚");
    await typeInto($("project-memory-content"), "先打标签");
    const reference = Array.from($("project-memory-type")?.querySelectorAll("button") ?? []).find((button) => button.textContent === zh.types.reference);
    await click(reference);
    await click($("project-memory-save"));
    expect(apiMocks.createProjectMemory).toHaveBeenCalledWith("p1", { name: "发版流程", description: "打包、发布、回滚", type: "reference", content: "先打标签", requirementKey: null });
    expect(toastTexts(toastMocks.warning)).toEqual([zh.renamed("发版流程", "发版流程 (2)")]);
    expect($("project-memory-dialog")).toBeNull();
    expect(apiMocks.getProjectMemory).toHaveBeenCalledTimes(2);
  });

  it("编辑：带出原内容；看历史并取回一版；保存走更新", async () => {
    apiMocks.getProjectMemory.mockResolvedValue(overview());
    apiMocks.listProjectMemoryRevisions.mockResolvedValue({
      items: [{ id: "r1", name: "本机跑测试先设 TMPDIR", description: "旧说明", type: "feedback", content: "旧正文", source: { kind: "user" }, writtenAt: NOW - 500_000, archivedAt: NOW - 120_000 }],
    });
    apiMocks.updateProjectMemory.mockResolvedValue({ item: item({ content: "旧正文" }), renamedFrom: null, overwritten: null, restored: false });
    await render(<ProjectMemorySetting projectId="p1" />);
    await click($("project-memory-edit"));
    expect(($("project-memory-name") as HTMLInputElement).value).toBe("本机跑测试先设 TMPDIR");
    expect(($("project-memory-content") as HTMLTextAreaElement).value).toBe("export TMPDIR=…");

    await click($("project-memory-history"));
    expect(apiMocks.listProjectMemoryRevisions).toHaveBeenCalledWith("p1", "m1");
    const revision = $("project-memory-revision");
    expect(revision?.textContent).toContain("我写的");
    await click(revision?.querySelector("button"));
    expect(($("project-memory-content") as HTMLTextAreaElement).value).toBe("旧正文");
    expect(($("project-memory-description") as HTMLInputElement).value).toBe("旧说明");

    await click($("project-memory-save"));
    // 带上打开时看到的更新时间（只用来检测期间有没有被改过）。
    expect(apiMocks.updateProjectMemory).toHaveBeenCalledWith("p1", "m1", { name: "本机跑测试先设 TMPDIR", description: "旧说明", type: "feedback", content: "旧正文", requirementKey: null, baseUpdatedAt: NOW - 120_000 });
    expect(toastTexts(toastMocks.success)).toEqual([zh.dialog.saved("本机跑测试先设 TMPDIR")]);
  });

  it("保存时这条期间被 Agent 改过 / 被删除：照常保存，告诉人发生了什么", async () => {
    apiMocks.getProjectMemory.mockResolvedValue(overview());
    apiMocks.updateProjectMemory.mockResolvedValueOnce({
      item: item({ content: "我改的" }),
      renamedFrom: null,
      overwritten: { source: { kind: "agent", sessionId: "s2", sessionTitle: "另一个会话", agentId: "codex" }, updatedAt: NOW - 30_000 },
      restored: false,
    });
    await render(<ProjectMemorySetting projectId="p1" />);
    await click($("project-memory-edit"));
    await typeInto($("project-memory-content"), "我改的");
    await click($("project-memory-save"));
    expect(toastTexts(toastMocks.warning)[0]).toContain("你打开之后这条被改过（Codex · 另一个会话");
    expect(toastMocks.success).not.toHaveBeenCalled();
    expect($("project-memory-dialog")).toBeNull();

    apiMocks.updateProjectMemory.mockResolvedValueOnce({ item: item({ content: "再改" }), renamedFrom: null, overwritten: null, restored: true });
    await click($("project-memory-edit"));
    await typeInto($("project-memory-content"), "再改");
    await click($("project-memory-save"));
    expect(toastTexts(toastMocks.warning)[1]).toBe(zh.dialog.savedRestored("本机跑测试先设 TMPDIR"));
  });

  it("需求标签：列表行带出编号；编辑框里可以填、可以清空；写法不对不提交", async () => {
    apiMocks.getProjectMemory.mockResolvedValue(overview({ items: [item({ requirementKey: "LK-12" }), item({ id: "m2", name: "通用做法" })] }));
    apiMocks.updateProjectMemory.mockResolvedValue({ item: item({ requirementKey: "REQ-3" }), renamedFrom: null, overwritten: null, restored: false });
    await render(<ProjectMemorySetting projectId="p1" />);
    const rows = $$("project-memory-item");
    expect($("project-memory-requirement-tag", rows[0]!)?.textContent).toBe("LK-12");
    expect($("project-memory-requirement-tag", rows[1]!)).toBeNull();

    await click($("project-memory-edit", rows[0]!));
    expect(($("project-memory-requirement") as HTMLInputElement).value).toBe("LK-12");
    await typeInto($("project-memory-requirement"), "十二号");
    await click($("project-memory-save"));
    expect(apiMocks.updateProjectMemory).not.toHaveBeenCalled();
    expect($("project-memory-dialog")?.textContent).toContain(zh.dialog.requirementInvalid);
    await typeInto($("project-memory-requirement"), " req-3 ");
    await click($("project-memory-save"));
    expect(apiMocks.updateProjectMemory).toHaveBeenCalledWith("p1", "m1", expect.objectContaining({ requirementKey: "REQ-3" }));

    await click($("project-memory-edit", $$("project-memory-item")[0]!));
    await typeInto($("project-memory-requirement"), "");
    await click($("project-memory-save"));
    expect(apiMocks.updateProjectMemory).toHaveBeenLastCalledWith("p1", "m1", expect.objectContaining({ requirementKey: null }));
  });

  it("删除可撤销；已删除的可恢复、可永久清除（要确认）", async () => {
    const deleted = item({ id: "m3", name: "过时的", deletedAt: NOW - 60_000 });
    apiMocks.getProjectMemory.mockResolvedValue(overview({ deleted: [deleted] }));
    apiMocks.deleteProjectMemory.mockResolvedValue(undefined);
    apiMocks.restoreProjectMemory.mockResolvedValue({ item: item(), renamedFrom: null, overwritten: null, restored: true });
    await render(<ProjectMemorySetting projectId="p1" />);

    await click($("project-memory-remove"));
    expect(apiMocks.deleteProjectMemory).toHaveBeenCalledWith("p1", "m1");
    expect(toastTexts(toastMocks.success)).toEqual([zh.removed("本机跑测试先设 TMPDIR")]);
    const undo = (toastMocks.success.mock.calls[0]?.[1] as { action?: { label: string; onClick(): void } }).action;
    expect(undo?.label).toBe(zh.undo);
    await act(async () => undo?.onClick());
    await flush();
    expect(apiMocks.restoreProjectMemory).toHaveBeenCalledWith("p1", "m1");

    await click($("project-memory-deleted-toggle"));
    expect($("project-memory-deleted-item")?.textContent).toContain("过时的");
    await click($("project-memory-restore"));
    expect(apiMocks.restoreProjectMemory).toHaveBeenLastCalledWith("p1", "m3");
    expect(toastTexts(toastMocks.success)).toContain(zh.deleted.restored("本机跑测试先设 TMPDIR"));

    await click($("project-memory-purge"));
    // 先问一次，确认后才清除。
    expect(apiMocks.deleteProjectMemory).toHaveBeenCalledTimes(1);
    const confirm = Array.from(document.querySelectorAll("button")).filter((button) => button.textContent === zh.deleted.purgeConfirm).at(-1);
    await click(confirm);
    expect(apiMocks.deleteProjectMemory).toHaveBeenLastCalledWith("p1", "m3", { purge: true });
  });

  it("开场汇总：全部进开场、部分进开场、含已结束需求；关着或为空时不显示；超额稳定类给提示", async () => {
    const m1 = item({ id: "m1", name: "部署步骤", type: "reference" });
    const m2 = item({ id: "m2", name: "分页约定", type: "project", requirementKey: "LK-12" });
    const m3 = item({ id: "m3", name: "进行中的事", type: "project", requirementKey: "REQ-3" });
    const deleted = item({ id: "m4", name: "已删条目", requirementKey: "LK-12", deletedAt: NOW - 60_000 });

    // 1. 全部进开场，stableHidden = 0：汇总显示全部，不显示超额提示。
    apiMocks.getProjectMemory.mockResolvedValue(overview({ items: [m1, m2], opening: emptyOpening({ shownIds: ["m1", "m2"] }) }));
    await render(<ProjectMemorySetting projectId="p1" />);
    expect($("project-memory-opening-summary")?.textContent).toBe("新开的会话开场会带上全部 2 条的名字与说明。");
    expect($("project-memory-opening-summary")?.getAttribute("title")).toBe(zh.opening.summaryTitle);
    expect($("project-memory-opening-hint")).toBeNull();
    expect($$("project-memory-in-opening")).toHaveLength(2);
    await act(async () => root?.unmount());

    // 2. 部分进开场（无已结束需求、stableHidden = 0）。
    apiMocks.getProjectMemory.mockResolvedValue(overview({ items: [m1, m2, m3], opening: emptyOpening({ shownIds: ["m1"] }) }));
    await render(<ProjectMemorySetting projectId="p1" />);
    expect($("project-memory-opening-summary")?.textContent).toBe("新开的会话开场带 1 条，另有 2 条只能搜到。");
    expect($("project-memory-opening-hint")).toBeNull();
    await act(async () => root?.unmount());

    // 3. 部分进开场（含已结束需求 + stableHidden > 0 + 条目标记 + 已删除不带标记）。
    apiMocks.getProjectMemory.mockResolvedValue(
      overview({
        items: [m1, m2, m3],
        deleted: [deleted],
        opening: emptyOpening({ shownIds: ["m1"], endedHidden: 1, stableHidden: 2 }),
        endedRequirementKeys: ["LK-12"],
      }),
    );
    await render(<ProjectMemorySetting projectId="p1" />);
    expect($("project-memory-opening-summary")?.textContent).toBe("新开的会话开场带 1 条，另有 2 条只能搜到。其中 1 条属于已结束的需求。");
    expect($("project-memory-opening-hint")?.textContent).toBe(
      "有 2 条长期有效的记忆（做法、关于我、资料指引）进不了开场：稳定的资料指引可以写进知识库文档，必须遵守的做法可以写进项目 AI 规范。",
    );
    const rows = $$("project-memory-item");
    expect($("project-memory-in-opening", rows[0]!)?.textContent).toBe("开场里带");
    expect($("project-memory-in-opening", rows[0]!)?.getAttribute("title")).toBe(zh.opening.inOpeningTitle);
    expect($("project-memory-requirement-ended", rows[0]!)).toBeNull();
    expect($("project-memory-in-opening", rows[1]!)).toBeNull();
    expect($("project-memory-requirement-ended", rows[1]!)?.textContent).toBe("需求已结束");
    expect($("project-memory-requirement-ended", rows[1]!)?.getAttribute("title")).toBe("需求 LK-12 已结束：这条不再进会话开场，仍然搜得到");
    expect($("project-memory-in-opening", rows[2]!)).toBeNull();
    expect($("project-memory-requirement-ended", rows[2]!)).toBeNull();

    // 已删除列表不加任何开场或已结束标记。
    await click($("project-memory-deleted-toggle"));
    const deletedRow = $("project-memory-deleted-item")!;
    expect($("project-memory-in-opening", deletedRow)).toBeNull();
    expect($("project-memory-requirement-ended", deletedRow)).toBeNull();
    await act(async () => root?.unmount());

    // 4. 「使用记忆」关着（即使有条目）或没有记忆时：汇总和提示都不显示。
    apiMocks.getProjectMemory.mockResolvedValue(
      overview({
        settings: { enabled: false, autoSave: true },
        items: [m1],
        opening: emptyOpening({ shownIds: [], stableHidden: 1 }),
      }),
    );
    await render(<ProjectMemorySetting projectId="p1" />);
    expect($("project-memory-opening-summary")).toBeNull();
    expect($("project-memory-opening-hint")).toBeNull();
    expect($("project-memory-in-opening")).toBeNull();
    await act(async () => root?.unmount());

    apiMocks.getProjectMemory.mockResolvedValue(overview({ items: [], opening: emptyOpening() }));
    await render(<ProjectMemorySetting projectId="p1" />);
    expect($("project-memory-opening-summary")).toBeNull();
    expect($("project-memory-opening-hint")).toBeNull();
  });

  it("英文界面：开场汇总单复数、提示句与条目标记", async () => {
    applyLocalePreference("en");
    const en = messagesFor("en").projectMemory.opening;
    const m1 = item({ id: "m1", name: "Deploy steps" });
    const m2 = item({ id: "m2", name: "Old work", requirementKey: "LK-12" });
    const m3 = item({ id: "m3", name: "Another old", requirementKey: "LK-13" });

    // 1 条全部进开场。
    apiMocks.getProjectMemory.mockResolvedValue(overview({ items: [m1], opening: emptyOpening({ shownIds: ["m1"] }) }));
    await render(<ProjectMemorySetting projectId="p1" />);
    expect($("project-memory-opening-summary")?.textContent).toBe("New sessions open with the 1 memory listed.");
    expect($("project-memory-opening-summary")?.getAttribute("title")).toBe(en.summaryTitle);
    expect($("project-memory-in-opening")?.textContent).toBe("In opening");
    expect($("project-memory-in-opening")?.getAttribute("title")).toBe("New project sessions open with this memory's name and description");
    await act(async () => root?.unmount());

    // 多条全部进开场。
    apiMocks.getProjectMemory.mockResolvedValue(overview({ items: [m1, m2], opening: emptyOpening({ shownIds: ["m1", "m2"] }) }));
    await render(<ProjectMemorySetting projectId="p1" />);
    expect($("project-memory-opening-summary")?.textContent).toBe("New sessions open with all 2 memories listed.");
    await act(async () => root?.unmount());

    // 部分进开场 + 1 条已结束需求 + 多条超额稳定类。
    apiMocks.getProjectMemory.mockResolvedValue(
      overview({
        items: [m1, m2, m3],
        opening: emptyOpening({ shownIds: ["m1"], endedHidden: 1, stableHidden: 2 }),
        endedRequirementKeys: ["LK-12"],
      }),
    );
    await render(<ProjectMemorySetting projectId="p1" />);
    expect($("project-memory-opening-summary")?.textContent).toBe(
      "New sessions open with 1 listed; 2 more can only be found by search. 1 of them belongs to a requirement that has ended.",
    );
    expect($("project-memory-opening-hint")?.textContent).toBe(
      "2 long-lived memories (how to work, about me, reference) don't fit into the opening: move stable references into knowledge base docs, and rules that must be followed into the project AI rules.",
    );
    expect($("project-memory-requirement-ended")?.textContent).toBe("Requirement ended");
    expect($("project-memory-requirement-ended")?.getAttribute("title")).toBe(
      "Requirement LK-12 has ended: this memory is left out of session openings but can still be found",
    );
    await act(async () => root?.unmount());

    // 2 条已结束需求（复数）。
    apiMocks.getProjectMemory.mockResolvedValue(
      overview({
        items: [m1, m2, m3],
        opening: emptyOpening({ shownIds: ["m1"], endedHidden: 2, stableHidden: 0 }),
        endedRequirementKeys: ["LK-12", "LK-13"],
      }),
    );
    await render(<ProjectMemorySetting projectId="p1" />);
    expect($("project-memory-opening-summary")?.textContent).toBe(
      "New sessions open with 1 listed; 2 more can only be found by search. 2 of them belong to requirements that have ended.",
    );
  });
});
