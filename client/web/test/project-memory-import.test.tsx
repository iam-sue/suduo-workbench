// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROJECT_MEMORY_LIMITS, type MemoryImportCandidateDto, type MemoryImportPreviewResponse } from "@suduo/client-contracts";

const apiMocks = vi.hoisted(() => ({
  getProjectMemory: vi.fn(),
  previewMemoryImport: vi.fn(),
  runMemoryImport: vi.fn(),
}));
const toastMocks = vi.hoisted(() => ({ toast: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }));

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
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { hasImportedIntoSuDuo, importAllowed, importChoiceError, importChoicesOf, importCounts, importRequestOf, importSummaryOf } from "../src/features/project-memory/logic.js";
import { ProjectMemorySetting } from "../src/features/project-memory/ProjectMemorySetting.js";
import { applyLocalePreference } from "../src/i18n/locale.js";
import { messagesFor } from "../src/i18n/messages/index.js";

/** 项目设置「记忆」里的「从 Claude Code 导入…」（需求「项目记忆、知识库与工作方式」K2-3，KI1–KI9）。 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const zh = messagesFor("zh-CN").projectMemory;
const text = zh.import;

function candidate(overrides: Partial<MemoryImportCandidateDto> = {}): MemoryImportCandidateDto {
  return {
    file: "feedback-commit.md",
    name: "commit-message-style",
    description: "提交说明用中文，带前缀",
    type: "feedback",
    chars: 120,
    requirementKey: null,
    suggested: "memory",
    reason: "general",
    fitsMemory: true,
    existing: false,
    existingDiffers: false,
    duplicateOf: null,
    alreadyInNotes: false,
    ...overrides,
  };
}

const ITEMS: MemoryImportCandidateDto[] = [
  candidate(),
  candidate({ file: "project-lk12-api-scan.md", name: "lk12-api-scan", description: "接口清点做到第三步", type: "project", requirementKey: "LK-12", suggested: "notes", reason: "progress" }),
  candidate({ file: "reference-prod-server.md", name: "prod-server", description: "生产服务器", type: "reference", chars: 12_896, suggested: "skip", reason: "too_long", fitsMemory: false }),
  candidate({ file: "project-req3-long.md", name: "req3-long", description: "REQ-3 的排查", type: "project", chars: 9_000, requirementKey: "REQ-3", suggested: "notes", reason: "too_long_requirement", fitsMemory: false, alreadyInNotes: true }),
  candidate({ file: "plain.md", name: "plain", description: "", type: "project", suggested: "skip", reason: "no_frontmatter", fitsMemory: false }),
  candidate({ file: "feedback-existing.md", name: "existing-rule", description: "已有的", existing: true, existingDiffers: true }),
];

function preview(overrides: Partial<MemoryImportPreviewResponse> = {}): MemoryImportPreviewResponse {
  return { source: "claude-code", state: "ready", directory: "/Users/me/.claude/projects/-Users-me-code-shop/memory", searched: [], items: ITEMS, truncated: false, ...overrides };
}

let root: Root | null = null;
let node: HTMLElement | null = null;
let queryClient: QueryClient | null = null;

const writeTextMock = vi.fn();

beforeEach(() => {
  applyLocalePreference("zh-CN");
  for (const mock of [...Object.values(apiMocks), ...Object.values(toastMocks), writeTextMock]) mock.mockReset();
  writeTextMock.mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText: writeTextMock }, configurable: true });
  apiMocks.getProjectMemory.mockResolvedValue({
    settings: { enabled: true, autoSave: true },
    items: [],
    deleted: [],
    opening: { shownIds: [], hidden: { user: 0, feedback: 0, project: 0, reference: 0 }, endedHidden: 0, stableHidden: 0 },
    endedRequirementKeys: [],
  });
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
const row = (file: string) => document.querySelector<HTMLElement>(`[data-testid="memory-import-item"][data-file="${file}"]`);
const option = (scope: ParentNode | null, label: string) => Array.from(scope?.querySelectorAll("button") ?? []).find((button) => button.textContent === label);

async function click(element: Element | null | undefined): Promise<void> {
  expect(element).toBeTruthy();
  await act(async () => (element as HTMLElement).click());
  await flush();
}

async function typeInto(element: HTMLElement | null, value: string): Promise<void> {
  expect(element).toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value);
    element!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush(2);
}

async function openDialog(): Promise<void> {
  await render(<ProjectMemorySetting projectId="p1" />);
  await click($("project-memory-import"));
}

describe("导入的逻辑", () => {
  it("按建议填去向；能选哪些去向；进结论笔记要有像样的需求编号", () => {
    const choices = importChoicesOf(ITEMS);
    expect(choices["feedback-commit.md"]).toEqual({ destination: "memory", requirementKey: "" });
    expect(choices["project-lk12-api-scan.md"]).toEqual({ destination: "notes", requirementKey: "LK-12" });
    expect(importCounts(ITEMS, choices)).toEqual({ memory: 2, notes: 2, skip: 2 });
    expect(importAllowed(ITEMS[0]!)).toEqual({ memory: true, notes: true, skip: true });
    // 太长的进不了记忆；没有头部的只能不导入。
    expect(importAllowed(ITEMS[2]!)).toEqual({ memory: false, notes: true, skip: true });
    expect(importAllowed(ITEMS[4]!)).toEqual({ memory: false, notes: false, skip: true });
    // 正文是空的、读不了的同样不能导入；不是 UTF-8 的只是建议不导入。
    expect(importAllowed(candidate({ reason: "empty", fitsMemory: false }))).toEqual({ memory: false, notes: false, skip: true });
    expect(importAllowed(candidate({ reason: "unreadable", fitsMemory: false }))).toEqual({ memory: false, notes: false, skip: true });
    expect(importAllowed(candidate({ reason: "not_utf8" }))).toEqual({ memory: true, notes: true, skip: true });

    expect(importChoiceError({ destination: "notes", requirementKey: " " }, text)).toBe(text.requirementRequired);
    expect(importChoiceError({ destination: "notes", requirementKey: "十二" }, text)).toBe(text.requirementInvalid);
    expect(importChoiceError({ destination: "notes", requirementKey: "lk-12" }, text)).toBeNull();
    expect(importChoiceError({ destination: "memory", requirementKey: "" }, text)).toBeNull();
    expect(importChoiceError({ destination: "memory", requirementKey: "abc" }, text)).toBe(text.requirementInvalid);
    expect(importChoiceError({ destination: "skip", requirementKey: "乱写" }, text)).toBeNull();
  });

  it("请求只带要导入的，需求编号规整；结果小结按种类计数", () => {
    const choices = { ...importChoicesOf(ITEMS), "feedback-commit.md": { destination: "memory" as const, requirementKey: " lk-7 " } };
    expect(importRequestOf(ITEMS, choices)).toEqual({
      items: [
        { file: "feedback-commit.md", destination: "memory", requirementKey: "LK-7" },
        { file: "project-lk12-api-scan.md", destination: "notes", requirementKey: "LK-12" },
        { file: "project-req3-long.md", destination: "notes", requirementKey: "REQ-3" },
        { file: "feedback-existing.md", destination: "memory" },
      ],
    });
    const result = (file: string, outcome: "created" | "updated" | "unchanged" | "appended" | "already" | "failed") => ({ file, destination: "memory" as const, outcome, target: null, reason: outcome === "failed" ? "原因" : null });
    expect(importSummaryOf([result("a", "created"), result("b", "created"), result("c", "updated"), result("d", "unchanged"), result("e", "appended"), result("f", "already"), result("g", "failed")])).toMatchObject({
      created: 2,
      updated: 1,
      unchanged: 1,
      appended: 1,
      already: 1,
      failed: [{ file: "g", reason: "原因" }],
    });
  });

  it("是否真的进了 SuDuo：created / updated / unchanged / appended / already 算进了，全失败或全跳过不算", () => {
    const entry = (outcome: "created" | "updated" | "unchanged" | "appended" | "already" | "skipped" | "failed") => ({
      file: "a.md",
      destination: "memory" as const,
      outcome,
      target: null,
      reason: null,
    });
    for (const outcome of ["created", "updated", "unchanged", "appended", "already"] as const) {
      expect(hasImportedIntoSuDuo([entry(outcome)])).toBe(true);
    }
    expect(hasImportedIntoSuDuo([])).toBe(false);
    expect(hasImportedIntoSuDuo([entry("failed")])).toBe(false);
    expect(hasImportedIntoSuDuo([entry("skipped")])).toBe(false);
    expect(hasImportedIntoSuDuo([entry("failed"), entry("skipped")])).toBe(false);
  });
});

describe("导入对话框", () => {
  it("点开才读来源；逐条列出建议的去向与原因；按去向筛选；不能选的去向点不了", async () => {
    apiMocks.previewMemoryImport.mockResolvedValue(preview());
    await render(<ProjectMemorySetting projectId="p1" />);
    expect(apiMocks.previewMemoryImport).not.toHaveBeenCalled();
    await click($("project-memory-import"));
    expect(apiMocks.previewMemoryImport).toHaveBeenCalledTimes(1);
    expect($("memory-import-found")?.textContent).toBe(text.found(6, "/Users/me/.claude/projects/-Users-me-code-shop/memory"));
    expect($$("memory-import-item").map((item) => [item.dataset["file"], item.dataset["destination"]])).toEqual([
      ["feedback-commit.md", "memory"],
      ["project-lk12-api-scan.md", "notes"],
      ["reference-prod-server.md", "skip"],
      ["project-req3-long.md", "notes"],
      ["plain.md", "skip"],
      ["feedback-existing.md", "memory"],
    ]);
    expect(row("feedback-commit.md")?.textContent).toContain(text.reason.general);
    expect(row("project-lk12-api-scan.md")?.textContent).toContain(text.reason.progress("LK-12"));
    expect(row("reference-prod-server.md")?.textContent).toContain(text.reason.too_long(PROJECT_MEMORY_LIMITS.content));
    expect(row("plain.md")?.textContent).toContain(text.reason.no_frontmatter);
    // 已有同名的、之前追加过的：只告知，照样可以导入。
    expect($("memory-import-existing", row("feedback-existing.md")!)?.textContent).toBe(text.existing);
    expect($("memory-import-overwrite")?.textContent).toBe(text.willOverwrite(1));
    expect($("memory-import-already", row("project-req3-long.md")!)?.textContent).toBe(text.alreadyInNotes);
    expect($("memory-import-requirement", row("project-lk12-api-scan.md")!)).toHaveProperty("value", "LK-12");
    expect($("memory-import-requirement", row("plain.md")!)).toBeNull();

    expect(option($("memory-import-destination", row("reference-prod-server.md")!), text.destination.memory)?.disabled).toBe(true);
    expect(option($("memory-import-destination", row("plain.md")!), text.destination.notes)?.disabled).toBe(true);
    expect($("memory-import-run")?.textContent).toBe(text.run(4));

    expect($("memory-import-filter")?.textContent).toBe([text.filter.all(6), text.filter.memory(2), text.filter.notes(2), text.filter.skip(2)].join(""));
    await click(option($("memory-import-filter"), text.filter.skip(2)));
    expect($$("memory-import-item").map((item) => item.dataset["file"])).toEqual(["reference-prod-server.md", "plain.md"]);
  });

  it("手机端对等修复 F6：手机上每条的去向选择换行占满一行，底栏两行且按钮 ≥ 44 高", async () => {
    apiMocks.previewMemoryImport.mockResolvedValue(preview());
    await openDialog();
    expect($("memory-import-item-head", row("feedback-commit.md")!)?.className).toContain("max-md:flex-wrap");
    expect($("memory-import-destination", row("feedback-commit.md")!)?.className).toContain("max-md:basis-full");
    expect($("memory-import-footer")?.className).toContain("max-md:flex-wrap");
    for (const id of ["memory-import-reset", "memory-import-skip-all", "memory-import-cancel", "memory-import-run"]) {
      expect($(id)?.className).toContain("max-md:min-h-11");
    }
  });

  it("改去向：进结论笔记没填需求编号时标出来、不能导入；填好就可以；「全部按建议」改回去", async () => {
    apiMocks.previewMemoryImport.mockResolvedValue(preview());
    await openDialog();
    expect($("memory-import-reset")).toHaveProperty("disabled", true);
    await click(option($("memory-import-destination", row("feedback-commit.md")!), text.destination.notes));
    expect(row("feedback-commit.md")?.dataset["destination"]).toBe("notes");
    expect($("memory-import-error", row("feedback-commit.md")!)?.textContent).toBe(text.requirementRequired);
    expect($("memory-import-run")).toHaveProperty("disabled", true);
    await typeInto($("memory-import-requirement", row("feedback-commit.md")!), "lk-7");
    expect($("memory-import-error", row("feedback-commit.md")!)).toBeNull();
    expect($("memory-import-run")).toHaveProperty("disabled", false);
    expect($("memory-import-filter")?.textContent).toContain(text.filter.notes(3));

    await click($("memory-import-reset"));
    expect(row("feedback-commit.md")?.dataset["destination"]).toBe("memory");
    expect($("memory-import-run")?.textContent).toBe(text.run(4));

    // 「全部不导入」：一条都不选时不能导入；再逐条挑，或回到建议。
    await click($("memory-import-skip-all"));
    expect($$("memory-import-item").every((item) => item.dataset["destination"] === "skip")).toBe(true);
    expect($("memory-import-run")).toHaveProperty("disabled", true);
    await click(option($("memory-import-destination", row("project-lk12-api-scan.md")!), text.destination.notes));
    // 之前认出的需求编号还在，不用重填。
    expect($("memory-import-requirement", row("project-lk12-api-scan.md")!)).toHaveProperty("value", "LK-12");
    expect($("memory-import-run")?.textContent).toBe(text.run(1));
  });

  it("导入：只发要导入的；给出各种结果各几条，没成的逐条给原因；记忆列表重新取", async () => {
    // 每次读来源都是新的结果（真实接口就是这样）：导入后即使预览变了，结果页也要留着。
    apiMocks.previewMemoryImport.mockImplementation(async () => preview());
    apiMocks.runMemoryImport.mockResolvedValue({
      results: [
        { file: "feedback-commit.md", destination: "memory", outcome: "created", target: "commit-message-style", reason: null },
        { file: "project-lk12-api-scan.md", destination: "notes", outcome: "appended", target: ".suduo/requirements/LK-12/notes.md", reason: null },
        { file: "project-req3-long.md", destination: "notes", outcome: "already", target: ".suduo/requirements/REQ-3/notes.md", reason: null },
        { file: "feedback-existing.md", destination: "memory", outcome: "failed", target: null, reason: "来源里已经没有这个文件了。" },
      ],
    });
    await openDialog();
    await click($("memory-import-run"));
    expect(apiMocks.runMemoryImport).toHaveBeenCalledWith("p1", {
      items: [
        { file: "feedback-commit.md", destination: "memory" },
        { file: "project-lk12-api-scan.md", destination: "notes", requirementKey: "LK-12" },
        { file: "project-req3-long.md", destination: "notes", requirementKey: "REQ-3" },
        { file: "feedback-existing.md", destination: "memory" },
      ],
    });
    const outcome = $("memory-import-outcome");
    expect(outcome?.textContent).toContain(text.done.memory(1, 0, 0));
    expect(outcome?.textContent).toContain(text.done.notes(1, 1));
    // 笔记写到了哪些文件（之前已追加过的也列，没成的不列）。
    expect($("memory-import-note-files")?.textContent).toBe(".suduo/requirements/LK-12/notes.md.suduo/requirements/REQ-3/notes.md");
    expect($("memory-import-failed")?.textContent).toBe(text.done.failed(1) + text.done.failedItem("feedback-existing.md", "来源里已经没有这个文件了。"));
    expect($("memory-import-list")).toBeNull();
    // 记忆列表重新取了一次（打开页签一次 + 导入后一次）。
    expect(apiMocks.getProjectMemory).toHaveBeenCalledTimes(2);
    // 预览这时即使重新取了（别处让它失效），结果页也不被清掉。
    await act(async () => queryClient!.invalidateQueries());
    await flush();
    expect($("memory-import-outcome")).toBeTruthy();
    await click($("memory-import-close"));
    expect($("memory-import-dialog")).toBeNull();
    // 重新打开：重新读来源，回到按建议填好的列表，上一次的结果不留。
    const reads = apiMocks.previewMemoryImport.mock.calls.length;
    await click($("project-memory-import"));
    expect(apiMocks.previewMemoryImport.mock.calls.length).toBeGreaterThan(reads);
    expect($("memory-import-outcome")).toBeNull();
    expect($$("memory-import-item")).toHaveLength(6);
  });

  it("筛选时有问题的条目留在眼前，按钮旁写明有几条要补；同名的两种情况、同批重名都标出来（独立复核 L3、L4、L9）", async () => {
    apiMocks.previewMemoryImport.mockResolvedValue(
      preview({
        items: [
          candidate(),
          candidate({ file: "feedback-same.md", name: "same", existing: true, existingDiffers: false }),
          candidate({ file: "feedback-dup.md", name: "Commit-Message-Style", duplicateOf: "feedback-commit.md" }),
          candidate({ file: "feedback-gbk.md", name: "gbk", suggested: "skip", reason: "not_utf8" }),
        ],
      }),
    );
    await openDialog();
    expect($("memory-import-existing", row("feedback-same.md")!)?.textContent).toBe(text.existingSame);
    expect($("memory-import-duplicate", row("feedback-dup.md")!)?.textContent).toBe(text.duplicate("feedback-commit.md"));
    expect(row("feedback-gbk.md")?.textContent).toContain(text.reason.not_utf8);
    expect($("memory-import-overwrite")).toBeNull();
    // 筛到「进记忆」，把一条改成进笔记（没填编号）：它带着错留在列表里，按钮旁说明。
    await click(option($("memory-import-filter"), text.filter.memory(3)));
    await click(option($("memory-import-destination", row("feedback-commit.md")!), text.destination.notes));
    expect(row("feedback-commit.md")).toBeTruthy();
    expect($("memory-import-error", row("feedback-commit.md")!)?.textContent).toBe(text.requirementRequired);
    expect($("memory-import-invalid")?.textContent).toBe(text.invalidCount(1));
    await typeInto($("memory-import-requirement", row("feedback-commit.md")!), "LK-1");
    // 补好之后它才按筛选挪走。
    expect(row("feedback-commit.md")).toBeNull();
    expect($("memory-import-invalid")).toBeNull();
  });

  it("导入进行中不能关；成了但有话要说的（笔记刚被别处改过）在结果页列出来（独立复核 L1、L9）", async () => {
    apiMocks.previewMemoryImport.mockResolvedValue(preview());
    let finish: (value: unknown) => void = () => undefined;
    apiMocks.runMemoryImport.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    await openDialog();
    await click($("memory-import-run"));
    expect($("memory-import-cancel")).toHaveProperty("disabled", true);
    // Esc 也关不掉。
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await flush(2);
    expect($("memory-import-dialog")).toBeTruthy();
    await act(async () =>
      finish({ results: [{ file: "project-lk12-api-scan.md", destination: "notes", outcome: "appended", target: ".suduo/requirements/LK-12/notes.md", reason: "追加的那一刻这条需求的笔记刚被别处改过" }] }),
    );
    await flush();
    expect($("memory-import-notices")?.textContent).toBe(text.done.failedItem("project-lk12-api-scan.md", "追加的那一刻这条需求的笔记刚被别处改过"));
    expect($("memory-import-failed")).toBeNull();
  });

  it("重新打开时读来源失败：显示失败，不拿上一次的旧预览顶上（独立复核 L9）", async () => {
    apiMocks.previewMemoryImport.mockImplementationOnce(async () => preview());
    await openDialog();
    expect($$("memory-import-item")).toHaveLength(6);
    await click($("memory-import-cancel"));
    apiMocks.previewMemoryImport.mockRejectedValue(new Error("boom"));
    await click($("project-memory-import"));
    expect($("inline-error")?.textContent).toContain("读不出来");
    expect($$("memory-import-item")).toHaveLength(0);
  });

  it("导入的请求没成：留在对话框里说明原因，选择还在", async () => {
    apiMocks.previewMemoryImport.mockResolvedValue(preview());
    apiMocks.runMemoryImport.mockRejectedValue(new Error("boom"));
    await openDialog();
    await click($("memory-import-run"));
    expect($("inline-error")?.textContent).toContain("导入没有成功");
    expect($$("memory-import-item")).toHaveLength(6);
    expect($("memory-import-outcome")).toBeNull();
  });

  it("没关联本机目录、没找到记忆（列出找过哪里）、文件夹是空的、读不出来：各给说明，没有导入按钮", async () => {
    apiMocks.previewMemoryImport.mockResolvedValue(preview({ state: "unmapped", directory: null, items: [] }));
    await openDialog();
    expect($("memory-import-unmapped")?.textContent).toBe(text.unmapped);
    expect($("memory-import-run")).toBeNull();
    await act(async () => root?.unmount());

    apiMocks.previewMemoryImport.mockResolvedValue(preview({ state: "missing", directory: null, items: [], searched: ["/Users/me/.claude/projects/-Users-me-code-shop/memory"] }));
    await openDialog();
    expect($("memory-import-missing")?.textContent).toBe(text.missing + text.missingHint + text.searched + "/Users/me/.claude/projects/-Users-me-code-shop/memory");
    await act(async () => root?.unmount());

    apiMocks.previewMemoryImport.mockResolvedValue(preview({ items: [] }));
    await openDialog();
    expect($("memory-import-empty")?.textContent).toBe(text.empty);
    await act(async () => root?.unmount());

    apiMocks.previewMemoryImport.mockRejectedValue(new Error("boom"));
    await openDialog();
    expect($("inline-error")?.textContent).toContain("读不出来");
  });

  it("英文界面", async () => {
    applyLocalePreference("en");
    apiMocks.previewMemoryImport.mockResolvedValue(preview());
    await openDialog();
    const en = messagesFor("en").projectMemory.import;
    expect($("memory-import-run")?.textContent).toBe("Import 4 memories");
    expect(row("project-lk12-api-scan.md")?.textContent).toContain(en.reason.progress("LK-12"));
    expect($("memory-import-filter")?.textContent).toBe("All 6Memory 2Notes 2Skip 2");
  });

  it("导入结果页：有条目进了 SuDuo 时提示两边各有一份，支持复制来源目录与整理提示语", async () => {
    const dir = "/Users/me/.claude/projects/-Users-me-code-shop/memory";
    apiMocks.previewMemoryImport.mockResolvedValue(preview({ directory: dir }));
    apiMocks.runMemoryImport.mockResolvedValue({
      results: [{ file: "feedback-commit.md", destination: "memory", outcome: "created", target: "commit-message-style", reason: null }],
    });
    await openDialog();
    await click($("memory-import-run"));

    const note = $("memory-import-source-note");
    expect(note).toBeTruthy();
    expect(note?.textContent).toContain("这些条目在 Claude Code 那边还有一份，两边各改各的。");
    expect(note?.textContent).toContain(`来源目录：${dir}`);
    expect(note?.textContent).toContain("可以把下面这句话发给这个项目的 Claude Code 会话，请它整理自己的记忆：");
    expect(note?.textContent).toContain(text.done.sourceNote.prompt);

    await click($("memory-import-copy-path"));
    expect(writeTextMock).toHaveBeenLastCalledWith(dir);
    await click($("memory-import-copy-prompt"));
    expect(writeTextMock).toHaveBeenLastCalledWith(
      "请整理你自带的项目记忆：已经导入 SuDuo 项目记忆的项目类条目可以删掉，过时的更新或删掉，只和你自己怎么工作有关的留着。先列出打算怎么处理，等我确认再动。",
    );
    expect(toastMocks.success).toHaveBeenCalledTimes(2);
  });

  it("导入结果页：全部失败或全部跳过时不显示提示段；directory 为 null 时不显示来源目录行", async () => {
    // 1. 全部失败：不显示提示段。
    apiMocks.previewMemoryImport.mockResolvedValue(preview());
    apiMocks.runMemoryImport.mockResolvedValue({
      results: [{ file: "feedback-commit.md", destination: "memory", outcome: "failed", target: null, reason: "读不了" }],
    });
    await openDialog();
    await click($("memory-import-run"));
    expect($("memory-import-source-note")).toBeNull();
    await act(async () => root?.unmount());

    // 2. 全部跳过：不显示提示段。
    apiMocks.previewMemoryImport.mockResolvedValue(preview());
    apiMocks.runMemoryImport.mockResolvedValue({
      results: [{ file: "feedback-commit.md", destination: "skip", outcome: "skipped", target: null, reason: null }],
    });
    await openDialog();
    await click($("memory-import-run"));
    expect($("memory-import-source-note")).toBeNull();
    await act(async () => root?.unmount());

    // 3. directory 为 null 但有条目进 SuDuo：显示提示段和整理提示语，不显示来源目录行。
    apiMocks.previewMemoryImport.mockResolvedValue(preview({ directory: null }));
    apiMocks.runMemoryImport.mockResolvedValue({
      results: [{ file: "feedback-commit.md", destination: "memory", outcome: "unchanged", target: "commit-message-style", reason: null }],
    });
    await openDialog();
    await click($("memory-import-run"));
    expect($("memory-import-source-note")).toBeTruthy();
    expect($("memory-import-copy-path")).toBeNull();
    expect($("memory-import-source-note")?.textContent).not.toContain("来源目录：");
    expect($("memory-import-copy-prompt")).toBeTruthy();
  });

  it("导入结果页（英文）：文案与复制原文一致", async () => {
    applyLocalePreference("en");
    const enNote = messagesFor("en").projectMemory.import.done.sourceNote;
    const dir = "/Users/me/.claude/projects/-Users-me-code-shop/memory";
    apiMocks.previewMemoryImport.mockResolvedValue(preview({ directory: dir }));
    apiMocks.runMemoryImport.mockResolvedValue({
      results: [{ file: "feedback-commit.md", destination: "memory", outcome: "updated", target: "commit-message-style", reason: null }],
    });
    await openDialog();
    await click($("memory-import-run"));

    const note = $("memory-import-source-note");
    expect(note?.textContent).toContain("These entries still exist on the Claude Code side as well; each side is edited separately.");
    expect(note?.textContent).toContain(`Source folder: ${dir}`);
    expect(note?.textContent).toContain("You can send the sentence below to a Claude Code session of this project and ask it to tidy its own memory:");
    expect($("memory-import-copy-path")?.textContent).toContain("Copy path");
    expect($("memory-import-copy-prompt")?.textContent).toContain("Copy");

    await click($("memory-import-copy-prompt"));
    expect(writeTextMock).toHaveBeenLastCalledWith(enNote.prompt);
  });
});
