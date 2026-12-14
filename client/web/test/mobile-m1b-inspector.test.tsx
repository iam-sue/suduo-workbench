// @vitest-environment jsdom

import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { historyPage } from "./fixtures/history-page.js";
import type { EventEnvelope, JsonValue, SessionDto } from "@suduo/client-contracts";
import { DESKTOP_QUERY, PHONE_QUERY } from "../src/ui/layout-tier.js";

const monacoProbe = vi.hoisted(() => ({
  loaded: vi.fn(),
}));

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
  diff: vi.fn(),
  existingFiles: vi.fn(),
  existingLocalPaths: vi.fn(),
  fileRawUrl: (projectId: string, path: string, sessionId?: string, options?: { download?: boolean }) =>
    `/api/v1/projects/${encodeURIComponent(projectId)}/files/raw?path=${encodeURIComponent(path)}${sessionId ? `&sessionId=${encodeURIComponent(sessionId)}` : ""}${options?.download === true ? "&download=1" : ""}`,
  localFileRawUrl: (path: string, options?: { download?: boolean }) =>
    `/api/v2/local/files/raw?path=${encodeURIComponent(path)}${options?.download === true ? "&download=1" : ""}`,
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
  listLocalAgentsDetected: vi.fn(),
  getSessionAiRules: vi.fn(),
  getAiActivityReporting: vi.fn(),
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
vi.mock("../src/components/MonacoImpl.js", async () => {
  monacoProbe.loaded();
  const { createElement } = await import("react");
  return {
    default: (props: { mode: string; path: string }) =>
      createElement("div", { "data-testid": "monaco-impl-stub", "data-mode": props.mode, "data-path": props.path }),
  };
});
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn() }),
  Toaster: () => null,
}));

import { SessionRuntime } from "../src/app/SessionRuntime.js";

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
  emit(type: string, data: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data: JSON.stringify(data) } as MessageEvent<string>);
    }
  }
}

function envelope(seq: number, type: string, turnId: string, payload: JsonValue = {}): EventEnvelope<string, JsonValue> {
  return {
    schemaVersion: 1,
    seq,
    eventId: `evt-${String(seq)}`,
    sessionId: "s1",
    source: "runtime:codex-local",
    type,
    payload,
    threadRef: { runtimeId: "codex-local", runtimeKind: "codex", threadId: "t1" },
    turnRef: { threadId: "t1", turnId },
    ts: 1_700_000_000_000 + seq,
  };
}

function session(): SessionDto {
  return {
    id: "s1",
    projectId: "p1",
    title: "订单导出加 CSV",
    state: "active",
    purpose: "general",
    approvalMode: "ask",
    createdAt: 1,
    updatedAt: 1,
    lastActivityAt: null,
    version: 1,
    threads: [],
  };
}

function stubViewportWidth(width: number): void {
  vi.stubGlobal("matchMedia", (query: string) => ({
    media: query,
    matches: query === PHONE_QUERY ? width <= 767 : query === DESKTOP_QUERY ? width >= 1280 : false,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => true,
  }));
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function render(element: ReactElement): Promise<HTMLDivElement> {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<TooltipProvider>{element}</TooltipProvider>));
  return container;
}

async function settle(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function q(node: ParentNode, testId: string): HTMLElement | null {
  return node.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
}

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState({}, "", "/sessions/s1");
  MockEventSource.instances = [];
  monacoProbe.loaded.mockClear();
  vi.stubGlobal("EventSource", MockEventSource);
  Element.prototype.scrollIntoView = vi.fn();

  cacheMocks.loadEventCache.mockReturnValue([]);
  apiMocks.sessionEventsHistory.mockResolvedValue(historyPage());
  apiMocks.getSession.mockResolvedValue(session());
  apiMocks.getSettings.mockResolvedValue({ approvalModeLocked: false });
  apiMocks.listApprovals.mockResolvedValue({ items: [] });
  apiMocks.listProjects.mockResolvedValue({ items: [{ id: "p1", name: "订单中心", rootPath: "/repo/orders" }] });
  apiMocks.listSkills.mockResolvedValue({ items: [] });
  apiMocks.modelProvider.mockResolvedValue(null);
  apiMocks.agentSettings.mockResolvedValue(null);
  apiMocks.openTargets.mockResolvedValue({ targets: ["open", "reveal"] });
  apiMocks.listLocalAgentsDetected.mockResolvedValue({ agents: [] });
  apiMocks.getSessionAiRules.mockResolvedValue(null);
  apiMocks.getAiActivityReporting.mockResolvedValue({ enabled: false });
  apiMocks.getSessionContext.mockResolvedValue({
    sessionId: "s1",
    kind: "requirement",
    contextMode: "tools",
    remoteProjectId: "proj-1",
    requirement: { remoteRequirementId: "r1", number: 12, title: "订单导出加 CSV", startVersion: 1, startedAt: 1 },
  });
  apiMocks.listChanges.mockResolvedValue({
    items: [
      { path: "src/export/csv-formatter.ts", kind: "created", additions: 34, deletions: 0 },
      { path: "src/export/order-export.service.ts", kind: "modified", additions: 12, deletions: 4 },
    ],
    additions: 46,
    deletions: 4,
  });
  apiMocks.listFiles.mockResolvedValue({
    entries: [
      { name: "README.md", path: "README.md", type: "file" },
      { name: "src", path: "src", type: "directory" },
    ],
  });
  apiMocks.gitStatus.mockResolvedValue({ available: true, repo: true, branch: "feat/csv", dirty: 2, autoCheckpoint: true, lastError: null });
  apiMocks.gitCheckpoints.mockResolvedValue({ items: [] });
  apiMocks.diff.mockResolvedValue({
    path: "src/export/csv-formatter.ts",
    kind: "created",
    before: "",
    after: "export const UTF8_BOM = '\\uFEFF';\nexport function escapeCsvCell(v: string) { return v; }\n",
  });
  apiMocks.readFile.mockResolvedValue({
    path: "README.md",
    type: "text",
    text: "line 1\nline 2\nline 3\nline 4",
    mediaType: "text/plain",
    size: 27,
    truncated: false,
  });
  apiMocks.existingFiles.mockResolvedValue({
    files: ["README.md", "src/export/csv-formatter.ts"],
    directories: [],
  });
  apiMocks.existingLocalPaths.mockResolvedValue({ files: [], directories: [] });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("SessionRuntime 手机档全屏检查面板与 URL 同步", () => {
  it("无 ?panel= 时不显示检查面板，且手机档不读写 suduo.session.sideTab 的 localStorage", async () => {
    stubViewportWidth(393);
    const getSpy = vi.spyOn(Storage.prototype, "getItem");
    const setSpy = vi.spyOn(Storage.prototype, "setItem");

    const node = await render(<SessionRuntime projectId="p1" sessionId="s1" />);
    await settle();

    expect(q(node, "session-inspector")).toBeNull();
    expect(getSpy.mock.calls.some(([key]) => key === "suduo.session.sideTab")).toBe(false);
    expect(setSpy.mock.calls.some(([key]) => key === "suduo.session.sideTab")).toBe(false);

    getSpy.mockRestore();
    setSpy.mockRestore();
  });

  it("?panel=changes 全屏显示面板；切标签用 replace 改写 URL 且不写 sideTab；点文件 push &file= 且返回回到列表", async () => {
    stubViewportWidth(393);
    window.history.replaceState({}, "", "/sessions/s1?panel=changes");
    const setStorageSpy = vi.spyOn(Storage.prototype, "setItem");
    const replaceSpy = vi.spyOn(window.history, "replaceState");
    const pushSpy = vi.spyOn(window.history, "pushState");

    const node = await render(<SessionRuntime projectId="p1" sessionId="s1" />);
    await settle();

    const inspector = q(node, "session-inspector");
    expect(inspector).not.toBeNull();
    expect(inspector?.className).toContain("fixed");
    expect(inspector?.className).toContain("inset-0");
    expect(q(node, "side-tab-changes")?.getAttribute("data-state")).toBe("active");
    expect(node.querySelectorAll('[data-testid="change-item"]').length).toBe(2);

    // 切标签到「文件」：replace 改写 ?panel=files，不写 suduo.session.sideTab
    await act(async () => {
      q(node, "side-tab-files")?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    });
    await settle();
    expect(window.location.search).toBe("?panel=files");
    expect(replaceSpy).toHaveBeenCalled();
    expect(setStorageSpy.mock.calls.some(([key]) => key === "suduo.session.sideTab")).toBe(false);
    expect(q(node, "side-file-tree")).not.toBeNull();

    // 切回「改动」标签，点击第一个改动文件：push 加 &file=，渲染 MobileDiffView，不请求 Monaco
    await act(async () => {
      q(node, "side-tab-changes")?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    });
    await settle();
    expect(window.location.search).toBe("?panel=changes");

    pushSpy.mockClear();
    await act(async () => {
      node.querySelector<HTMLButtonElement>('[data-testid="change-item"]')?.click();
    });
    await settle();

    expect(pushSpy).toHaveBeenCalledTimes(1);
    const params = new URLSearchParams(window.location.search);
    expect(params.get("panel")).toBe("changes");
    expect(params.get("file")).toBe("src/export/csv-formatter.ts");
    expect(q(node, "mobile-diff-view")).not.toBeNull();
    expect(monacoProbe.loaded).not.toHaveBeenCalled();

    // 模拟返回（file 参数消失）回到改动列表
    window.history.replaceState({}, "", "/sessions/s1?panel=changes");
    await act(async () => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await settle();

    expect(q(node, "mobile-diff-view")).toBeNull();
    expect(q(node, "change-list")).not.toBeNull();

    // 点击面板顶栏「返回」关闭检查面板
    await act(async () => {
      q(node, "mobile-inspector-back")?.click();
    });
    await settle();
    expect(window.location.search).toBe("");
    expect(q(node, "session-inspector")).toBeNull();

    setStorageSpy.mockRestore();
    replaceSpy.mockRestore();
    pushSpy.mockRestore();
  });

  it("从会话回答里的文件链接打开文件：不在改动里落到 ?panel=files&file=，在改动里落到 ?panel=changes&file=，返回回到面板", async () => {
    stubViewportWidth(393);
    const node = await render(<SessionRuntime projectId="p1" sessionId="s1" />);
    await settle();
    const stream = MockEventSource.instances.find((instance) => instance.url.includes("/events?after="));
    if (stream === undefined) throw new Error("events stream not opened");
    await act(async () => stream.emit("stream.live", {}));
    await act(async () => stream.emit("turn.started", envelope(201, "turn.started", "T1")));
    await act(async () =>
      stream.emit(
        "item.completed",
        envelope(202, "item.completed", "T1", {
          item: {
            id: "m1",
            type: "agentMessage",
            text: "请看 [README.md](README.md:3) 和 [csv-formatter.ts](src/export/csv-formatter.ts:2)。",
          },
        }),
      ),
    );
    await act(async () => stream.emit("turn.completed", envelope(203, "turn.completed", "T1", { turn: { id: "T1", status: "completed" } })));
    await settle();

    const turn = node.querySelector<HTMLElement>("[data-turn-id='T1']");
    const buttons = [...(turn?.querySelectorAll("button") ?? [])];
    const readmeLink = buttons.find((btn) => btn.textContent === "README.md");
    const changedLink = buttons.find((btn) => btn.textContent === "csv-formatter.ts");
    expect(readmeLink).toBeDefined();
    expect(changedLink).toBeDefined();

    // 1. 不在改动里的文件 -> ?panel=files&file=README.md&fileView=preview，并高亮第 3 行
    await act(async () => {
      readmeLink?.click();
    });
    await settle();

    let params = new URLSearchParams(window.location.search);
    expect(params.get("panel")).toBe("files");
    expect(params.get("file")).toBe("README.md");
    expect(q(node, "mobile-code-view")).not.toBeNull();
    expect(node.querySelector('[data-testid="mobile-code-line"][data-line="3"]')?.getAttribute("data-highlighted")).toBe("true");
    expect(q(node, "drawer-download")?.getAttribute("href")).toBe(
      "/api/v1/projects/p1/files/raw?path=README.md&download=1",
    );

    // 点查看器返回 -> 回到 ?panel=files 面板
    await act(async () => {
      q(node, "mobile-viewer-back")?.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await settle();
    expect(window.location.search).toBe("?panel=files");
    expect(q(node, "mobile-code-view")).toBeNull();
    expect(q(node, "side-file-tree")).not.toBeNull();

    // 关闭面板回到会话页，再点在改动列表里的文件 -> 落到 ?panel=changes&file=src/export/csv-formatter.ts
    await act(async () => {
      q(node, "mobile-inspector-back")?.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await settle();
    expect(window.location.search).toBe("");

    apiMocks.readFile.mockResolvedValueOnce({
      path: "src/export/csv-formatter.ts",
      type: "text",
      text: "line 1\nline 2 target\nline 3",
      mediaType: "text/plain",
      size: 27,
      truncated: false,
    });
    await act(async () => {
      changedLink?.click();
    });
    await settle();
    params = new URLSearchParams(window.location.search);
    expect(params.get("panel")).toBe("changes");
    expect(params.get("file")).toBe("src/export/csv-formatter.ts");
    expect(q(node, "mobile-code-view")).not.toBeNull();
    expect(node.querySelector('[data-testid="mobile-code-line"][data-line="2"]')?.getAttribute("data-highlighted")).toBe("true");
    expect(monacoProbe.loaded).not.toHaveBeenCalled();
  });

  it("电脑档面板默认按 localStorage 显示且渲染不变", async () => {
    stubViewportWidth(1440);
    window.localStorage.setItem("suduo.session.sideTab", JSON.stringify("env"));

    const node = await render(<SessionRuntime projectId="p1" sessionId="s1" />);
    await settle();

    const inspector = q(node, "session-inspector");
    expect(inspector).not.toBeNull();
    expect(inspector?.className).not.toContain("fixed");
    expect(q(node, "side-tab-env")?.getAttribute("data-state")).toBe("active");
    expect(q(node, "mobile-inspector-back")).toBeNull();
  });
});
