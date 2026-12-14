// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  DelegationDto,
  SessionDto,
  SessionMembersDto,
  SessionMemberTaskDto,
} from "@suduo/client-contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({
  sessionMembers: vi.fn(),
  delegationChanges: vi.fn(),
  verdictDelegation: vi.fn(),
  delegatedBy: vi.fn(),
  getSession: vi.fn(),
  getSettings: vi.fn(),
  listApprovals: vi.fn(),
  listChanges: vi.fn(),
  listFiles: vi.fn(),
  getSessionContext: vi.fn(),
  listProjects: vi.fn(),
  listSkills: vi.fn(),
  modelProvider: vi.fn(),
  agentSettings: vi.fn(),
  openTargets: vi.fn(),
  listLocalAgentsDetected: vi.fn(),
  sessionEventsHistory: vi.fn(async () => ({ events: [], through: 0, more: false })),
  getSessionAiRules: vi.fn(),
  uploadAttachment: vi.fn(),
  uploadFileAttachment: vi.fn(),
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
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  Link: ({
    to,
    params,
    search,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    search?: Record<string, string | undefined>;
    children?: ReactNode;
  } & Record<string, unknown>) => {
    const path = Object.entries(params ?? {}).reduce((acc, [key, value]) => acc.replace(`$${key}`, value), to);
    const qs = new URLSearchParams();
    for (const [key, value] of Object.entries(search ?? {})) {
      if (value !== undefined && value !== "") qs.set(key, value);
    }
    const query = qs.toString();
    const href = query === "" ? path : `${path}?${query}`;
    return (
      <a href={href} {...(rest as object)}>
        {children}
      </a>
    );
  },
}));

const {
  computeContextUsage,
  deriveLeadStatus,
  deriveWorkerStatus,
  splitWorkerTasks,
  taskDiffStat,
  taskDisplayTitle,
  workerHeaderTarget,
} = await import("../src/features/collab/members-model.js");
const { MembersPanel, resetMembersPanelViewState } = await import("../src/features/collab/MembersPanel.js");
const { MemberEmptyState } = await import("../src/features/collab/MemberEmptyState.js");
const { DelegatedBar } = await import("../src/features/collab/DelegatedBar.js");
const { VerdictSheet } = await import("../src/features/collab/VerdictSheet.js");
const { SessionRuntime } = await import("../src/app/SessionRuntime.js");
const { TooltipProvider } = await import("@/components/ui/tooltip");
const { applyLocalePreference } = await import("../src/i18n/locale.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class MockEventSource {
  onerror: (() => void) | null = null;
  addEventListener(): void {}
  close(): void {}
}

function makeDelegation(patch: Partial<DelegationDto> = {}): DelegationDto {
  return {
    id: "d-1",
    parentSessionId: "lead-1",
    childSessionId: "child-1",
    childTitle: "给会话列表加成员徽标",
    agentId: "agy",
    agentName: "Antigravity CLI",
    task: "给会话列表加成员徽标\n第二行说明",
    origin: "agent",
    status: "running",
    autoHandback: true,
    delivered: false,
    pendingApprovals: 0,
    stalled: null,
    result: null,
    error: null,
    createdAt: Date.now() - 6 * 60_000,
    updatedAt: Date.now() - 10_000,
    finishedAt: null,
    brief: {
      taskType: "implement",
      scope: [],
      notDo: [],
      acceptance: [],
      verify: [],
      references: [],
    },
    notice: [],
    modelKey: "gemini-4-neon",
    submission: null,
    facts: {
      files: [{ path: "src/a.ts", kind: "update", additions: 120, deletions: 8, outOfScope: false, dependency: false }],
      additions: 120,
      deletions: 8,
      scopeChecked: false,
      outOfScope: 0,
      newFiles: 0,
      dependencyChanged: false,
      commands: [],
      structuredSubmission: false,
      mismatches: [],
    },
    verdict: null,
    verdictBy: null,
    verdictAt: null,
    verdictNote: null,
    issues: [],
    reworkRounds: 0,
    redoOf: null,
    workspace: { mode: "isolated", branch: "suduo/dlg-3f2a", present: true, note: null },
    merge: null,
    ...patch,
  };
}

function makeTask(patch: Partial<SessionMemberTaskDto> = {}, delegationPatch: Partial<DelegationDto> = {}): SessionMemberTaskDto {
  return {
    delegation: makeDelegation(delegationPatch),
    running: delegationPatch.status === undefined ? true : delegationPatch.status === "running",
    contextUsage: { usedTokens: 36_000, contextWindow: 200_000 },
    ...patch,
  };
}

function makeMembers(patch: Partial<SessionMembersDto> = {}): SessionMembersDto {
  const currentTask = makeTask();
  const histAwaiting = makeTask(
    { running: false, contextUsage: { usedTokens: 48_000, contextWindow: 200_000 } },
    {
      id: "d-2",
      childSessionId: "child-2",
      childTitle: "补成员栏单测",
      status: "completed",
      delivered: false,
      autoHandback: true,
      finishedAt: Date.now() - 14 * 60_000,
      updatedAt: Date.now() - 14 * 60_000,
      brief: { taskType: "ui", scope: [], notDo: [], acceptance: [], verify: [], references: [] },
      facts: {
        files: [{ path: "test/m.test.tsx", kind: "add", additions: 186, deletions: 14, outOfScope: false, dependency: false }],
        additions: 186,
        deletions: 14,
        scopeChecked: false,
        outOfScope: 0,
        newFiles: 1,
        dependencyChanged: false,
        commands: [],
        structuredSubmission: true,
        mismatches: [],
      },
      workspace: { mode: "shared", branch: null, present: true, note: null },
    },
  );
  const histAdopted = makeTask(
    { running: false, contextUsage: null },
    {
      id: "d-3",
      childSessionId: "child-3",
      childTitle: null,
      task: "排查跨天子会话脱离父会话\n附加细节",
      status: "completed",
      delivered: true,
      verdict: "adopt",
      verdictBy: "agent",
      finishedAt: Date.now() - 42 * 60_000,
      updatedAt: Date.now() - 42 * 60_000,
      brief: { taskType: "investigate", scope: [], notDo: [], acceptance: [], verify: [], references: [] },
      facts: null,
      result: {
        finalMessage: "done",
        changedFiles: [{ path: "src/b.ts", kind: "update" }],
        additions: 34,
        deletions: 12,
      },
      workspace: { mode: "shared", branch: null, present: true, note: null },
    },
  );

  return {
    lead: {
      sessionId: "lead-1",
      title: "人才库前后端改造",
      agentId: "claude-code",
      agentName: "Claude Code",
      model: "Opus 5.5",
      workMode: "lead",
      running: true,
      pendingApprovals: 0,
      activity: "验收 agy 的会话列表徽标改动",
      contextUsage: { usedTokens: 84_000, contextWindow: 200_000 },
    },
    workers: [
      {
        agentId: "agy",
        agentName: "Antigravity CLI",
        modelKey: "gemini-4-neon",
        tasks: [currentTask, histAwaiting, histAdopted],
      },
      {
        agentId: "codex",
        agentName: "Codex",
        modelKey: "gpt-6-sol",
        tasks: [],
      },
    ],
    delegationCount: 3,
    ...patch,
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let queryClient: QueryClient | null = null;

async function render(node: ReactNode, locale: "zh-CN" | "en" = "zh-CN") {
  applyLocalePreference(locale);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root?.render(
      <QueryClientProvider client={queryClient!}>
        <TooltipProvider>{node}</TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  return container;
}

const originalEventSource = globalThis.EventSource;

beforeEach(() => {
  (globalThis as unknown as { EventSource: typeof EventSource }).EventSource = MockEventSource as unknown as typeof EventSource;
  apiMocks.sessionMembers.mockResolvedValue(makeMembers());
  apiMocks.delegationChanges.mockResolvedValue({ files: [] });
  apiMocks.delegatedBy.mockResolvedValue({
    item: {
      delegation: makeDelegation(),
      parent: { id: "lead-1", title: "人才库前后端改造", agentName: "Claude Code" },
    },
  });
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
  vi.clearAllMocks();
});

describe("members-model：状态推导、当前与历史任务划分、上下文与目标地址", () => {
  it("正确推导主理状态（等你确认优先于运行中，其余空闲）", () => {
    expect(deriveLeadStatus({ running: true, pendingApprovals: 1 })).toBe("approval");
    expect(deriveLeadStatus({ running: false, pendingApprovals: 2 })).toBe("approval");
    expect(deriveLeadStatus({ running: true, pendingApprovals: 0 })).toBe("running");
    expect(deriveLeadStatus({ running: false, pendingApprovals: 0 })).toBe("idle");
  });

  it("按 delegationPhase 推导执行 Agent 状态（执行中 / 待验收 / 空闲）", () => {
    expect(deriveWorkerStatus([], false)).toBe("idle");
    expect(deriveWorkerStatus([makeTask({}, { status: "running" })], false)).toBe("running");
    expect(deriveWorkerStatus([makeTask({}, { status: "queued" })], false)).toBe("running");
    expect(deriveWorkerStatus([makeTask({}, { status: "running", reworkRounds: 1 })], false)).toBe("running");
    expect(deriveWorkerStatus([makeTask({ running: false }, { status: "completed", delivered: false, autoHandback: true })], false)).toBe("awaiting");
    expect(deriveWorkerStatus([makeTask({ running: false }, { status: "completed", delivered: true })], false)).toBe("awaiting");
    expect(deriveWorkerStatus([makeTask({ running: false }, { status: "completed", verdict: "adopt" })], false)).toBe("idle");
    expect(deriveWorkerStatus([makeTask({ running: false }, { status: "failed" })], false)).toBe("idle");
  });

  it("当前任务优先取在跑的那次，没有就取最近一次；其余收进历史任务", () => {
    const latestDone = makeTask({ running: false }, { id: "d-latest", status: "completed", verdict: "adopt" });
    const olderRunning = makeTask({ running: true }, { id: "d-run", status: "running" });
    const olderDone = makeTask({ running: false }, { id: "d-old", status: "completed", verdict: "discard" });

    const withRunning = splitWorkerTasks([latestDone, olderRunning, olderDone], false);
    expect(withRunning.current?.delegation.id).toBe("d-run");
    expect(withRunning.history.map((t) => t.delegation.id)).toEqual(["d-latest", "d-old"]);

    const withoutRunning = splitWorkerTasks([latestDone, olderDone], false);
    expect(withoutRunning.current?.delegation.id).toBe("d-latest");
    expect(withoutRunning.history.map((t) => t.delegation.id)).toEqual(["d-old"]);

    expect(splitWorkerTasks([], false)).toEqual({ current: null, history: [] });
  });

  it("上下文用量条与 ContextRing 算法一致；缺 contextUsage 或 contextWindow 返回 null", () => {
    expect(computeContextUsage(null)).toBeNull();
    expect(computeContextUsage({ usedTokens: 1000, contextWindow: null })).toBeNull();
    expect(computeContextUsage({ usedTokens: 42_000, contextWindow: 100_000 })).toMatchObject({ percent: 42, tone: "normal" });
    expect(computeContextUsage({ usedTokens: 82_000, contextWindow: 100_000 })).toMatchObject({ percent: 82, tone: "warning" });
    expect(computeContextUsage({ usedTokens: 95_000, contextWindow: 100_000 })).toMatchObject({ percent: 95, tone: "danger" });
  });

  it("标题优先 childTitle 否则取 task 第一行；改动行数优先 facts 回退 result", () => {
    expect(taskDisplayTitle({ childTitle: "标题一", task: "任务一\n任务二" })).toBe("标题一");
    expect(taskDisplayTitle({ childTitle: null, task: "任务第一行\n第二行" })).toBe("任务第一行");

    const fromFacts = makeDelegation();
    expect(taskDiffStat(fromFacts)).toEqual({ additions: 120, deletions: 8 });
    const fromResult = makeDelegation({
      facts: null,
      result: { finalMessage: "ok", changedFiles: [{ path: "a.ts", kind: "update" }], additions: 9, deletions: 3 },
    });
    expect(taskDiffStat(fromResult)).toEqual({ additions: 9, deletions: 3 });
    expect(taskDiffStat(makeDelegation({ facts: null, result: null }))).toBeNull();
  });

  it("执行 Agent 卡片头跳转目标：有任务去当前任务子会话，无任务去上级会话加 member 参数，均保留 filter/source", () => {
    const members = makeMembers();
    const agyTarget = workerHeaderTarget("lead-1", members.workers[0]!, true, { filter: "running", source: "general" });
    expect(agyTarget).toEqual({ sessionId: "child-1", search: { filter: "running", source: "general" } });

    const codexTarget = workerHeaderTarget("lead-1", members.workers[1]!, true, { filter: "running", source: "suduo" });
    expect(codexTarget).toEqual({ sessionId: "lead-1", search: { filter: "running", source: "suduo", member: "codex" } });
  });

  it("问题 2：当前任务子会话被删时回退到最近一个仍在的子会话；全被删时回到总对话且不带 member", () => {
    const deletedCurrent = makeTask({ running: false }, { id: "d-del-1", childSessionId: null, status: "completed", verdict: "adopt" });
    const aliveOlder = makeTask({ running: false }, { id: "d-alive", childSessionId: "child-alive", status: "completed", verdict: "adopt" });
    const deletedOlder = makeTask({ running: false }, { id: "d-del-2", childSessionId: null, status: "completed", verdict: "discard" });

    const fallbackTarget = workerHeaderTarget(
      "lead-1",
      { agentId: "agy", agentName: "Antigravity CLI", modelKey: "gemini-4-neon", tasks: [deletedCurrent, aliveOlder, deletedOlder] },
      false,
      { filter: "running", source: "general" },
    );
    expect(fallbackTarget).toEqual({ sessionId: "child-alive", search: { filter: "running", source: "general" } });

    const allDeletedTarget = workerHeaderTarget(
      "lead-1",
      { agentId: "agy", agentName: "Antigravity CLI", modelKey: "gemini-4-neon", tasks: [deletedCurrent, deletedOlder] },
      false,
      { filter: "running", source: "suduo" },
    );
    expect(allDeletedTarget).toEqual({ sessionId: "lead-1", search: { filter: "running", source: "suduo" } });
    expect(allDeletedTarget.search.member).toBeUndefined();
  });

  it("问题 7：deriveWorkerStatus 按全部任务推导，支持多任务并发与委派完成后子会话另起回合", () => {
    // 新的已采用、旧的还在跑 -> 执行中
    const adoptedNewest = makeTask({ running: false }, { id: "d-new", status: "completed", verdict: "adopt" });
    const runningOlder = makeTask({ running: true }, { id: "d-old-run", status: "running" });
    expect(deriveWorkerStatus([adoptedNewest, runningOlder], false)).toBe("running");

    // 委派已完成并采用，但子会话里又起了新回合（task.running 为真）-> 执行中
    const resumedAfterAdopt = makeTask({ running: true }, { id: "d-resumed", status: "completed", verdict: "adopt" });
    expect(deriveWorkerStatus([resumedAfterAdopt], false)).toBe("running");

    // 新的已采用、旧的待验收（都未在跑）-> 待验收
    const awaitingOlder = makeTask({ running: false }, { id: "d-await", status: "completed", delivered: false, autoHandback: true });
    expect(deriveWorkerStatus([adoptedNewest, awaitingOlder], false)).toBe("awaiting");
  });
});

describe("MembersPanel：渲染结构、高亮规则与路由跳转", () => {
  it("打开上级会话时高亮「总对话」、展示主理活动与上下文、当前任务分支与增删行、历史任务可展开", async () => {
    const el = await render(
      <MembersPanel sessionId="lead-1" activeSessionId="lead-1" routeSearch={{ filter: "running", source: "general" }} />,
    );

    const mainLink = el.querySelector<HTMLAnchorElement>('[data-testid="members-main-thread"]');
    expect(mainLink?.dataset["active"]).toBe("true");
    expect(mainLink?.getAttribute("href")).toBe("/sessions/lead-1?filter=running&source=general");
    expect(el.querySelector('[data-testid="members-main-viewing"]')?.textContent).toBe("当前查看");

    // 主理卡片与活动、上下文
    const leadCard = el.querySelector<HTMLAnchorElement>('[data-testid="members-lead-card"]');
    expect(leadCard?.getAttribute("href")).toBe("/sessions/lead-1?filter=running&source=general");
    expect(el.querySelector('[data-testid="members-lead-heading"]')?.textContent).toBe("主理");
    expect(el.querySelector('[data-testid="members-lead-status"]')?.textContent).toContain("运行中");
    expect(el.querySelector('[data-testid="members-lead-activity"]')?.textContent).toContain("验收 agy 的会话列表徽标改动");
    expect(el.querySelector('[data-testid="members-context"][data-owner="lead"]')?.textContent).toContain("42%");

    // 执行卡片：agy 与 codex
    const workerHeads = [...el.querySelectorAll<HTMLAnchorElement>('[data-testid="members-worker-head"]')];
    expect(workerHeads).toHaveLength(2);
    expect(workerHeads[0]?.getAttribute("href")).toBe("/sessions/child-1?filter=running&source=general");
    expect(workerHeads[1]?.getAttribute("href")).toBe("/sessions/lead-1?filter=running&source=general&member=codex");

    // 当前任务行：独立目录分支 + 改动行 + 未高亮时标「当前任务」
    const currentTask = el.querySelector<HTMLAnchorElement>('[data-testid="members-current-task"]');
    expect(currentTask?.dataset["active"]).toBe("false");
    expect(currentTask?.getAttribute("href")).toBe("/sessions/child-1?filter=running&source=general");
    expect(el.querySelector('[data-testid="members-current-tag"]')?.textContent).toBe("当前任务");
    expect(el.querySelector('[data-testid="members-task-branch"]')?.textContent).toContain("suduo/dlg-3f2a");
    expect(el.querySelector('[data-testid="members-task-diff"]')?.textContent).toContain("+120");

    // 历史任务默认收起，点击展开后显示 2 条及「打开」「看改动」
    expect(el.querySelector('[data-testid="members-history-list"]')).toBeNull();
    const toggle = el.querySelector<HTMLButtonElement>('[data-testid="members-history-toggle"]');
    expect(toggle?.textContent).toContain("历史任务");
    expect(toggle?.textContent).toContain("2");
    await act(async () => toggle?.click());

    const histItems = [...el.querySelectorAll<HTMLLIElement>('[data-testid="members-history-item"]')];
    expect(histItems).toHaveLength(2);
    const openLinks = [...el.querySelectorAll<HTMLAnchorElement>('[data-testid="members-history-open"]')];
    expect(openLinks[0]?.getAttribute("href")).toBe("/sessions/child-2?filter=running&source=general");
    expect(openLinks[1]?.getAttribute("href")).toBe("/sessions/child-3?filter=running&source=general");

    // 点击「看改动」打开 VerdictSheet
    const diffBtn = el.querySelector<HTMLButtonElement>('[data-testid="members-history-diff"]');
    await act(async () => diffBtn?.click());
    expect(document.querySelector('[data-testid="verdict-sheet"]')).not.toBeNull();
  });

  it("查看当前任务子会话时高亮当前任务行并标「查看中」；查看历史任务子会话时自动展开并高亮该行", async () => {
    const el1 = await render(<MembersPanel sessionId="child-1" activeSessionId="child-1" />);
    expect(el1.querySelector<HTMLElement>('[data-testid="members-main-thread"]')?.dataset["active"]).toBe("false");
    expect(el1.querySelector<HTMLElement>('[data-testid="members-current-task"]')?.dataset["active"]).toBe("true");
    expect(el1.querySelector('[data-testid="members-current-tag"]')?.textContent).toBe("查看中");

    await act(async () => root?.unmount());
    container?.remove();

    const el2 = await render(<MembersPanel sessionId="child-2" activeSessionId="child-2" />);
    const histList = el2.querySelector('[data-testid="members-history-list"]');
    expect(histList).not.toBeNull();
    const activeHist = el2.querySelector<HTMLElement>('[data-testid="members-history-item"][data-delegation-id="d-2"]');
    expect(activeHist?.dataset["active"]).toBe("true");
  });

  it("传入 selectedMember 时高亮对应执行 Agent 卡片头，且总对话不高亮", async () => {
    const el = await render(
      <MembersPanel sessionId="lead-1" activeSessionId="lead-1" selectedMember="codex" />,
    );
    expect(el.querySelector<HTMLElement>('[data-testid="members-main-thread"]')?.dataset["active"]).toBe("false");
    const codexHead = el.querySelector<HTMLElement>('[data-testid="members-worker-card"][data-agent-id="codex"] [data-testid="members-worker-head"]');
    expect(codexHead?.dataset["active"]).toBe("true");
  });

  it("workMode 为 solo 时主理段标题叫「发起」；英文模式正常渲染", async () => {
    apiMocks.sessionMembers.mockResolvedValue(
      makeMembers({
        lead: { ...makeMembers().lead, workMode: "solo", running: false, activity: null, contextUsage: null },
      }),
    );
    const el = await render(<MembersPanel sessionId="lead-1" activeSessionId="lead-1" />);
    expect(el.querySelector('[data-testid="members-lead-heading"]')?.textContent).toBe("发起");
    expect(el.querySelector('[data-testid="members-context"][data-owner="lead"]')).toBeNull();
    expect(el.querySelector('[data-testid="members-lead-activity"]')).toBeNull();

    await act(async () => root?.unmount());
    container?.remove();

    const elEn = await render(<MembersPanel sessionId="lead-1" activeSessionId="lead-1" />, "en");
    expect(elEn.querySelector('[data-testid="members-lead-heading"]')?.textContent).toBe("Initiator");
    expect(elEn.querySelector('[data-testid="members-main-thread"]')?.textContent).toContain("Main thread");
  });

  it("delegationSignature 变化时立即使 session-members 失效重取", async () => {
    await render(<MembersPanel sessionId="lead-1" activeSessionId="lead-1" delegationSignature="d-1:running::1" />);
    const callsBefore = apiMocks.sessionMembers.mock.calls.length;
    await act(async () => {
      root?.render(
        <QueryClientProvider client={queryClient!}>
          <TooltipProvider>
            <MembersPanel sessionId="lead-1" activeSessionId="lead-1" delegationSignature="d-1:completed::2" />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    expect(apiMocks.sessionMembers.mock.calls.length).toBeGreaterThan(callsBefore);
  });

  it("问题 7：同一 Agent 新任务已采用但旧任务在跑时，卡片头显示「执行中」且上下文取当前任务", async () => {
    const newestAdopted = makeTask(
      { running: false, contextUsage: { usedTokens: 20_000, contextWindow: 200_000 } },
      { id: "d-new-adopt", childSessionId: "child-new", status: "completed", verdict: "adopt" },
    );
    const olderRunning = makeTask(
      { running: true, contextUsage: { usedTokens: 130_000, contextWindow: 200_000 } },
      { id: "d-old-run", childSessionId: "child-old", status: "running" },
    );
    const workerNullCtx = makeTask(
      { running: true, contextUsage: null },
      { id: "d-null-ctx", childSessionId: "child-null", status: "running" },
    );
    const workerOlderCtx = makeTask(
      { running: false, contextUsage: { usedTokens: 50_000, contextWindow: 200_000 } },
      { id: "d-older-ctx", childSessionId: "child-older-ctx", status: "completed", verdict: "adopt" },
    );
    apiMocks.sessionMembers.mockResolvedValue(
      makeMembers({
        workers: [
          { agentId: "agy", agentName: "Antigravity CLI", modelKey: "gemini-4-neon", tasks: [newestAdopted, olderRunning] },
          { agentId: "codex", agentName: "Codex", modelKey: "gpt-6-sol", tasks: [workerOlderCtx, workerNullCtx] },
        ],
      }),
    );

    const el = await render(<MembersPanel sessionId="lead-1" activeSessionId="lead-1" />);
    const agyCard = el.querySelector<HTMLElement>('[data-testid="members-worker-card"][data-agent-id="agy"]');
    expect(agyCard?.querySelector<HTMLElement>('[data-testid="members-worker-status"]')?.dataset["status"]).toBe("running");
    expect(agyCard?.querySelector('[data-testid="members-context"][data-owner="worker"]')?.textContent).toContain("65%");

    // current 任务的 contextUsage 为 null 时，不回退展示 tasks[0] 的上下文用量
    const codexCard = el.querySelector<HTMLElement>('[data-testid="members-worker-card"][data-agent-id="codex"]');
    expect(codexCard?.querySelector<HTMLElement>('[data-testid="members-worker-status"]')?.dataset["status"]).toBe("running");
    expect(codexCard?.querySelector('[data-testid="members-context"][data-owner="worker"]')).toBeNull();
  });

  it("问题 8：同组内切换会话（卸载再挂载）后，展开的历史区和滚动位置都保留，且不闪加载态", async () => {
    const codexCur = makeTask({ running: false }, { id: "d-c1", agentId: "codex", agentName: "Codex", childSessionId: "child-c1", status: "completed", verdict: "adopt" });
    const codexHist = makeTask({ running: false }, { id: "d-c2", agentId: "codex", agentName: "Codex", childSessionId: "child-c2", status: "completed", verdict: "discard" });
    const groupData = makeMembers({
      workers: [
        makeMembers().workers[0]!,
        { agentId: "codex", agentName: "Codex", modelKey: "gpt-6-sol", tasks: [codexCur, codexHist] },
      ],
    });
    apiMocks.sessionMembers.mockResolvedValueOnce(groupData);

    const { useState } = await import("react");
    function GroupSwitchHarness() {
      const [activeSessionId, setActiveSessionId] = useState("lead-1");
      return (
        <div
          onClick={(event) => {
            const link = (event.target as HTMLElement).closest<HTMLAnchorElement>("a[href]");
            if (link === null) return;
            const match = /^\/sessions\/([^?]+)/.exec(link.getAttribute("href") ?? "");
            if (match?.[1] !== undefined) {
              event.preventDefault();
              setActiveSessionId(match[1]);
            }
          }}
        >
          <MembersPanel key={activeSessionId} sessionId={activeSessionId} activeSessionId={activeSessionId} />
        </div>
      );
    }

    const el = await render(<GroupSwitchHarness />);

    // 展开两个执行 Agent 的历史任务区
    const toggles = [...el.querySelectorAll<HTMLButtonElement>('[data-testid="members-history-toggle"]')];
    expect(toggles).toHaveLength(2);
    for (const toggle of toggles) {
      await act(async () => toggle.click());
    }
    expect(el.querySelectorAll('[data-testid="members-history-list"]')).toHaveLength(2);

    // 滚动一段距离
    const scrollBox = el.querySelector<HTMLDivElement>('[data-testid="members-scroll-container"]');
    expect(scrollBox).not.toBeNull();
    scrollBox!.scrollTop = 220;
    await act(async () => {
      scrollBox!.dispatchEvent(new Event("scroll", { bubbles: true }));
    });

    // 后续拉取挂起，验证切过去时走同组缓存、不出现加载态
    apiMocks.sessionMembers.mockImplementation(() => new Promise(() => undefined));

    // 点当前任务（换 sessionId 为 child-1，触发 MembersPanel 卸载再挂载）
    const currentTaskLink = el.querySelector<HTMLAnchorElement>('[data-testid="members-current-task"][data-delegation-id="d-1"]');
    expect(currentTaskLink).not.toBeNull();
    await act(async () => currentTaskLink!.click());

    expect(el.querySelector('[data-testid="members-loading"]')).toBeNull();
    expect(el.querySelectorAll('[data-testid="members-history-list"]')).toHaveLength(2);
    expect(el.querySelector<HTMLDivElement>('[data-testid="members-scroll-container"]')?.scrollTop).toBe(220);

    // 点总对话切回 lead-1（再次卸载再挂载）
    const mainLink = el.querySelector<HTMLAnchorElement>('[data-testid="members-main-thread"]');
    expect(mainLink).not.toBeNull();
    await act(async () => mainLink!.click());

    expect(el.querySelector('[data-testid="members-loading"]')).toBeNull();
    expect(el.querySelectorAll('[data-testid="members-history-list"]')).toHaveLength(2);
    expect(el.querySelector<HTMLDivElement>('[data-testid="members-scroll-container"]')?.scrollTop).toBe(220);
  });
});

describe("空闲成员空状态、输入框不可用与 DelegatedBar 文案", () => {
  it("MemberEmptyState 展示名字、模型、说明，且「回到总对话」去掉 member 保留 filter/source", async () => {
    const el = await render(
      <MemberEmptyState
        agentId="codex"
        agentName="Codex"
        modelKey="gpt-6-sol"
        leadSessionId="lead-1"
        routeSearch={{ filter: "running", source: "general" }}
      />,
    );
    expect(el.querySelector('[data-testid="member-empty-title"]')?.textContent).toBe("Codex 还没接过任务");
    expect(el.querySelector('[data-testid="member-empty-meta"]')?.textContent).toContain("gpt-6-sol");
    const back = el.querySelector<HTMLAnchorElement>('[data-testid="member-empty-back"]');
    expect(back?.textContent).toContain("回到总对话");
    expect(back?.getAttribute("href")).toBe("/sessions/lead-1?filter=running&source=general");
  });

  it("SessionRuntime 带 selectedMember 时渲染空状态、禁用输入框，右侧栏默认打开「成员」标签", async () => {
    const leadSession: SessionDto = {
      id: "lead-1",
      projectId: "p-1",
      title: "人才库前后端改造",
      state: "active",
      kind: "normal",
      purpose: "general",
      approvalMode: "auto",
      agentId: "claude-code",
      workMode: "lead",
      workerAgentIds: ["agy", "codex"],
      createdAt: 1,
      updatedAt: 1,
      lastActivityAt: null,
      version: 1,
      threads: [],
    };
    apiMocks.getSession.mockResolvedValue(leadSession);
    apiMocks.getSettings.mockResolvedValue({ approvalModeLocked: false });
    apiMocks.listApprovals.mockResolvedValue({ items: [] });
    apiMocks.listChanges.mockResolvedValue({ items: [], additions: 0, deletions: 0 });
    apiMocks.listFiles.mockResolvedValue({ entries: [] });
    apiMocks.getSessionContext.mockResolvedValue({ sessionId: "lead-1", kind: "none", contextMode: "tools", remoteProjectId: null, requirement: null });
    apiMocks.listProjects.mockResolvedValue({ items: [{ id: "p-1", name: "SuDuo", rootPath: "/repo" }] });
    apiMocks.listSkills.mockResolvedValue({ items: [] });
    apiMocks.modelProvider.mockResolvedValue(null);
    apiMocks.agentSettings.mockResolvedValue(null);
    apiMocks.openTargets.mockResolvedValue({ targets: ["open"] });
    apiMocks.listLocalAgentsDetected.mockResolvedValue({ agents: [] });

    const el = await render(
      <SessionRuntime
        projectId="p-1"
        sessionId="lead-1"
        selectedMember="codex"
        routeSearch={{ filter: "running" }}
      />,
    );

    expect(el.querySelector('[data-testid="member-empty-state"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="member-empty-title"]')?.textContent).toBe("Codex 还没接过任务");
    const textarea = el.querySelector<HTMLTextAreaElement>('[data-testid="message-input"]');
    expect(textarea?.disabled).toBe(true);
    expect(textarea?.placeholder).toContain("Codex");

    // 右侧栏出现「成员」标签且带成员数 3（主理 1 + 执行 2）
    const membersTab = el.querySelector<HTMLElement>('[data-testid="side-tab-members"]');
    expect(membersTab).not.toBeNull();
    expect(membersTab?.getAttribute("data-state")).toBe("active");
    expect(el.querySelector('[data-testid="side-tab-members-count"]')?.textContent).toBe("3");
  });

  function setupRuntimeMocks(sessionPatch: Partial<SessionDto> = {}) {
    const baseSession: SessionDto = {
      id: "lead-1",
      projectId: "p-1",
      title: "人才库前后端改造",
      state: "active",
      kind: "normal",
      purpose: "general",
      approvalMode: "auto",
      agentId: "claude-code",
      workMode: "lead",
      workerAgentIds: ["agy", "codex"],
      createdAt: 1,
      updatedAt: 1,
      lastActivityAt: null,
      version: 1,
      threads: [],
      ...sessionPatch,
    };
    apiMocks.getSession.mockResolvedValue(baseSession);
    apiMocks.getSettings.mockResolvedValue({ approvalModeLocked: false });
    apiMocks.listApprovals.mockResolvedValue({ items: [] });
    apiMocks.listChanges.mockResolvedValue({ items: [], additions: 0, deletions: 0 });
    apiMocks.listFiles.mockResolvedValue({ entries: [] });
    apiMocks.getSessionContext.mockResolvedValue({ sessionId: baseSession.id, kind: "none", contextMode: "tools", remoteProjectId: null, requirement: null });
    apiMocks.listProjects.mockResolvedValue({ items: [{ id: "p-1", name: "SuDuo", rootPath: "/repo" }] });
    apiMocks.listSkills.mockResolvedValue({ items: [] });
    apiMocks.modelProvider.mockResolvedValue(null);
    apiMocks.agentSettings.mockResolvedValue(null);
    apiMocks.openTargets.mockResolvedValue({ targets: ["open"] });
    apiMocks.listLocalAgentsDetected.mockResolvedValue({ agents: [] });
    return baseSession;
  }

  it("成员栏二期：单独做但派过工的会话，成员数据还没回来时右侧栏就默认「成员」，不先显示别的标签", async () => {
    setupRuntimeMocks({ workMode: undefined, workerAgentIds: undefined, links: { continuedFrom: null, continuedBy: [], descendantCount: 1, delegateCount: 1 } });
    apiMocks.sessionMembers.mockReturnValue(new Promise(() => undefined));
    const el = await render(<SessionRuntime projectId="p-1" sessionId="lead-1" routeSearch={{}} />);
    expect(el.querySelector('[data-testid="side-tab-members"]')?.getAttribute("data-state")).toBe("active");
  });

  it("问题 2：数据未到时不闪空状态；成员已有任务、不在组里、普通会话、子会话被删均正常显示对话", async () => {
    // 1. 成员数据尚未返回时，不先闪空状态
    setupRuntimeMocks();
    apiMocks.sessionMembers.mockImplementation(() => new Promise(() => undefined));
    const elLoading = await render(<SessionRuntime projectId="p-1" sessionId="lead-1" selectedMember="codex" />);
    expect(elLoading.querySelector('[data-testid="member-empty-state"]')).toBeNull();
    expect(elLoading.querySelector<HTMLTextAreaElement>('[data-testid="message-input"]')?.disabled).toBe(false);
    await act(async () => root?.unmount());
    container?.remove();

    // 2. 成员已有任务（agy）
    setupRuntimeMocks();
    apiMocks.sessionMembers.mockResolvedValue(makeMembers());
    const elHasTasks = await render(<SessionRuntime projectId="p-1" sessionId="lead-1" selectedMember="agy" />);
    expect(elHasTasks.querySelector('[data-testid="member-empty-state"]')).toBeNull();
    expect(elHasTasks.querySelector<HTMLTextAreaElement>('[data-testid="message-input"]')?.disabled).toBe(false);
    await act(async () => root?.unmount());
    container?.remove();

    // 3. 成员不在组里
    setupRuntimeMocks();
    apiMocks.sessionMembers.mockResolvedValue(makeMembers());
    const elUnknown = await render(<SessionRuntime projectId="p-1" sessionId="lead-1" selectedMember="removed-agent" />);
    expect(elUnknown.querySelector('[data-testid="member-empty-state"]')).toBeNull();
    expect(elUnknown.querySelector<HTMLTextAreaElement>('[data-testid="message-input"]')?.disabled).toBe(false);
    await act(async () => root?.unmount());
    container?.remove();

    // 4. 普通会话带 member 参数
    setupRuntimeMocks({ id: "solo-1", workMode: "solo", workerAgentIds: [] });
    apiMocks.sessionMembers.mockResolvedValue(
      makeMembers({
        lead: { ...makeMembers().lead, sessionId: "solo-1", workMode: "solo" },
        workers: [],
        delegationCount: 0,
      }),
    );
    const elSolo = await render(<SessionRuntime projectId="p-1" sessionId="solo-1" selectedMember="codex" />);
    expect(elSolo.querySelector('[data-testid="member-empty-state"]')).toBeNull();
    expect(elSolo.querySelector<HTMLTextAreaElement>('[data-testid="message-input"]')?.disabled).toBe(false);
    await act(async () => root?.unmount());
    container?.remove();

    // 5. 子会话全部被删但接过任务的 worker，绝不显示「还没接过任务」
    setupRuntimeMocks();
    apiMocks.sessionMembers.mockResolvedValue(
      makeMembers({
        workers: [
          {
            agentId: "agy",
            agentName: "Antigravity CLI",
            modelKey: "gemini-4-neon",
            tasks: [makeTask({ running: false }, { id: "d-del", childSessionId: null, status: "completed", verdict: "adopt" })],
          },
        ],
      }),
    );
    const elDeleted = await render(<SessionRuntime projectId="p-1" sessionId="lead-1" selectedMember="agy" />);
    expect(elDeleted.querySelector('[data-testid="member-empty-state"]')).toBeNull();
    expect(elDeleted.querySelector<HTMLTextAreaElement>('[data-testid="message-input"]')?.disabled).toBe(false);
  });

  it("问题 2：有待审批项时，有效 member 隐藏 ApprovalDock，无效 member 照常显示 ApprovalDock", async () => {
    const pendingApproval = {
      id: "apr-1",
      sessionId: "lead-1",
      kind: "command" as const,
      state: "pending" as const,
      request: { command: "rm -rf /tmp/test" },
      createdAt: Date.now(),
    };

    // 有效空闲 member（codex）：显示空状态，隐藏 ApprovalDock
    setupRuntimeMocks();
    apiMocks.listApprovals.mockResolvedValue({ items: [pendingApproval] });
    apiMocks.sessionMembers.mockResolvedValue(makeMembers());
    const elValid = await render(<SessionRuntime projectId="p-1" sessionId="lead-1" selectedMember="codex" />);
    expect(elValid.querySelector('[data-testid="member-empty-state"]')).not.toBeNull();
    expect(elValid.querySelector('[data-testid="approval-card"]')).toBeNull();
    await act(async () => root?.unmount());
    container?.remove();

    // 无效 / 过期 member（agy 已有任务）：正常显示对话与 ApprovalDock
    setupRuntimeMocks();
    apiMocks.listApprovals.mockResolvedValue({ items: [pendingApproval] });
    apiMocks.sessionMembers.mockResolvedValue(makeMembers());
    const elInvalid = await render(<SessionRuntime projectId="p-1" sessionId="lead-1" selectedMember="agy" />);
    expect(elInvalid.querySelector('[data-testid="member-empty-state"]')).toBeNull();
    expect(elInvalid.querySelector('[data-testid="approval-card"]')).not.toBeNull();
  });

  it("问题 5：空状态下拖入文件不上传、改不了模型和档位；回到总对话后主理草稿与附件原样还在", async () => {
    setupRuntimeMocks();
    apiMocks.sessionMembers.mockResolvedValue(makeMembers());
    apiMocks.uploadFileAttachment.mockResolvedValueOnce({
      id: "att-lead-1",
      projectId: "p-1",
      relativePath: ".suduo/attachments/att-lead-1.png",
      fileName: "spec.png",
      mediaType: "image/png",
      kind: "image",
      size: 12,
    });

    const el = await render(<SessionRuntime projectId="p-1" sessionId="lead-1" selectedMember={null} />);

    // 先在总对话里写草稿、加附件，并确认模型与档位选择器可见
    expect(el.querySelector('[data-testid="model-chip"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="approval-mode"]')).not.toBeNull();

    const textarea = el.querySelector<HTMLTextAreaElement>('[data-testid="message-input"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(textarea, "主理写了一半的草稿");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const fileInput = el.querySelector<HTMLInputElement>('input[type="file"]')!;
    const leadFile = new File([new Uint8Array([1, 2, 3])], "spec.png", { type: "image/png" });
    Object.defineProperty(fileInput, "files", { value: [leadFile], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(el.querySelector('[data-testid="attachment-chip"][data-attachment-id="att-lead-1"]')).not.toBeNull();

    // 切到空闲成员空状态（不卸载 SessionRuntime，仅变更 selectedMember）
    await act(async () => {
      root?.render(
        <QueryClientProvider client={queryClient!}>
          <TooltipProvider>
            <SessionRuntime projectId="p-1" sessionId="lead-1" selectedMember="codex" />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    expect(el.querySelector('[data-testid="member-empty-state"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="model-chip"]')).toBeNull();
    expect(el.querySelector('[data-testid="approval-mode"]')).toBeNull();
    expect(el.querySelector<HTMLTextAreaElement>('[data-testid="message-input"]')?.disabled).toBe(true);

    // 拖入文件与粘贴文件均不发上传请求
    const droppedFile = new File([new Uint8Array([9, 8, 7])], "drop.png", { type: "image/png" });
    const composerRoot = el.querySelector<HTMLTextAreaElement>('[data-testid="message-input"]')?.closest("div.relative.mx-auto");
    const dropEvent = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(dropEvent, "dataTransfer", { value: { files: [droppedFile], types: ["Files"] } });
    await act(async () => {
      composerRoot?.dispatchEvent(dropEvent);
    });
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvent, "clipboardData", { value: { files: [droppedFile] } });
    await act(async () => {
      el.querySelector<HTMLTextAreaElement>('[data-testid="message-input"]')?.dispatchEvent(pasteEvent);
    });
    expect(apiMocks.uploadFileAttachment).toHaveBeenCalledTimes(1);
    expect(apiMocks.uploadAttachment).not.toHaveBeenCalled();

    // 回到总对话，原来输入框的文字和附件都还在
    await act(async () => {
      root?.render(
        <QueryClientProvider client={queryClient!}>
          <TooltipProvider>
            <SessionRuntime projectId="p-1" sessionId="lead-1" selectedMember={null} />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    expect(el.querySelector('[data-testid="member-empty-state"]')).toBeNull();
    expect(el.querySelector('[data-testid="model-chip"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="approval-mode"]')).not.toBeNull();
    expect(el.querySelector<HTMLTextAreaElement>('[data-testid="message-input"]')?.value).toBe("主理写了一半的草稿");
    expect(el.querySelector('[data-testid="attachment-chip"][data-attachment-id="att-lead-1"]')).not.toBeNull();
  });

  it("DelegatedBar 顶部条在中英文下均显示「回到总对话」并保留列表查询参数", async () => {
    const elZh = await render(<DelegatedBar sessionId="child-1" routeSearch={{ filter: "running", source: "suduo" }} />, "zh-CN");
    const backZh = elZh.querySelector<HTMLAnchorElement>('[data-testid="delegated-back"]');
    expect(backZh?.textContent).toContain("回到总对话");
    expect(backZh?.getAttribute("href")).toBe("/sessions/lead-1?filter=running&source=suduo");

    await act(async () => root?.unmount());
    container?.remove();

    const elEn = await render(<DelegatedBar sessionId="child-1" />, "en");
    expect(elEn.querySelector('[data-testid="delegated-back"]')?.textContent).toContain("Back to main thread");
  });
});

describe("手机端对等修复 F3：验收面板与历史任务行", () => {
  const phoneMatchMedia = ((query: string) => ({
    media: query,
    matches: query === "(max-width: 767px)",
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => true,
  })) as typeof window.matchMedia;

  it("验收面板手机上全屏单栏：「文件 / 差异 / 结论」标签，点文件切到差异，差异用手机差异视图", async () => {
    const original = window.matchMedia;
    window.matchMedia = phoneMatchMedia;
    try {
      apiMocks.delegationChanges.mockResolvedValue({
        files: [
          { path: "src/a.ts", kind: "update", additions: 1, deletions: 1, outOfScope: false, dependency: false, issues: [], diff: "@@ -1 +1 @@\n-old\n+new\n" },
        ],
      });
      await render(<VerdictSheet delegation={makeDelegation({ status: "completed" })} onClose={vi.fn()} />);
      expect(document.querySelector('[data-testid="verdict-phone-tabs"]')).not.toBeNull();
      const file = document.querySelector<HTMLButtonElement>('[data-testid="verdict-file"]');
      expect(file).not.toBeNull();
      await act(async () => file?.click());
      expect(document.querySelector('[data-testid="verdict-tab-diff"]')?.getAttribute("aria-selected")).toBe("true");
      expect(document.querySelector('[data-testid="mobile-diff-view"]')).not.toBeNull();
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="verdict-tab-verdict"]')?.click());
      const confirm = document.querySelector<HTMLButtonElement>('[data-testid="verdict-confirm"]');
      expect(confirm?.closest(".hidden")).toBeNull();
    } finally {
      window.matchMedia = original;
    }
  });

  it("历史任务行手机上状态常显，「打开 / 看改动」放在行下面一排", async () => {
    const original = window.matchMedia;
    window.matchMedia = phoneMatchMedia;
    try {
      const el = await render(<MembersPanel sessionId="lead-1" activeSessionId="lead-1" />);
      const toggle = el.querySelector<HTMLButtonElement>('[data-testid="members-history-toggle"]');
      if (toggle === null) return;
      await act(async () => toggle.click());
      const actions = el.querySelector<HTMLElement>('[data-testid="members-history-actions"]');
      expect(actions).not.toBeNull();
      expect(actions?.className).not.toContain("absolute");
      expect(actions?.className).not.toContain("opacity-0");
    } finally {
      window.matchMedia = original;
    }
  });
});

