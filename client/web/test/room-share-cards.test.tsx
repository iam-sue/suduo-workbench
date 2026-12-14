// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  EventEnvelope,
  JsonValue,
  MyRoomSessionDto,
  RoomSharePreviewDto,
  SessionDto,
  SessionRoundSummaryDto,
} from "@suduo/client-contracts";
import type {
  PublishRoomShareCardResponse,
  RoomDto,
  RoomMessageDto,
  RoomShareCardDto,
  RoomShareCardSummaryDto,
  SessionShareDto,
} from "@suduo/cloud-contracts";
import { act, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { historyPage } from "./fixtures/history-page.js";
import { TooltipProvider } from "@/components/ui/tooltip";

/**
 * 讨论与会话互通 S3c 前端测试：
 * - 会话三个入口的出现条件（主会话 + room_share_cards_v1）；
 * - turnId 对回合序号，以及缺失 turnId 时按时间线先后退回；
 * - 选中文字后的「分享到讨论」「引用到输入框」以及跨消息提示；
 * - 分享对话框（默认讨论、话题选择、附言、带执行过程重取预览、疑似密钥提示与「仍然发布」、
 *   超限报错、clientId 重试复用、发布成功提示与跳转链接）；
 * - 讨论里的分享卡片（摘要、展开取全文、撤回确认与撤回后展示、主消息流与话题均显示）。
 */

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
  listSessionRounds: vi.fn(),
  listRoomMessages: vi.fn(),
  previewRoomShare: vi.fn(),
  publishRoomShare: vi.fn(),
  getRoomShareCard: vi.fn(),
  retractRoomShareCard: vi.fn(),
  listAgents: vi.fn(),
  listRoomSessionShares: vi.fn(),
  listRoomMembers: vi.fn(),
  listRoomShares: vi.fn(),
  listShareRequests: vi.fn(),
  listMyRoomSessions: vi.fn(),
  requestAgentShare: vi.fn(),
  mentionSessionTarget: vi.fn(),
  createRequirementsSession: vi.fn(),
  createRequirementsProjectSession: vi.fn(),
  requirementsSettings: vi.fn(),
  testRequirementsSettings: vi.fn(),
}));

const cacheMocks = vi.hoisted(() => ({
  loadEventCache: vi.fn(),
  saveEventCache: vi.fn(),
}));

const toastMocks = vi.hoisted(() => ({
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
  }),
}));

vi.mock("../src/api/client.js", () => ({
  api: apiMocks,
  getInflightCount: () => 0,
  subscribeInflight: () => () => undefined,
  ApiClientError: class ApiClientError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  },
}));
vi.mock("../src/event-projection/cache.js", () => cacheMocks);
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => <a {...(rest as object)}>{children}</a>,
  useNavigate: () => vi.fn(),
}));
vi.mock("sonner", () => ({
  toast: toastMocks.toast,
  Toaster: () => null,
}));

import { ApiClientError } from "../src/api/client.js";
import { SessionRuntime } from "../src/app/SessionRuntime.js";
import { projectEvents } from "../src/event-projection/reducer.js";
import { MessageItem } from "../src/features/rooms/components/MessageItem.js";
import {
  ShareContentToRoomDialog,
  ShareRoundsPickerDialog,
} from "../src/features/sessions/ShareContentToRoomDialog.js";
import {
  buildTimelineRoundIndex,
  formatSessionQuote,
  formatShareCardSource,
  recentThreadCandidates,
} from "../src/features/sessions/room-share-card.js";
import { ConversationStream } from "../src/features/sessions/stream/ConversationStream.js";
import { applyLocalePreference } from "../src/i18n/locale.js";
import { messagesFor } from "../src/i18n/messages/index.js";
import { agent as makeAgent, member as makeMember, ME, share as makeAgentShare, signedInSettings, WANG, ZHANG } from "./fixtures/rooms.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof Range !== "undefined" && typeof Range.prototype.getBoundingClientRect !== "function") {
  Range.prototype.getBoundingClientRect = () =>
    ({ top: 120, bottom: 140, left: 100, right: 200, width: 100, height: 20, x: 100, y: 120, toJSON: () => ({}) }) as DOMRect;
}
if (typeof Element !== "undefined") {
  if (typeof Element.prototype.scrollIntoView !== "function") {
    Element.prototype.scrollIntoView = () => undefined;
  }
  if (typeof Element.prototype.hasPointerCapture !== "function") {
    Element.prototype.hasPointerCapture = () => false;
  }
  if (typeof Element.prototype.releasePointerCapture !== "function") {
    Element.prototype.releasePointerCapture = () => undefined;
  }
}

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
    title: "导出性能排查",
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
    lastSeq: 10,
    archivedAt: null,
    createdBy: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    memberCount: 3,
    viewer: { joined: true, lastReadSeq: 10, unreadCount: 0, mentionCount: 0 },
    lastMessage: null,
    ...patch,
  };
}

function makeMessage(patch: Partial<RoomMessageDto> = {}): RoomMessageDto {
  return {
    id: "msg-1",
    roomId: "room-default",
    seq: 1,
    clientId: null,
    authorKind: "user",
    author: { id: "u-chen", displayName: "陈思远" },
    agent: null,
    sessionShare: null,
    shareCard: null,
    body: "大家看下这个排查结论",
    mentions: [],
    threadRootId: null,
    files: [],
    thread: null,
    runs: [],
    createdAt: "2026-12-02T03:05:00.000Z",
    ...patch,
  };
}

function makeShareCardSummary(patch: Partial<RoomShareCardSummaryDto> = {}): RoomShareCardSummaryDto {
  return {
    id: "card-1",
    kind: "rounds",
    title: "导出性能排查 · 第 2–3 轮",
    sessionLabel: "导出性能排查",
    agentKind: "codex",
    roundFrom: 2,
    roundTo: 3,
    summary: "问：为什么导出慢？\n答：慢在逐行查询订单明细……",
    publishedBy: { id: "u-chen", displayName: "陈思远" },
    retractedAt: null,
    retractedBy: null,
    ...patch,
  };
}

function makeShareCardDetail(patch: Partial<RoomShareCardDto> = {}): RoomShareCardDto {
  return {
    ...makeShareCardSummary(),
    roomId: "room-default",
    messageId: "msg-1",
    sizeBytes: 512,
    publishedAt: "2026-12-02T03:05:00.000Z",
    content: {
      rounds: [
        {
          userText: "为什么导出慢？",
          answer: "慢在逐行查询订单明细，改为批量查询后耗时下降 90%。",
          files: ["src/export/order-export.ts"],
          commands: [{ command: "pnpm test export", exitCode: 0 }],
          startedAt: 1_700_000_001_000,
        },
      ],
    },
    ...patch,
  };
}

function makePreview(patch: Partial<RoomSharePreviewDto> = {}): RoomSharePreviewDto {
  return {
    card: {
      kind: "rounds",
      title: "导出性能排查 · 第 2 轮",
      content: {
        rounds: [
          {
            userText: "为什么导出慢？",
            answer: "慢在逐行查询订单明细。",
            files: [],
            commands: [],
            startedAt: 1_700_000_001_000,
          },
        ],
      },
      sessionLabel: "导出性能排查",
      agentKind: "claude-code",
      roundFrom: 2,
      roundTo: 2,
    },
    sizeBytes: 320,
    limitBytes: 1_572_864,
    secretHits: [],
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

const TWO_TURN_EVENTS: EventEnvelope<string, JsonValue>[] = [
  envelope(1, "message.submitted", { clientTurnId: "c1", content: [{ type: "text", text: "第一轮用户提问" }] }),
  envelope(2, "turn.started", {}, "T1"),
  envelope(3, "item.completed", { item: { id: "u1", type: "userMessage", clientId: "c1" } }, "T1"),
  envelope(4, "item.completed", { item: { id: "a1", type: "agentMessage", text: "第一轮回答结论非常清晰" } }, "T1"),
  envelope(5, "turn.completed", {}, "T1"),
  envelope(6, "message.submitted", { clientTurnId: "c2", content: [{ type: "text", text: "第二轮追问详情" }] }),
  envelope(7, "turn.started", {}, "T2"),
  envelope(8, "item.completed", { item: { id: "u2", type: "userMessage", clientId: "c2" } }, "T2"),
  envelope(9, "item.completed", { item: { id: "a2", type: "agentMessage", text: "第二轮给出最终修复方案" } }, "T2"),
  envelope(10, "turn.completed", {}, "T2"),
];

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

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let lastQueryClient: QueryClient | null = null;

async function render(element: ReactElement): Promise<HTMLDivElement> {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  lastQueryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root?.render(
      <QueryClientProvider client={lastQueryClient!}>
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

async function selectRange(startNode: Node, startOffset: number, endNode: Node, endOffset: number): Promise<void> {
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  const selection = window.getSelection();
  if (selection === null) throw new Error("window.getSelection unavailable");
  selection.removeAllRanges();
  selection.addRange(range);
  await act(async () => {
    document.dispatchEvent(new Event("selectionchange"));
  });
}

function firstTextNode(element: Element): Text {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node !== null) {
    if ((node.textContent ?? "").trim() !== "") return node as Text;
    node = walker.nextNode();
  }
  throw new Error(`No text node in ${element.outerHTML}`);
}

async function typeTextarea(element: HTMLTextAreaElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

beforeEach(() => {
  applyLocalePreference("zh-CN");
  window.localStorage.clear();
  MockEventSource.instances = [];
  cacheMocks.loadEventCache.mockReturnValue(TWO_TURN_EVENTS);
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
    lead: {
      sessionId: "s1",
      title: "导出性能排查",
      agentId: "claude-code",
      agentName: "Claude Code",
      model: null,
      workMode: "solo",
      running: false,
      pendingApprovals: 0,
      activity: null,
      contextUsage: null,
    },
    workers: [],
    delegationCount: 0,
  });
  apiMocks.trialOfSession.mockResolvedValue({ trialId: null });
  apiMocks.listProjectRooms.mockResolvedValue({ items: [makeRoom()] });
  apiMocks.listSessionRoomShares.mockResolvedValue({ items: [] });
  apiMocks.listSessionRounds.mockResolvedValue({
    items: [
      { index: 1, turnId: "T1", userText: "第一轮用户提问", status: "completed", startedAt: 1_700_000_001_000 },
      { index: 2, turnId: "T2", userText: "第二轮追问详情", status: "completed", startedAt: 1_700_000_006_000 },
    ],
  });
  apiMocks.listRoomMessages.mockResolvedValue({ items: [], hasMoreBefore: false, hasMoreAfter: false, lastSeq: 0 });
  apiMocks.previewRoomShare.mockResolvedValue(makePreview());
  apiMocks.publishRoomShare.mockResolvedValue({
    message: makeMessage({ id: "msg-new", threadRootId: null, shareCard: makeShareCardSummary() }),
    card: makeShareCardDetail({ messageId: "msg-new" }),
  } satisfies PublishRoomShareCardResponse);
  apiMocks.getRoomShareCard.mockResolvedValue(makeShareCardDetail());
  apiMocks.retractRoomShareCard.mockResolvedValue(
    makeShareCardDetail({
      summary: "",
      content: null,
      retractedAt: "2026-12-02T03:20:00.000Z",
      retractedBy: { id: "u-wang", displayName: "小王" },
    }),
  );
  apiMocks.listAgents.mockResolvedValue({ items: [] });
  apiMocks.listRoomSessionShares.mockResolvedValue({ items: [] });
  apiMocks.listRoomMembers.mockResolvedValue({ items: [] });
  apiMocks.listRoomShares.mockResolvedValue({ items: [] });
  apiMocks.listShareRequests.mockResolvedValue({ items: [] });
  apiMocks.listMyRoomSessions.mockResolvedValue({ items: [] });
  apiMocks.requestAgentShare.mockResolvedValue({});
  apiMocks.mentionSessionTarget.mockReset();
  apiMocks.createRequirementsSession.mockReset();
  apiMocks.createRequirementsProjectSession.mockReset();
  apiMocks.requirementsSettings.mockResolvedValue(signedInSettings);
  apiMocks.testRequirementsSettings.mockResolvedValue({
    baseUrl: signedInSettings.baseUrl,
    reachable: true,
    message: "",
    version: "0.18.0",
    features: ["session_shares_v1", "room_share_cards_v1"],
  });
  vi.stubGlobal("EventSource", MockEventSource);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }));
});

afterEach(async () => {
  window.getSelection()?.removeAllRanges();
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  lastQueryClient = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("1. 入口出现条件（主会话 + room_share_cards_v1）", () => {
  it("需求主会话 + 功能标志开启：会话头菜单、回答底栏分享、选中浮层全部出现", async () => {
    await render(<SessionRuntime projectId="p1" sessionId="s1" roomShareCardsEnabled={true} />);
    await settle();

    // 会话头「共享到…」菜单里有「分享回合到讨论…」
    const trigger = document.querySelector<HTMLElement>('[data-testid="share-session"]');
    expect(trigger).not.toBeNull();
    await openDropdown(trigger!);
    expect(document.querySelector('[data-testid="share-rounds-to-room"]')?.textContent).toBe("分享回合到讨论…");

    // 回答底栏有「分享到讨论」
    const turnShareButtons = document.querySelectorAll('[data-testid="turn-share-to-room"]');
    expect(turnShareButtons.length).toBe(2);

    // 选中文字时出现浮层
    const assistant = document.querySelector('[data-testid="assistant-text"]')!;
    const textNode = firstTextNode(assistant);
    await selectRange(textNode, 0, textNode, 4);
    expect(document.querySelector('[data-testid="selection-toolbar"]')).not.toBeNull();
  });

  it("项目主会话 + 功能标志开启：三个入口也全部出现", async () => {
    apiMocks.getSessionContext.mockResolvedValue(PROJECT_CONTEXT);
    await render(<SessionRuntime projectId="p1" sessionId="s1" roomShareCardsEnabled={true} />);
    await settle();

    const trigger = document.querySelector<HTMLElement>('[data-testid="share-session"]');
    expect(trigger).not.toBeNull();
    await openDropdown(trigger!);
    expect(document.querySelector('[data-testid="share-rounds-to-room"]')).not.toBeNull();
    expect(document.querySelectorAll('[data-testid="turn-share-to-room"]').length).toBe(2);
  });

  it("功能标志关闭：三个入口都不出现", async () => {
    apiMocks.getSessionContext.mockResolvedValue(PROJECT_CONTEXT);
    await render(<SessionRuntime projectId="p1" sessionId="s1" roomShareCardsEnabled={false} />);
    await settle();

    expect(document.querySelector('[data-testid="share-session"]')).toBeNull();
    expect(document.querySelector('[data-testid="turn-share-to-room"]')).toBeNull();

    const assistant = document.querySelector('[data-testid="assistant-text"]')!;
    const textNode = firstTextNode(assistant);
    await selectRange(textNode, 0, textNode, 4);
    expect(document.querySelector('[data-testid="selection-toolbar"]')).toBeNull();
  });

  it("子会话、评审、试做、房间任务、已归档会话：即使功能标志开启，三个入口都不出现", async () => {
    for (const patch of [
      { relation: "delegate" as const },
      { relation: "review" as const },
      { relation: "trial" as const },
      { kind: "room_task" as const },
      { state: "archived" as const },
    ]) {
      apiMocks.getSession.mockResolvedValue(makeSession(patch));
      await render(<SessionRuntime projectId="p1" sessionId="s1" roomShareCardsEnabled={true} />);
      await settle();

      const trigger = document.querySelector<HTMLElement>('[data-testid="share-session"]');
      if (trigger !== null) await openDropdown(trigger);
      expect(document.querySelector('[data-testid="share-rounds-to-room"]')).toBeNull();
      expect(document.querySelector('[data-testid="turn-share-to-room"]')).toBeNull();

      const assistant = document.querySelector('[data-testid="assistant-text"]');
      if (assistant !== null) {
        const textNode = firstTextNode(assistant);
        await selectRange(textNode, 0, textNode, 4);
        expect(document.querySelector('[data-testid="selection-toolbar"]')).toBeNull();
      }

      window.getSelection()?.removeAllRanges();
      await act(async () => root?.unmount());
      container?.remove();
      document.body.innerHTML = "";
    }
  });
});

describe("2. turnId 对回合序号与退回算法", () => {
  it("优先用 listSessionRounds 里的 turnId 对上服务端回合序号（即使与时间线下标不同）", () => {
    const projection = projectEvents(TWO_TURN_EVENTS);
    // 模拟历史截断：时间线只剩 T1、T2，而服务端回合编号是 4 和 5。
    const rounds: SessionRoundSummaryDto[] = [
      { index: 4, turnId: "T1", userText: "第一轮用户提问", status: "completed", startedAt: 1 },
      { index: 5, turnId: "T2", userText: "第二轮追问详情", status: "completed", startedAt: 2 },
    ];
    const mapped = buildTimelineRoundIndex(projection.timeline, rounds);
    const turns = projection.timeline.filter((entry) => entry.kind === "turn");
    const users = projection.timeline.filter((entry) => entry.kind === "user");

    expect(mapped.byTurnEntryId.get(turns[0]!.turn.id)).toBe(4);
    expect(mapped.byTurnEntryId.get(turns[1]!.turn.id)).toBe(5);
    expect(mapped.byUserMessageId.get(users[0]!.message.id)).toBe(4);
    expect(mapped.byUserMessageId.get(users[1]!.message.id)).toBe(5);
  });

  it("老本机服务没有 turnId 或对不上时，退回按时间线上回合出现的先后（1, 2…）算", () => {
    const projection = projectEvents(TWO_TURN_EVENTS);
    const legacyRounds: SessionRoundSummaryDto[] = [
      { index: 10, userText: "没有 turnId", status: "completed", startedAt: 1 },
      { index: 11, turnId: "UNRELATED", userText: "对不上", status: "completed", startedAt: 2 },
    ];
    const mapped = buildTimelineRoundIndex(projection.timeline, legacyRounds);
    const turns = projection.timeline.filter((entry) => entry.kind === "turn");
    const users = projection.timeline.filter((entry) => entry.kind === "user");

    expect(mapped.byTurnEntryId.get(turns[0]!.turn.id)).toBe(1);
    expect(mapped.byTurnEntryId.get(turns[1]!.turn.id)).toBe(2);
    expect(mapped.byUserMessageId.get(users[0]!.message.id)).toBe(1);
    expect(mapped.byUserMessageId.get(users[1]!.message.id)).toBe(2);
  });
});

describe("3. 选中文字的「分享到讨论」「引用到输入框」与跨消息提示", () => {
  it("在 Agent 回答和用户消息里选中文字：弹出两按钮，回传正确 role 与 roundIndex，跨消息提示「只能在一条消息里选」", async () => {
    const projection = projectEvents(TWO_TURN_EVENTS);
    const onShareExcerpt = vi.fn();
    const onQuoteToInput = vi.fn();
    const rounds: SessionRoundSummaryDto[] = [
      { index: 3, turnId: "T1", userText: "第一轮用户提问", status: "completed", startedAt: 1 },
      { index: 4, turnId: "T2", userText: "第二轮追问详情", status: "completed", startedAt: 2 },
    ];

    await render(
      <ConversationStream
        timeline={projection.timeline}
        rounds={rounds}
        historyLoading={false}
        now={Date.now()}
        actions={{ onShareExcerpt, onQuoteToInput }}
        empty={null}
      />,
    );

    // 1. 选中第二轮 Agent 回答中的一段，点「分享到讨论」
    const assistantBlocks = [...document.querySelectorAll('[data-testid="assistant-text"]')];
    const secondAnswerText = firstTextNode(assistantBlocks[1]!);
    await selectRange(secondAnswerText, 0, secondAnswerText, 6);

    const shareBtn = document.querySelector<HTMLButtonElement>('[data-testid="selection-toolbar-action"][data-action-id="share-to-room"]');
    const quoteBtn = document.querySelector<HTMLButtonElement>('[data-testid="selection-toolbar-action"][data-action-id="quote-to-input"]');
    expect(shareBtn?.textContent).toBe("分享到讨论");
    expect(quoteBtn?.textContent).toBe("引用到输入框");

    await act(async () => shareBtn!.click());
    expect(onShareExcerpt).toHaveBeenCalledWith({
      roundIndex: 4,
      role: "agent",
      text: secondAnswerText.data.slice(0, 6),
    });

    // 2. 选中第一轮用户消息中的一段，点「引用到输入框」
    const userMessages = [...document.querySelectorAll('[data-testid="user-message"]')];
    const firstUserText = firstTextNode(userMessages[0]!.querySelector("[data-session-selectable]")!);
    await selectRange(firstUserText, 0, firstUserText, 5);
    const quoteBtn2 = document.querySelector<HTMLButtonElement>('[data-testid="selection-toolbar-action"][data-action-id="quote-to-input"]');
    await act(async () => quoteBtn2!.click());
    expect(onQuoteToInput).toHaveBeenCalledWith(firstUserText.data.slice(0, 5), 3);

    // 3. 跨消息选区（从第一条用户消息拖到第一条 Agent 回答）：不出按钮，只显示提示
    const firstAnswerText = firstTextNode(assistantBlocks[0]!);
    await selectRange(firstUserText, 0, firstAnswerText, 4);
    expect(document.querySelector('[data-testid="selection-toolbar-action"]')).toBeNull();
    expect(document.querySelector('[data-testid="selection-toolbar-notice"]')?.textContent).toBe("只能在一条消息里选");
  });

  it("在 SessionRuntime 中点击「引用到输入框」会把格式化引用块追加到当前输入框末尾", async () => {
    expect(formatSessionQuote("第一行\n第二行", 2)).toBe("> 第一行\n> 第二行\n> —— 第 2 轮\n\n");

    await render(<SessionRuntime projectId="p1" sessionId="s1" roomShareCardsEnabled={true} />);
    await settle();

    // 输入框里先有一段已有文字
    const textarea = document.querySelector<HTMLTextAreaElement>('textarea[data-testid="composer-input"], textarea');
    expect(textarea).not.toBeNull();
    await typeTextarea(textarea!, "请再核对下");

    const assistantBlocks = [...document.querySelectorAll('[data-testid="assistant-text"]')];
    const secondAnswerText = firstTextNode(assistantBlocks[1]!);
    await selectRange(secondAnswerText, 0, secondAnswerText, 5);
    const quoteBtn = document.querySelector<HTMLButtonElement>('[data-testid="selection-toolbar-action"][data-action-id="quote-to-input"]');
    await act(async () => quoteBtn!.click());
    await settle();

    expect(textarea!.value).toContain("请再核对下");
    expect(textarea!.value).toContain(`> ${secondAnswerText.data.slice(0, 5)}`);
    expect(textarea!.value).toContain("> —— 第 2 轮");
  });
});

describe("4. 分享对话框：默认讨论、话题、带执行过程、疑似密钥、clientId 复用与跳转链接", () => {
  const defaultRoom = makeRoom({ id: "room-default", kind: "project_default", name: "订单中心" });
  const reqRoom = makeRoom({
    id: "room-req-88",
    kind: "requirement",
    name: "REQ-88 导出讨论",
    requirement: { id: "req-1", number: 88, title: "导出接口" },
  });

  it("默认选中需求讨论；切换「带执行过程」重取预览；疑似密钥显示警告且按钮变为「仍然发布」；失败重试复用同一个 clientId；成功后弹带跳转链接提示", async () => {
    const messages = Array.from({ length: 12 }, (_, index) =>
      makeMessage({ id: `m-${String(index + 1)}`, seq: index + 1, body: `顶层话题 ${String(index + 1)}` }),
    );
    expect(recentThreadCandidates(messages, 10).map((m) => m.id)).toEqual([
      "m-12", "m-11", "m-10", "m-9", "m-8", "m-7", "m-6", "m-5", "m-4", "m-3",
    ]);
    apiMocks.listRoomMessages.mockResolvedValue({ items: messages, hasMoreBefore: false, hasMoreAfter: false, lastSeq: 12 });

    apiMocks.previewRoomShare
      .mockResolvedValueOnce(makePreview())
      .mockResolvedValueOnce(
        makePreview({
          card: {
            ...makePreview().card,
            content: {
              rounds: [
                {
                  userText: "为什么导出慢？",
                  answer: "慢在逐行查询。",
                  files: ["src/export.ts"],
                  commands: [{ command: "pnpm test", exitCode: 0 }],
                  startedAt: 1,
                },
              ],
            },
          },
          secretHits: [{ field: "content.rounds[0].commands[0].command", kind: "api_key", excerpt: "sk-***999" }],
        }),
      );

    apiMocks.publishRoomShare
      .mockRejectedValueOnce(new ApiClientError(503, "UPSTREAM_UNAVAILABLE", "服务暂时不可用"))
      .mockResolvedValueOnce({
        message: makeMessage({ id: "msg-published", roomId: "room-req-88", threadRootId: null }),
        card: makeShareCardDetail({ messageId: "msg-published", roomId: "room-req-88" }),
      } satisfies PublishRoomShareCardResponse);

    const onClose = vi.fn();
    const onNavigate = vi.fn();
    await render(
      <ShareContentToRoomDialog
        session={makeSession()}
        rooms={[defaultRoom, reqRoom]}
        remoteProjectId="rp-1"
        requirementId="req-1"
        target={{ kind: "message", roundIndex: 2 }}
        onClose={onClose}
        onNavigate={onNavigate}
      />,
    );
    await settle();

    // 默认选中需求讨论
    expect(document.querySelector('[data-testid="share-card-room-select"]')?.getAttribute("data-room-id")).toBe("room-req-88");
    // 打开时已以 withProcess=false 调一次预览
    expect(apiMocks.previewRoomShare).toHaveBeenCalledTimes(1);
    expect(apiMocks.previewRoomShare).toHaveBeenNthCalledWith(1, "s1", { kind: "message", roundIndex: 2, withProcess: false });
    expect(document.querySelector('[data-testid="share-card-publish"]')?.textContent).toContain("发布");
    expect(document.querySelector('[data-testid="share-card-secrets"]')).toBeNull();

    // 填写附言并打开「带执行过程」开关
    const bodyInput = document.querySelector<HTMLTextAreaElement>('[data-testid="share-card-body"]')!;
    await typeTextarea(bodyInput, "大家看下这轮排查");
    const processSwitch = document.querySelector<HTMLButtonElement>('[data-testid="share-card-with-process"]')!;
    await act(async () => processSwitch.click());
    await settle();

    // 重取预览 withProcess=true，并出现疑似密钥提示与「仍然发布」
    expect(apiMocks.previewRoomShare).toHaveBeenCalledTimes(2);
    expect(apiMocks.previewRoomShare).toHaveBeenNthCalledWith(2, "s1", { kind: "message", roundIndex: 2, withProcess: true });
    expect(document.querySelector('[data-testid="share-card-secrets"]')?.textContent).toContain("sk-***999");
    const publishBtn = document.querySelector<HTMLButtonElement>('[data-testid="share-card-publish"]')!;
    expect(publishBtn.textContent).toContain("仍然发布");

    // 第一次发布失败，第二次重试必须复用同一个 clientId
    await act(async () => publishBtn.click());
    await settle();
    expect(apiMocks.publishRoomShare).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => publishBtn.click());
    await settle();
    expect(apiMocks.publishRoomShare).toHaveBeenCalledTimes(2);

    const [, firstPayload] = apiMocks.publishRoomShare.mock.calls[0]!;
    const [, secondPayload] = apiMocks.publishRoomShare.mock.calls[1]!;
    expect(firstPayload.clientId).toBeTruthy();
    expect(secondPayload.clientId).toBe(firstPayload.clientId);
    expect(secondPayload.roomId).toBe("room-req-88");
    expect(secondPayload.body).toBe("大家看下这轮排查");
    expect(onClose).toHaveBeenCalledTimes(1);

    // 成功提示包含讨论名与跳转链接
    expect(toastMocks.toast.success).toHaveBeenCalledTimes(1);
    const toastElement = toastMocks.toast.success.mock.calls[0]![0] as ReactElement;
    const toastHost = await render(toastElement);
    expect(toastHost.textContent).toContain("已分享到讨论「REQ-88 导出讨论」");
    const link = toastHost.querySelector<HTMLAnchorElement>('[data-testid="room-share-published-link"]');
    expect(link?.getAttribute("href")).toBe("/p/rp-1/rooms/room-req-88?thread=msg-published");
    await act(async () => link!.click());
    expect(onNavigate).toHaveBeenCalledWith("/p/rp-1/rooms/room-req-88?thread=msg-published");
  });

  it("excerpt 模式不显示「带执行过程」开关；preview 返回 400 超限时直接显示报错并禁用发布", async () => {
    apiMocks.previewRoomShare.mockRejectedValueOnce(new ApiClientError(400, "VALIDATION_ERROR", "内容超过 1536 KB 上限"));
    await render(
      <ShareContentToRoomDialog
        session={makeSession()}
        rooms={[defaultRoom]}
        remoteProjectId="rp-1"
        target={{ kind: "excerpt", roundIndex: 1, role: "agent", text: "选中摘录" }}
        onClose={vi.fn()}
      />,
    );
    await settle();

    expect(document.querySelector('[data-testid="share-card-with-process"]')).toBeNull();
    expect(document.body.textContent).toContain("内容超过 1536 KB 上限");
    expect(document.querySelector<HTMLButtonElement>('[data-testid="share-card-publish"]')?.disabled).toBe(true);
  });

  it("选回合对话框默认勾选已完成回合，取消一轮后确认只传递保留的回合", async () => {
    const onConfirm = vi.fn();
    await render(<ShareRoundsPickerDialog sessionId="s1" onClose={vi.fn()} onConfirm={onConfirm} />);
    await settle();

    const boxes = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="share-rounds-item"]')];
    expect(boxes.length).toBe(2);
    await act(async () => boxes[0]!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="share-rounds-next"]')!.click());

    expect(onConfirm).toHaveBeenCalledWith([2]);
  });

  it("选择已有话题发布时携带 threadRootId，成功提示链接指向该话题", async () => {
    apiMocks.listRoomMessages.mockResolvedValueOnce({
      items: [makeMessage({ id: "root-topic-9", seq: 9, body: "关于导出性能的话题" })],
      hasMoreBefore: false,
      hasMoreAfter: false,
      lastSeq: 9,
    });
    apiMocks.publishRoomShare.mockResolvedValueOnce({
      message: makeMessage({ id: "reply-10", roomId: "room-default", threadRootId: "root-topic-9" }),
      card: makeShareCardDetail({ messageId: "reply-10", roomId: "room-default" }),
    } satisfies PublishRoomShareCardResponse);

    await render(
      <ShareContentToRoomDialog
        session={makeSession()}
        rooms={[defaultRoom]}
        remoteProjectId="rp-1"
        target={{ kind: "rounds", rounds: [1, 2] }}
        onClose={vi.fn()}
      />,
    );
    await settle();

    // 打开话题下拉框，选中 root-topic-9
    const threadTrigger = document.querySelector<HTMLElement>('[data-testid="share-card-thread-select"]')!;
    await openDropdown(threadTrigger);
    const topicOption = document.querySelector<HTMLElement>('[data-testid="share-card-thread-option"][data-thread-id="root-topic-9"]')!;
    await act(async () => topicOption.click());
    await settle();

    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="share-card-publish"]')!.click());
    await settle();

    expect(apiMocks.publishRoomShare).toHaveBeenCalledTimes(1);
    const [, payload] = apiMocks.publishRoomShare.mock.calls[0]!;
    expect(payload.threadRootId).toBe("root-topic-9");
    const toastElement = toastMocks.toast.success.mock.calls[0]![0] as ReactElement;
    const toastHost = await render(toastElement);
    expect(toastHost.querySelector<HTMLAnchorElement>('[data-testid="room-share-published-link"]')?.getAttribute("href")).toBe(
      "/p/rp-1/rooms/room-default?thread=root-topic-9",
    );
  });

  it("附言打 @ 出现当前讨论的候选（人 / Agent / 会话 / 我的会话），选中插入并在发布时带上 mentions", async () => {
    const wangAgent = makeAgent({ id: "agent-wang", owner: WANG, kind: "codex", online: true });
    const sharedSession: SessionShareDto = {
      id: "ss-req-1",
      roomId: "room-req-88",
      owner: WANG,
      agent: wangAgent,
      name: "导出排查会话",
      requirement: { id: "req-1", number: 88 },
      listed: true,
      startedAt: "2026-12-01T08:00:00.000Z",
      expiresAt: null,
      closedAt: null,
      closedReason: null,
    };
    const mySess: MyRoomSessionDto = {
      sessionId: "my-sess-1",
      title: "本地联调会话",
      agentId: "claude-code",
      state: "active",
      archived: false,
      lastActivityAt: 1_700_000_000_000,
      requirement: null,
      share: null,
    };
    apiMocks.listRoomMembers.mockImplementation(async (roomId: string) =>
      roomId === "room-req-88" ? { items: [makeMember(ME), makeMember(WANG)] } : { items: [makeMember(ME), makeMember(ZHANG)] },
    );
    apiMocks.listAgents.mockResolvedValue({ items: [wangAgent] });
    apiMocks.listRoomShares.mockImplementation(async (roomId: string) =>
      roomId === "room-req-88" ? { items: [makeAgentShare({ roomId: "room-req-88", agent: wangAgent })] } : { items: [] },
    );
    apiMocks.listRoomSessionShares.mockImplementation(async (roomId: string) =>
      roomId === "room-req-88" ? { items: [sharedSession] } : { items: [] },
    );
    apiMocks.listMyRoomSessions.mockImplementation(async (roomId: string) =>
      roomId === "room-req-88" ? { items: [mySess] } : { items: [] },
    );
    apiMocks.mentionSessionTarget.mockResolvedValueOnce({
      shareId: "ss-unlisted-99",
      share: { ...sharedSession, id: "ss-unlisted-99", owner: ME, name: "本地联调会话", listed: false },
      created: true,
    });

    await render(
      <ShareContentToRoomDialog
        session={makeSession()}
        rooms={[defaultRoom, reqRoom]}
        remoteProjectId="rp-1"
        requirementId="req-1"
        target={{ kind: "message", roundIndex: 2 }}
        onClose={vi.fn()}
      />,
    );
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }

    const bodyInput = document.querySelector<HTMLTextAreaElement>('[data-testid="share-card-body"]')!;
    // 确认不再提示「纯文字」
    expect(bodyInput.placeholder).not.toContain("纯文字");

    // 1) 打 @ 弹出四组候选：人（小王 + 所有人）、Agent（小王的 Codex）、会话（导出排查会话）、我的会话（本地联调会话 + 新会话）
    await typeTextarea(bodyInput, "@");
    await settle();
    const picker = document.querySelector('[data-testid="mention-picker"]');
    expect(picker).not.toBeNull();
    const groups = [...document.querySelectorAll('[data-testid="mention-group"]')].map((el) => el.getAttribute("data-group"));
    expect(groups).toEqual(["people", "agents", "sessions", "my_sessions"]);

    // 选中真人「小王」
    const userOpt = document.querySelector<HTMLElement>('[data-testid="mention-option"][data-kind="user"]')!;
    expect(userOpt.textContent).toContain("小王");
    await act(async () => {
      userOpt.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    });
    expect(bodyInput.value).toBe("@小王 ");

    // 2) 再打 @ 选中已共享的会话「导出排查会话」
    await typeTextarea(bodyInput, "@小王 @");
    await settle();
    const sessionOpt = document.querySelector<HTMLElement>('[data-testid="mention-option"][data-kind="session"]')!;
    await act(async () => {
      sessionOpt.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    });
    expect(bodyInput.value).toBe("@小王 @导出排查会话 ");

    // 3) 再打 @ 选中「我的会话」→ 调 mentionSessionTarget 后插入
    await typeTextarea(bodyInput, "@小王 @导出排查会话 @");
    await settle();
    const mySessionOpt = document.querySelector<HTMLElement>(
      '[data-testid="mention-option"][data-kind="my_session"][data-availability="available"]',
    )!;
    await act(async () => {
      mySessionOpt.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    expect(apiMocks.mentionSessionTarget).toHaveBeenCalledWith("room-req-88", "my-sess-1");
    expect(bodyInput.value).toBe("@小王 @导出排查会话 @本地联调会话 ");

    // 4) 再补充说明并发布，应带上 3 个 mentions
    await typeTextarea(bodyInput, "@小王 @导出排查会话 @本地联调会话 帮忙看下");
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="share-card-publish"]')!.click());
    await settle();

    expect(apiMocks.publishRoomShare).toHaveBeenCalledTimes(1);
    const [, payload] = apiMocks.publishRoomShare.mock.calls[0]!;
    expect(payload.roomId).toBe("room-req-88");
    expect(payload.body).toBe("@小王 @导出排查会话 @本地联调会话 帮忙看下");
    expect(payload.mentions).toEqual([
      { kind: "user", id: WANG.id },
      { kind: "session", id: "ss-req-1" },
      { kind: "session", id: "ss-unlisted-99" },
    ]);
  });

  it("切换讨论时按新讨论取候选，并清掉已选的 @（不会把旧讨论的 mentions 发给新讨论）", async () => {
    apiMocks.listRoomMembers.mockImplementation(async (roomId: string) =>
      roomId === "room-req-88" ? { items: [makeMember(ME), makeMember(WANG)] } : { items: [makeMember(ME), makeMember(ZHANG)] },
    );

    await render(
      <ShareContentToRoomDialog
        session={makeSession()}
        rooms={[defaultRoom, reqRoom]}
        remoteProjectId="rp-1"
        requirementId="req-1"
        target={{ kind: "message", roundIndex: 2 }}
        onClose={vi.fn()}
      />,
    );
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }

    // 在需求讨论（room-req-88）里选中 @小王
    const bodyInput = document.querySelector<HTMLTextAreaElement>('[data-testid="share-card-body"]')!;
    await typeTextarea(bodyInput, "@");
    await settle();
    const wangOpt = document.querySelector<HTMLElement>('[data-testid="mention-option"][data-kind="user"]')!;
    expect(wangOpt.textContent).toContain("小王");
    await act(async () => {
      wangOpt.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    });
    expect(bodyInput.value).toBe("@小王 ");

    // 切换到项目默认讨论（room-default）
    const roomTrigger = document.querySelector<HTMLElement>('[data-testid="share-card-room-select"]')!;
    await openDropdown(roomTrigger);
    const defaultRoomOpt = document.querySelector<HTMLElement>(
      '[data-testid="share-card-room-option"][data-room-id="room-default"]',
    )!;
    await act(async () => defaultRoomOpt.click());
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }

    // 切讨论后直接发布：已选的 @ 已被清掉，不带旧讨论的 mentions
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="share-card-publish"]')!.click());
    await settle();
    expect(apiMocks.publishRoomShare).toHaveBeenCalledTimes(1);
    const [, firstPayload] = apiMocks.publishRoomShare.mock.calls[0]!;
    expect(firstPayload.roomId).toBe("room-default");
    expect(firstPayload.mentions).toBeUndefined();

    // 在新讨论里打 @：候选应来自新讨论（小张，而非小王）
    await typeTextarea(bodyInput, "@");
    await settle();
    const zhangOpt = document.querySelector<HTMLElement>('[data-testid="mention-option"][data-kind="user"]')!;
    expect(zhangOpt.textContent).toContain("小张");
    expect(zhangOpt.textContent).not.toContain("小王");
  });
});

describe("5. 讨论里的分享卡片（摘要、展开全文、撤回确认、撤回后与主消息流/话题）", () => {
  it("主消息流和话题里均显示卡片：附言在上方、来源文案准确、展开调 getRoomShareCard 渲染全文、撤回确认并切换为已撤回态", async () => {
    const card = makeShareCardSummary();
    const message = makeMessage({
      body: "附言：大家看这个结论",
      shareCard: card,
    });

    // 校验 rounds 与 excerpt 的中英文来源文案
    expect(formatShareCardSource(card, messagesFor("zh-CN"))).toBe("陈思远 分享了 Codex 会话「导出性能排查」第 2–3 轮");
    expect(
      formatShareCardSource({ ...card, kind: "excerpt", roundFrom: 2, roundTo: 2 }, messagesFor("zh-CN")),
    ).toBe("陈思远 分享了 Codex 会话「导出性能排查」第 2 轮的一段");
    expect(formatShareCardSource(card, messagesFor("en"))).toContain("Codex session “导出性能排查” rounds 2–3");

    await render(
      <div>
        <div data-testid="stream-wrap">
          <MessageItem message={message} compact={false} meId="u-other" variant="stream" onOpenThread={vi.fn()} onOpenRun={vi.fn()} />
        </div>
        <div data-testid="thread-wrap">
          <MessageItem message={message} compact={false} meId="u-other" variant="thread" onOpenThread={vi.fn()} onOpenRun={vi.fn()} />
        </div>
      </div>,
    );
    await settle();

    // 主消息流和话题里都有卡片，且附言在卡片上方
    for (const wrapSelector of ['[data-testid="stream-wrap"]', '[data-testid="thread-wrap"]']) {
      const wrap = document.querySelector(wrapSelector)!;
      const bodyEl = wrap.querySelector('[data-room-message-body]')!;
      const cardEl = wrap.querySelector('[data-testid="room-share-card"]')!;
      expect(bodyEl.textContent).toContain("附言：大家看这个结论");
      expect(Boolean(bodyEl.compareDocumentPosition(cardEl) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
      expect(cardEl.querySelector('[data-testid="room-share-card-title"]')?.textContent).toBe("导出性能排查 · 第 2–3 轮");
      expect(cardEl.querySelector('[data-testid="room-share-card-source"]')?.textContent).toBe(
        "陈思远 分享了 Codex 会话「导出性能排查」第 2–3 轮",
      );
      expect(cardEl.querySelector('[data-testid="room-share-card-summary"]')?.textContent).toContain("慢在逐行查询订单明细");
    }

    // 在主消息流里点展开：调 getRoomShareCard，展示问题、回答、文件和命令
    const streamCard = document.querySelector('[data-testid="stream-wrap"] [data-testid="room-share-card"]')!;
    await act(async () => {
      streamCard.querySelector<HTMLButtonElement>('[data-testid="room-share-card-toggle"]')!.click();
    });
    await settle();

    expect(apiMocks.getRoomShareCard).toHaveBeenCalledWith("card-1");
    const contentEl = streamCard.querySelector('[data-testid="room-share-card-content"]')!;
    expect(contentEl.textContent).toContain("为什么导出慢？");
    expect(contentEl.textContent).toContain("耗时下降 90%");
    expect(contentEl.textContent).toContain("src/export/order-export.ts");
    expect(contentEl.textContent).toContain("$ pnpm test export (0)");

    // 点击撤回：弹出确认框并写明「已经看过的人收不回」
    await act(async () => {
      streamCard.querySelector<HTMLButtonElement>('[data-testid="room-share-card-retract"]')!.click();
    });
    await settle();

    const confirmDialog = document.querySelector('[role="alertdialog"], [role="dialog"]')!;
    expect(confirmDialog.textContent).toContain("已经看过的人收不回");

    const confirmBtn = [...confirmDialog.querySelectorAll("button")].find((button) => button.textContent?.includes("确认撤回"))!;
    await act(async () => confirmBtn.click());
    await settle();

    expect(apiMocks.retractRoomShareCard).toHaveBeenCalledWith("card-1");

    // 撤回后：只留标题、分享人、「已由 X 撤回」和时间，不留摘要、展开与撤回按钮
    const retractedCard = document.querySelector('[data-testid="stream-wrap"] [data-testid="room-share-card"]')!;
    expect(retractedCard.getAttribute("data-retracted")).toBe("true");
    expect(retractedCard.querySelector('[data-testid="room-share-card-title"]')?.textContent).toBe("导出性能排查 · 第 2–3 轮");
    const metaText = retractedCard.querySelector('[data-testid="room-share-card-retracted-meta"]')?.textContent ?? "";
    expect(metaText).toContain("分享人：陈思远");
    expect(metaText).toContain("已由 小王 撤回");
    expect(retractedCard.querySelector("time")).not.toBeNull();
    expect(retractedCard.querySelector('[data-testid="room-share-card-summary"]')).toBeNull();
    expect(retractedCard.querySelector('[data-testid="room-share-card-toggle"]')).toBeNull();
    expect(retractedCard.querySelector('[data-testid="room-share-card-retract"]')).toBeNull();
  });

  it("excerpt 卡片展开后显示原文与角色轮次标注", async () => {
    const excerptCard = makeShareCardSummary({
      id: "card-excerpt",
      kind: "excerpt",
      title: "摘录回答",
      roundFrom: 2,
      roundTo: 2,
      summary: "改用游标分页",
    });
    apiMocks.getRoomShareCard.mockResolvedValueOnce({
      ...excerptCard,
      roomId: "room-default",
      messageId: "msg-ex",
      sizeBytes: 128,
      publishedAt: "2026-12-02T03:05:00.000Z",
      content: { text: "改用游标分页后避免深翻页扫描。", roundIndex: 2, role: "agent" },
    });

    await render(
      <MessageItem
        message={makeMessage({ id: "msg-ex", body: "", shareCard: excerptCard })}
        compact={false}
        meId="u-chen"
        variant="stream"
        onOpenThread={vi.fn()}
        onOpenRun={vi.fn()}
      />,
    );
    await settle();

    const toggle = document.querySelector<HTMLButtonElement>('[data-testid="room-share-card-toggle"]')!;
    await act(async () => toggle.click());
    await settle();

    const excerptEl = document.querySelector('[data-testid="room-share-card-excerpt"]')!;
    expect(excerptEl.textContent).toContain("回答 · 第 2 轮");
    expect(excerptEl.textContent).toContain("改用游标分页后避免深翻页扫描。");
  });
});
