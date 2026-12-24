import { QueryClientContext } from "@tanstack/react-query";
import { DelegatedBar } from "../features/collab/DelegatedBar.js";
import { MemberEmptyState } from "../features/collab/MemberEmptyState.js";
import { MembersPanel, SessionMembersSync, sessionMembersQueryKey } from "../features/collab/MembersPanel.js";
import { findEmptyMember, type SessionRouteSearch } from "../features/collab/members-model.js";
import { RulesNotice } from "../features/collab/RulesNotice.js";
import { ShareContext } from "../features/collab/share-context.js";
import { knownAgentName } from "../features/agents/known-agents.js";
import { formatExternalItemNumber, type RoomDto } from "@suduo/cloud-contracts";
import { LarkSessionBanner, larkUnavailableInEvents } from "../features/lark/LarkSessionBanner.js";
import { SharedDraftDialog } from "../features/collab/SharedDraftDialog.js";
import { SnapshotDialog } from "../features/collab/SnapshotDialog.js";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type SetStateAction,
} from "react";
import { BACKFILL_OMITTED_EVENT_TYPES, opensAsFolder } from "@suduo/client-contracts";
import type {
  AgentDto,
  SessionAiRulesDto,
  GitCheckpointDto,
  ApprovalMode,
  ApprovalDto,
  EventEnvelope,
  FileEntryDto,
  JsonValue,
  LocalSessionShareDto,
  SessionContextDto,
  SessionDto,
  SessionMembersDto,
  SessionRoomTaskDto,
  SessionRoundSummaryDto,
  SkillDto,
  SystemOpenTarget,
} from "@suduo/client-contracts";
import {
  api,
  getInflightCount,
  subscribeInflight,
  type WorkspaceChange,
} from "../api/client.js";
import {
  openVisibleEventSource,
  type VisibleEventSourceHandle,
} from "../api/visible-event-source.js";
import { lastManualUserText, projectEvents, type ConversationProjection } from "../event-projection/reducer.js";
import {
  loadEventCache,
  saveEventCache,
} from "../event-projection/cache.js";
import { formatClock, messageOf } from "../ui/format.js";
import { checkpointLabel } from "../ui/checkpoint-label.js";
import { afterLocaleRebuild, isLocaleRebuilding } from "../i18n/carry.js";
import { currentLocale, withLocaleParam } from "../i18n/locale.js";
import { messagesFor } from "../i18n/messages/index.js";
import { useCarried, useCarrySource, useLossCheck, useT } from "../i18n/provider.js";
import {
  contiguousFromOf,
  createSessionHistoryLoader,
  mergeSessionEvents,
  waitForScrollRest,
  type HistoryHole,
  type HistoryStatus,
  type SessionHistoryLoader,
  type StreamScrollActivity,
} from "../session/history-loader.js";
import { ChevronLeftIcon, ChevronRightIcon, FileIcon as FileLucideIcon, FolderIcon as FolderLucideIcon, LockIcon, PanelLeftOpenIcon, XIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { Group as PanelGroup, Panel, Separator as PanelSeparator, useDefaultLayout } from "react-resizable-panels";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { SessionHeader } from "../features/sessions/SessionHeader.js";
import { MobileSessionHeader } from "../features/sessions/MobileSessionHeader.js";
import {
  mobileComposerSettingsSummary,
  MobileSessionSettingsSheet,
} from "../features/sessions/MobileSessionSettingsSheet.js";
import { useSeenMarker } from "../features/desk/use-seen-marker.js";
import { ApprovalDock, type ApprovalDecisionInput } from "../features/sessions/ApprovalDock.js";
import { ConversationStream } from "../features/sessions/stream/ConversationStream.js";
import type { FileChangeEntry, TurnTimeline } from "../event-projection/timeline.js";
import { displayProjectPath, toProjectPath } from "../features/sessions/paths.js";
import { isLocalPath } from "../ui/markdown-links.js";
import { ApprovalModeSwitcher } from "../components/ApprovalModeSwitcher.js";
import { Composer } from "../components/Composer.js";
import {
  hasLinkedItem,
  RequirementMaterials,
  requirementPageHref,
  type LinkedRequirement,
  type SessionContextState,
} from "../components/RequirementMaterials.js";
import { SIDE_PANEL_TABS, shownSidePanelTab, truncateMiddlePath, type SidePanelTab } from "../components/ChangesPanel.js";
import { Banner } from "@/components/ui/banner";
import { checkProjectAndLocal, FileExistenceStore } from "../ui/file-existence.js";
import { MarkdownLinkContext, type MarkdownLinkHandlers } from "../ui/markdown-link-context.js";
import { probeLocalAuth } from "../api/local-auth.js";
import { isRemote } from "./remote.js";
import { useTouchDevice } from "./touch.js";
import {
  INITIAL_TIMING,
  elapsedFor,
  lastTurnOutcomeOf,
  onLiveEvent,
  onStreamLive,
  onStreamReset,
  reconcileStopping,
  resolveStopIntent,
  stepText,
  type StoppingState,
  type TimingState,
} from "../session/run-state.js";
import { sessionUiStatus, type SessionLiveRunState } from "../ui/session-status.js";
import {
  beginDispatch,
  buildMessageContent,
  canDispatch,
  classifySendFailure,
  enqueue as enqueueItem,
  loadQueue,
  onSendAccepted,
  onSendRejected,
  onSendUncertain,
  pause as pauseQueue,
  reconcile as reconcileQueue,
  removeItem as removeQueueItem,
  resume as resumeQueue,
  saveQueue,
  takeItem as takeQueueItem,
  updateItem as updateQueueItem,
  type QueueAttachmentMeta,
  type QueueState,
} from "../session/queue.js";
import { codexDefaults, SessionModelSwitcher, type CodexDefaults } from "../features/sessions/SessionModelSwitcher.js";
import {
  ContinueSessionDialog,
  queuePendingDraft,
  SessionLinksBar,
  subscribePendingDraft,
  takePendingDraft,
} from "../features/sessions/session-links.js";
import { CascadeStopDialog } from "../features/sessions/CascadeStopDialog.js";
import { ReviewDialog } from "../features/sessions/ReviewDialog.js";
import { SessionRoomShareBanner } from "../features/sessions/SessionRoomShareBanner.js";
import { ShareContentToRoomDialog, ShareRoundsPickerDialog } from "../features/sessions/ShareContentToRoomDialog.js";
import { ShareSessionToRoomDialog } from "../features/sessions/ShareSessionToRoomDialog.js";
import { formatSessionQuote, type ShareToRoomTarget } from "../features/sessions/room-share-card.js";
import { listedActiveShares } from "../features/sessions/share-room.js";
import { ChangesPanel } from "../components/ChangesPanel.js";
import { usePersistentState } from "../ui/use-persistent-state.js";
import { INSPECTOR_SIDE_BY_SIDE_QUERY, useMediaQuery } from "../ui/use-breakpoint.js";
import { useLayoutTier } from "../ui/layout-tier.js";
import { backTargetOf } from "./mobile-nav.js";
import { Drawer, type DrawerState } from "../components/Drawer.js";
import { ConfirmDialog, RegionError } from "../feedback/components/index.js";
import { showMessage } from "../ui/message.js";
import { isUsable, needsAttention } from "../features/agents/queries.js";
import { ReadinessCard } from "../features/agents/ReadinessCard.js";
import { agentAccessTarget, agentSettingsTarget, settingsHref } from "../features/settings/sections.js";
import { classifyFailure } from "../feedback/classify.js";
import { reportFailure } from "../feedback/report.js";
import { routeFeedback } from "../feedback/routes.js";
import type { FailureKind, FeedbackSurface } from "../feedback/types.js";

const EVENT_TYPES = [
  "thread.attached",
  "thread.started",
  "thread.status-changed",
  "message.submitted",
  "item.started",
  "item.completed",
  "file.patch-updated",
  "turn.started",
  "turn.completed",
  "turn.interrupted",
  "turn.start-failed",
  "turn.interrupt-requested",
  "approval.requested",
  "approval.resolved",
  "approval.orphaned",
  "approval.delivery-failed",
  "workspace.changed",
  "runtime.warning",
  "runtime.error",
  "runtime.recovery-required",
  "runtime.unknown",
  // P3a：计划、推理摘要、上下文用量、工具进度（服务端 normalizer 映射，见技术设计 §10.1）。
  "plan.updated",
  "usage.updated",
  "thread.settings-updated",
  "model.rerouted",
  // 多 Agent 协作 S8：本机队列与委派卡片。
  "turn.queued",
  "turn.dequeued",
  "delegation.updated",
  "review.updated",
  // 多 Agent 协作 S11：共享对象草稿卡。
  "shared_draft.updated",
  // 会话自动命名：第一条消息占位、Agent 起的名字。
  "session.title-updated",
  "background.tasks-updated",
  ...BACKFILL_OMITTED_EVENT_TYPES,
] as const;

const RECOVERY_BANNER_FRESH_MS = 30_000;

/** 回放边界：服务端回放结束切实时前发的传输控制帧；不入账本、不进缓存、不进 EVENT_TYPES。 */
const STREAM_LIVE_CONTROL = "stream.live";
/** 时长每秒刷新一次；只在有锚点的回合运行时才起 interval。 */
const ELAPSED_TICK_MS = 1_000;

interface RuntimeError {
  kind: FailureKind;
  message: string;
}

/**
 * 切换语言时整页按新语言重建（i18n/carry.ts），这些状态带过去，重建后接着用：
 * 排队的消息（含已发出、等结果的那一条，不暂停、不丢）、已收到的事件（接着从最后一条往后收，
 * 第一帧就和重建前一样，不会误以为没有回合在跑而提前出队）、会话与待审批（状态不经过「空闲」，
 * 后台标签页不会重复提醒「等你确认」）、选中的 skill、计时、停止中、检查面板标签、打开的文件或 diff。
 */
interface SessionRuntimeCarry {
  session: SessionDto | null;
  approvals: ApprovalDto[];
  queue: QueueState;
  events: EventEnvelope<string, JsonValue>[];
  /** 带过去的事件里还没取回来的历史缺口：重建后接着补，不重新取已经有的。 */
  historyHoles: HistoryHole[];
  skillPath: string;
  timing: TimingState;
  stopping: StoppingState | null;
  /** 只带文件预览与 diff（内容是文件本身）；说明类的抽屉文字按旧语言生成，不带。 */
  drawer: DrawerState | null;
}

/**
 * 读回快照里的队列。正常情况下别的标签页切语言时会等出队与发送告一段落再切（见下面的 useLossCheck），
 * 这里是兜底，拿不准的一律停下等人（queue.ts「不确定就停」），绝不重发：
 * - 那一条已出队、发送结果没等到：按「结果不确定」放回待核对并暂停；
 * - 正要出队还没出：重建后不自动发，暂停等人继续（重建前那一份在重建期间不出队，见出队 effect）。
 */
function carriedQueue(carried: SessionRuntimeCarry): QueueState {
  const queue = carried.queue;
  if (queue.inflight !== null && queue.inflight.acceptedAt === null) return onSendUncertain(queue);
  if (canDispatch(queue, projectEvents(carried.events))) return pauseQueue(queue, "locale_switched");
  return queue;
}

/** 正在出队、发送请求还没回来，或马上就要出队：这时重建，结果可能落空或发两次。 */
function queueBusy(queue: QueueState, projection: ConversationProjection): boolean {
  return canDispatch(queue, projection) || (queue.inflight !== null && queue.inflight.acceptedAt === null);
}

/**
 * 供 Requirements V2 内嵌的纯会话画布。
 *
 * 它只接收已经创建好的本地项目和会话，不负责旧工作台的项目、需求或远程同步入口。
 */
export function SessionRuntime(props: {
  projectId: string;
  sessionId: string;
  /** URL 参数 `?member=<agentId>`：查看还没接过任务的执行 Agent 空状态（主理会话成员栏 R5.6）。 */
  selectedMember?: string | null;
  /** URL 原有的列表筛选 / 来源参数：成员栏与子会话顶部条跳转时原样带上（R5）。 */
  routeSearch?: SessionRouteSearch;
  /** PR4 实时通道：把本会话的运行态回传给外壳，侧栏选中行据此不等 10s 轮询。 */
  onRunStateChange?(state: SessionLiveRunState): void;
  /** 外壳（会话列表）知道的关联需求；缺时会话头与「需求」标签用会话上下文接口兜底。 */
  linkedRequirement?: LinkedRequirement | null;
  /** 会话列表里的标题：在列表里重命名后，会话头跟着变。 */
  listTitle?: string;
  /** 房间任务会话对应的房间话题（外壳的会话列表知道时给出）：只读说明里「在讨论里查看」的入口用。 */
  roomTask?: SessionRoomTaskDto | null;
  /** 云端是否支持把本机会话共享到讨论（由页面通过 useCloudFeature("session_shares_v1") 传入）。 */
  sessionSharesEnabled?: boolean;
  /** 云端是否支持把会话内容手动分享成讨论卡片（由页面通过 useCloudFeature("room_share_cards_v1") 传入）。 */
  roomShareCardsEnabled?: boolean;
  /** 会话本身改了（改名、审批档、模型）：通知列表刷新。 */
  onSessionChanged?(session: SessionDto): void;
  /** 会话列表已收起时由会话页传入，在主区左上角显示展开按钮。 */
  onExpandSessionList?(): void;
}) {
  const t = useT();
  const text = t.conversation.runtime;
  const touch = useTouchDevice();
  const phone = useLayoutTier() === "phone";
  const mobileSearchStr = useSyncExternalStore(subscribeMobileSearch, getMobileSearchSnapshot, () => "");
  const mobileUrl = useMemo(
    () => (phone ? parseMobileInspectorUrl(mobileSearchStr) : { panel: null, file: null, view: null }),
    [phone, mobileSearchStr],
  );
  /** 手机档从回答文件链接带来待定位行号（不进 URL，只伴随本次打开传给 MobileCodeView）。 */
  const pendingMobileLineRef = useRef<{ path: string; line: number } | null>(null);
  /** 手机档 URL 同步已发起加载的目标签名，防止重复请求。 */
  const loadedMobileTargetRef = useRef<string | null>(null);
  const [mobileSettingsOpen, setMobileSettingsOpen] = useState(false);
  const carryKey = `session-runtime:${props.sessionId}`;
  const carried = useCarried<SessionRuntimeCarry>(carryKey);
  /** 读回快照时的会话：只有同一个会话才沿用快照，不在挂载时清掉（见下面加载会话的 effect）。 */
  const carriedSessionId = useRef(carried === undefined ? null : props.sessionId);
  const [session, setSession] = useState<SessionDto | null>(carried?.session ?? null);
  /** 会话自动改了名时通知列表（事件回调在只随会话 ID 重建的 effect 里，取最新的回调）。 */
  const onSessionChangedRef = useRef(props.onSessionChanged);
  onSessionChangedRef.current = props.onSessionChanged;
  /** 交给另一个 Agent 接着做的对话框（多 Agent 协作 S7）。 */
  const [continueOpen, setContinueOpen] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  /** 共享到需求（多 Agent 协作 S11）：正在预览的草稿、选回合的快照对话框。 */
  const [openDraftId, setOpenDraftId] = useState<string | null>(null);
  const [snapshotOpen, setSnapshotOpen] = useState(false);
  /** 共享到讨论（讨论与会话互通 C1 / S3）：共享会话对话框、手动分享内容对话框、选回合框、项目讨论列表。 */
  const [shareToRoomOpen, setShareToRoomOpen] = useState(false);
  const [shareRoundsOpen, setShareRoundsOpen] = useState(false);
  const [shareCardTarget, setShareCardTarget] = useState<ShareToRoomTarget | null>(null);
  const [sessionRounds, setSessionRounds] = useState<SessionRoundSummaryDto[]>([]);
  const sessionRoundsRequest = useRef(0);
  const [roomShares, setRoomShares] = useState<LocalSessionShareDto[]>([]);
  /** 每次取共享列表的序号：晚到的旧结果不盖掉新的（比如关闭后的重取）。 */
  const roomSharesRequest = useRef(0);
  const [projectRooms, setProjectRooms] = useState<RoomDto[]>([]);
  const [projectRoomsLoading, setProjectRoomsLoading] = useState(false);
  const [projectRoomsError, setProjectRoomsError] = useState<string | null>(null);
  // 并行试做的一版（S10）：会话头给「并行试做」比较视图的链接。
  const [trialId, setTrialId] = useState<string | null>(null);
  /** 接着做 / 讨论发到会话 / 选中引用写入的待用草稿（只预填，不自动发出；目标会话已有草稿时接在后面）。 */
  const prefillSeq = useRef(0);
  const [prefill, setPrefill] = useState<{ sessionId: string; text: string; key: number } | null>(null);
  useEffect(() => {
    // 开发模式（StrictMode）下 effect 会跑两遍：第二遍取不到时保留第一遍取到的，换了会话才清。
    const text = takePendingDraft(props.sessionId);
    setPrefill((current) =>
      text !== null
        ? { sessionId: props.sessionId, text, key: ++prefillSeq.current }
        : current?.sessionId === props.sessionId
          ? current
          : null,
    );
    return subscribePendingDraft((targetSessionId) => {
      if (targetSessionId !== props.sessionId) return;
      const incoming = takePendingDraft(props.sessionId);
      if (incoming !== null) {
        setPrefill({ sessionId: props.sessionId, text: incoming, key: ++prefillSeq.current });
      }
    });
  }, [props.sessionId]);
  const [events, setEvents] = useState<EventEnvelope<string, JsonValue>[]>(() => carried?.events ?? []);
  /** 更早的记录取到哪了：loading 时消息流顶部有一行提示，failed 时给「重试」。 */
  const [historyStatus, setHistoryStatus] = useState<HistoryStatus>("idle");
  const historyLoaderRef = useRef<SessionHistoryLoader | null>(null);
  // 还没取回来的缺口。和 events 在同一次更新里改：存缓存、带着状态重建时两者对得上
  // （各读各的话，补齐页刚并进去的那一刻会拿到「缺口已缩小、事件还是旧的」）。
  const [historyHoles, setHistoryHoles] = useState<readonly HistoryHole[]>([]);
  // 消息流的滚动动静（ConversationStream 写）：人正往上翻着滑动时，更早的记录等滚动停下再补进去。
  const scrollActivity = useRef<StreamScrollActivity>({ touching: false, lastTouchAt: 0, lastScrollAt: 0, atBottom: true });
  const [approvals, setApprovals] = useState<ApprovalDto[]>(carried?.approvals ?? []);
  const [skills, setSkills] = useState<SkillDto[]>([]);
  const [skillPath, setSkillPath] = useState(carried?.skillPath ?? "");
  const [files, setFiles] = useState<Record<string, FileEntryDto[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set([""]));
  const [changes, setChanges] = useState<WorkspaceChange[]>([]);
  const changesRef = useRef(changes);
  changesRef.current = changes;
  const [changeStats, setChangeStats] = useState({ additions: 0, deletions: 0 });
  const [drawer, setDrawer] = useState<DrawerState | null>(() =>
    carried?.drawer?.mode === "preview" || carried?.drawer?.mode === "diff" ? carried.drawer : null,
  );
  /** 检查面板开合偏好持久化；宽于 1280px 与对话并排、可拖宽度，更窄时浮在对话上方（需求 §4.5）。 */
  const [sideOpen, setSideOpen] = usePersistentState("suduo.session.sideOpen", true);
  const sideBySide = useMediaQuery(INSPECTOR_SIDE_BY_SIDE_QUERY);
  const drawerOpen = drawer !== null;

  /** 手机档切换面板标签：只改写 URL `?panel=`（replace），不写 localStorage。 */
  const setMobilePanelTab = useCallback((next: SidePanelTab) => {
    writeMobileInspectorUrl((params) => {
      params.set("panel", next);
      params.delete("file");
      params.delete("fileView");
    }, "replace");
  }, []);

  /** 手机档打开检查面板的某一标签（push，返回可回到会话）。 */
  const openMobilePanel = useCallback((tab: SidePanelTab) => {
    const current = parseMobileInspectorUrl(getMobileSearchSnapshot());
    writeMobileInspectorUrl(
      (params) => {
        params.set("panel", tab);
        params.delete("file");
        params.delete("fileView");
      },
      current.panel === null ? "push" : "replace",
      "panel",
    );
  }, []);

  /**
   * 手机档打开文件或差异页：在当前 URL 上追加 `&file=`（push，返回回到面板列表）。
   * 若当前尚未在面板里（例如从会话回答里的文件链接点击打开），先推入 `?panel=<tab>` 再推入 `&file=`，
   * 确保返回一步落回面板列表、再返回一步回到会话。
   */
  const openMobileFile = useCallback(
    (panel: SidePanelTab, path: string, view: "diff" | "preview" | "patch", line: number | null = null) => {
      pendingMobileLineRef.current = line === null ? null : { path, line };
      const current = parseMobileInspectorUrl(getMobileSearchSnapshot());
      if (current.panel === null && view !== "patch") {
        writeMobileInspectorUrl(
          (params) => {
            params.set("panel", panel);
            params.delete("file");
            params.delete("fileView");
          },
          "push",
          "panel",
        );
      }
      writeMobileInspectorUrl(
        (params) => {
          params.set("panel", panel);
          params.set("file", path);
          params.set("fileView", view);
        },
        "push",
        "file",
      );
    },
    [],
  );

  /** 手机档关闭文件 / 差异查看器：由应用内 push 进入时走 `history.back()`，直达深链时回到 `backTargetOf`。 */
  const closeMobileFile = useCallback(() => {
    if (readMobileHistoryLayer() === "file") {
      window.history.back();
      return;
    }
    const target = backTargetOf({ pathname: window.location.pathname, searchStr: window.location.search });
    if (target !== null) {
      window.history.replaceState(window.history.state, "", target);
      window.dispatchEvent(new Event(MOBILE_LOCATION_EVENT));
      return;
    }
    writeMobileInspectorUrl((params) => {
      params.delete("file");
      params.delete("fileView");
    }, "replace");
  }, []);

  /** 手机档关闭全屏检查面板：由应用内 push 进入时走 `history.back()`，直达深链时清掉 panel 参数回到会话。 */
  const closeMobileInspector = useCallback(() => {
    if (readMobileHistoryLayer() === "panel") {
      window.history.back();
      return;
    }
    writeMobileInspectorUrl((params) => {
      params.delete("panel");
      params.delete("file");
      params.delete("fileView");
    }, "replace");
  }, []);

  /** 组内会话打开检查面板默认看「成员」，其余看「改动」（同电脑右栏的默认标签）；组内判定在下面算出后写进来。 */
  const groupSessionRef = useRef(false);
  const toggleInspector = useCallback(() => {
    if (phone) {
      if (mobileUrl.panel !== null || drawerOpen) {
        closeMobileInspector();
      } else {
        openMobilePanel(groupSessionRef.current ? "members" : "changes");
      }
      return;
    }
    // 文件查看器开着时，开关的意思是「收起」。
    if (drawerOpen) {
      setDrawer(null);
      setSideOpen(false);
      return;
    }
    setSideOpen((current) => !current);
  }, [phone, mobileUrl.panel, drawerOpen, closeMobileInspector, openMobilePanel, setSideOpen]);
  // ⌘J 开合检查面板（输入框里也可用：它不是文本编辑快捷键）。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== "j" || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      event.preventDefault();
      toggleInspector();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleInspector]);
  const [projectRoot, setProjectRoot] = useState("");
  const [openTargets, setOpenTargets] = useState<SystemOpenTarget[]>([
    "open",
    "reveal",
  ]);
  const [modelProvider, setModelProvider] =
    useState<CodexDefaults | null>(null);
  /**
   * pr8：会话内不再内嵌一份设置面板。
   *
   * 设置有了独立页面（pr9／pr10 重建六组），会话内再放一份就会出现两套真相。
   * 这里改为跳设置页，保持单一入口。
   */
  /** 审批档部署上限（pr6 契约字段）；仅用于会话头置灰与说明，强制在服务端。 */
  const [approvalLock, setApprovalLock] = useState<{
    locked: boolean;
    max?: ApprovalMode;
  }>({ locked: false });

  useEffect(() => {
    void (async () => {
      try {
        const settings = await api.getSettings();
        setApprovalLock({
          locked: settings.approvalModeLocked,
          ...(settings.maxApprovalMode === undefined
            ? {}
            : { max: settings.maxApprovalMode }),
        });
      } catch {
        // 拉不到就按未锁定处理：服务端仍会 clamp，UI 不因此误锁死用户。
      }
    })();
  }, []);

  // 去这家 Agent 的设置详情页：Codex 的全局默认与模型服务在 AI Agent › Codex 的「接入」一块里（A1）。
  const openSettingsPage = useCallback((agentId: string) => navigateInApp(settingsHref(agentSettingsTarget(agentId))), []);
  const [error, setError] = useState<RuntimeError | null>(null);
  /**
   * PR1：原来的 `busy` 被发送 / 上传 / 预览 / diff / 审批五件互不相干的事共用，
   * 而它又直接禁掉 textarea——一处忙碌整个对话栏变灰。这里收窄成「抽屉内容
   * 正在取」这一件事，且只作用于右侧抽屉区域，不再向输入框传播。
   */
  const [drawerLoading, setDrawerLoading] = useState(false);
  /** 会话关联的 SuDuo 上下文（需求 / 项目、新版或旧版需求会话）：「需求」标签与旧版提示用。 */
  const [context, setContext] = useState<SessionContextState>({ status: "loading" });
  const [contextAttempt, setContextAttempt] = useState(0);
  /**
   * PR3 运行态：计时锚点只认 stream.live 之后实时到达的 turn.started；停止是本地中间态，
   * 收到目标回合任一终态才收口。两者都是本页内存态，随 key=sessionId 重挂自然清空。
   */
  // 事件流会重连并重新回放：回放边界作废，已建的锚点保留（同 onStreamReset）。
  const [timing, setTiming] = useState(() => (carried === undefined ? INITIAL_TIMING : onStreamReset(carried.timing)));
  const [stopping, setStopping] = useState<StoppingState | null>(carried?.stopping ?? null);
  const [stopMismatch, setStopMismatch] = useState<{ endedTurnId: string; runningTurnId: string } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  /**
   * PR5 队列：宿主在这里（key=sessionId 重挂即卸载），按 sessionId 从 sessionStorage 重建——
   * 切回必为 paused、不清空。出队单飞：beginDispatch 置 inflight 挡住重入，请求在 effect 体内发。
   */
  const [queue, setQueueState] = useState(() => (carried === undefined ? loadQueue(props.sessionId) : carriedQueue(carried)));
  /**
   * 队列的最新值，含已经排上、还没提交渲染的更新（出队、发送结果）。语言切换拍快照、判断要不要等，
   * 都看它而不是上一次渲染的值。队列的更新一律经 setQueue（算出新值记下再交给 React，次序与原来相同）。
   */
  const queueLatest = useRef(queue);
  const setQueue = useCallback((update: SetStateAction<QueueState>) => {
    queueLatest.current = typeof update === "function" ? update(queueLatest.current) : update;
    setQueueState(queueLatest.current);
  }, []);
  const dispatchingRef = useRef(false);
  /** 在途的停止请求数：请求失败时要解除「停止中」，重建会让这个回调落空。 */
  const interruptingRef = useRef(0);
  /** 重建期间暂不出队、等重建结束再看一次（见出队 effect）。 */
  const [dispatchRetry, setDispatchRetry] = useState(0);
  const requestsActive =
    useSyncExternalStore(subscribeInflight, getInflightCount) > 0;

  const setPersistentError = useCallback((message: string, kind: FailureKind = "runtime_failed") => {
    setError({ kind, message });
  }, []);

  const reportError = useCallback((cause: unknown, surface: FeedbackSurface) => {
    const failure = classifyFailure(cause);
    const route = routeFeedback(failure, { surface });
    if (route.outlet === "silent") return;
    if (route.outlet === "region") {
      setPersistentError(failure.message, failure.kind);
      return;
    }
    reportFailure(cause, { surface });
  }, [setPersistentError]);

  const projection = useMemo(() => projectEvents(events), [events]);
  /** 这个会话里有 Lark 工具因为本机 Lark 用不了而没做成（X7 复核 M6：只有这时、或从 Lark 行开的会话才提示登录）。 */
  const larkToolUnavailable = useMemo(() => larkUnavailableInEvents(events), [events]);
  /** 输入框底栏的模型菜单开没开（时间线的「换一个模型」从外面打开它，A4）。 */
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  /** 这个会话发起、还没做完的委派（停止时询问是否一并停止）。 */
  const activeDelegations = useMemo(
    () => projection.timeline.filter((entry) => entry.kind === "delegation" && (entry.delegation.status === "queued" || entry.delegation.status === "running")).length,
    [projection.timeline],
  );
  const [cascadeTurn, setCascadeTurn] = useState<string | null>(null);
  const projectionRef = useRef(projection);
  projectionRef.current = projection;
  // 出队与发送正告一段落之前、停止请求还没回来时，重建会让结果落空或发两次：别的标签页切语言时等这些过去再切。
  useLossCheck(
    () => dispatchingRef.current || interruptingRef.current > 0 || queueBusy(queueLatest.current, projectionRef.current),
  );
  const foregroundRunning = projection.runningTurnIds.length;
  const backgroundCount = projection.backgroundTasks.length > 0 ? projection.backgroundTasks.length : projection.awaitingFollowup ? 1 : 0;
  const backgroundOnlyCount = foregroundRunning === 0 ? backgroundCount : 0;
  const running = foregroundRunning + backgroundCount;
  const contextRequirement = context.status === "ready" ? context.value.requirement : null;
  // 会话头的需求入口：优先用外壳给的（标题随列表更新），没有时用会话上下文兜底。
  const linkedRequirement: LinkedRequirement | null =
    props.linkedRequirement ??
    (contextRequirement === null
      ? null
      : { id: contextRequirement.remoteRequirementId, number: contextRequirement.number, title: contextRequirement.title });
  // 从 Lark 行开的会话（X4）：会话头写「LK-12 标题 · Lark」，点开右栏「需求」标签（那里有这一行与去详情的入口）。
  const contextExternal = context.status === "ready" && context.value.kind === "external" ? (context.value.externalItem ?? null) : null;
  const headerRequirement =
    contextExternal !== null
      ? { title: t.larkBoard.session.chip(contextExternal.number === null ? null : formatExternalItemNumber("lark", contextExternal.number), contextExternal.title ?? t.larkBoard.session.untitled) }
      : linkedRequirement === null
        ? null
        : { title: linkedRequirement.title };
  const queryClient = useContext(QueryClientContext);
  useSeenMarker(props.sessionId);
  const selectedMember = props.selectedMember ?? null;
  const routeSearch = props.routeSearch ?? {};
  const [membersData, setMembersData] = useState<SessionMembersDto | null>(
    () => queryClient?.getQueryData<SessionMembersDto>(sessionMembersQueryKey(props.sessionId)) ?? null,
  );
  // 部分外壳与测试不包 QueryClientProvider（同上文「不用 useQuery」的约定）：没有时不挂成员栏。
  const canQueryMembers = queryClient !== undefined;

  /** 当前会话时间线中委派条目的状态签名：变化时通知成员栏立即重取（主理会话成员栏 R4）。 */
  const delegationSignature = useMemo(
    () =>
      projection.timeline
        .filter((entry) => entry.kind === "delegation")
        .map((entry) => `${entry.delegation.id}:${entry.delegation.status}:${entry.delegation.verdict ?? ""}:${String(entry.delegation.updatedAt)}`)
        .join("|"),
    [projection.timeline],
  );
  /**
   * 组内会话（R4.1）：主理 + 执行分工、本身是委派子会话，或已有过委派记录。
   * 「有过委派」先看会话详情里带的委派子会话数，成员数据还没回来时也能判断，右栏不会先显示别的标签再跳（成员栏二期）。
   */
  const isGroupSession =
    session !== null &&
    canQueryMembers &&
    (session.workMode === "lead" ||
      session.relation === "delegate" ||
      (session.links?.delegateCount ?? 0) > 0 ||
      (membersData?.delegationCount ?? 0) > 0);
  const membersCount = membersData === null ? undefined : 1 + membersData.workers.length;
  groupSessionRef.current = isGroupSession;

  /**
   * 空闲执行成员空状态的信息（R5.6）：
   * 只有成员数据已读到、当前属于组内会话、且该 member 在执行列表里且一个任务都没有时才成立；
   * 未读到数据、成员不在组里、成员已有任务（含子会话已删除）或普通会话，均按未带 member 处理。
   */
  const emptyMemberInfo = useMemo(() => {
    if (!isGroupSession || membersData === null) return null;
    const worker = findEmptyMember(membersData, selectedMember);
    if (worker === null) return null;
    return {
      agentId: worker.agentId,
      agentName: worker.agentName || knownAgentName(worker.agentId) || worker.agentId,
      modelKey: worker.modelKey,
      leadSessionId: membersData.lead.sessionId,
    };
  }, [isGroupSession, membersData, selectedMember]);

  // 右栏标签记在浏览器里、跨会话沿用（会话右栏需求完整内容 4.4；主理会话成员栏 R4.2）：
  // 手机档改由 URL `?panel=` 驱动，不读写 `suduo.session.sideTab` 的 localStorage 记忆（手机端适配 §十一）；
  // 电脑 / 平板档照旧：组内会话默认「成员」，其余按记忆与关联需求决定。
  const [storedSideTab, storeSideTab] = useSideTabPreference(phone);
  const [pickedSideTab, setPickedSideTab] = useState<SidePanelTab | null>(null);
  const desktopSideTab = pickedSideTab ?? shownSidePanelTab(storedSideTab, context.status === "ready" ? hasLinkedItem(context.value) : null, isGroupSession);
  const sideTab = phone ? (mobileUrl.panel ?? "changes") : desktopSideTab;
  const setSideTab = useCallback(
    (tab: SidePanelTab) => {
      if (phone) {
        setMobilePanelTab(tab);
        return;
      }
      setPickedSideTab(tab);
      storeSideTab(tab);
    },
    [phone, setMobilePanelTab, storeSideTab],
  );
  useCarrySource(
    carryKey,
    (): SessionRuntimeCarry => ({
      session,
      approvals,
      queue: queueLatest.current,
      events,
      historyHoles: [...historyHoles],
      skillPath,
      timing,
      // 停止请求还在路上（强制切换时）：它失败时解除「停止中」的那一步会落空，新的一份就一直显示「停止中」。
      // 这时不带，新的一份照常显示停止按钮（再点一次服务端按幂等处理）；队列的「你点了停止」暂停照样带过去。
      stopping: interruptingRef.current > 0 ? null : stopping,
      drawer,
    }),
  );
  const lastTurnOutcome = lastTurnOutcomeOf(projection);
  const pendingApprovals = approvals.length;
  // 顶栏徽章与状态行走同一个判定（技术设计 §四.5：删掉本地那份不看 lastTurnOutcome 的实现）。
  const headStatus = session
    ? sessionUiStatus(session, running, pendingApprovals, { lastTurnOutcome })
    : "idle";
  const activeTurnId = projection.runningTurnIds.at(-1) ?? null;
  const activeMeta = activeTurnId === null ? undefined : projection.turnMeta.get(activeTurnId);
  const elapsedMs = elapsedFor(timing, activeTurnId, now);
  const { onRunStateChange } = props;
  useEffect(() => {
    onRunStateChange?.({ sessionId: props.sessionId, running, pendingApprovals, lastTurnOutcome });
  }, [onRunStateChange, props.sessionId, running, pendingApprovals, lastTurnOutcome]);

  useEffect(() => {
    setStopping((current) => reconcileStopping(current, projection));
  }, [projection]);

  const queueInflight = queue.inflight !== null;
  useEffect(() => {
    // 时长要每秒走字（消息流里步骤与后台子 Agent 计时也用它）；队列在途项要按秒核对归属期限。都没有时不起 interval。
    if (activeTurnId === null && backgroundCount === 0 && !queueInflight) {
      return;
    }
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), ELAPSED_TICK_MS);
    return () => window.clearInterval(timer);
  }, [activeTurnId, backgroundCount, timing, queueInflight]);

  useEffect(() => {
    saveQueue(props.sessionId, queue);
  }, [props.sessionId, queue]);

  useEffect(() => {
    setQueue((current) => reconcileQueue(current, projection, Date.now()));
  }, [projection, now]);

  const sendQueued = useCallback(async (item: { text: string; skill?: { name: string; path: string }; attachmentIds: string[]; attachments?: QueueAttachmentMeta[] }) => {
    // skill 连 name 一起存在队列项里：出队不依赖 skills 列表是否已加载，内容与入队时等价。
    const content = buildMessageContent({
      text: item.text,
      skill: item.skill,
      attachmentIds: item.attachmentIds,
      ...(item.attachments === undefined ? {} : { attachments: item.attachments }),
    });
    if (content.length === 0) {
      // 不该发生（入队时已校验非空）；真发生了也不发空消息，放回队首等人看。
      setQueue((current) => onSendRejected(current));
      dispatchingRef.current = false;
      return;
    }
    try {
      const accepted = await api.sendMessage(props.sessionId, { content });
      // 立刻用当前投影对账：SSE 先于 HTTP 响应时，归属可能已经在投影里了。
      setQueue((current) => reconcileQueue(onSendAccepted(current, accepted.clientTurnId, Date.now(), accepted.queued !== undefined), projectionRef.current, Date.now()));
    } catch (cause) {
      setQueue((current) => (classifySendFailure(cause) === "rejected" ? onSendRejected(current) : onSendUncertain(current)));
      reportError(cause, "action");
    } finally {
      dispatchingRef.current = false;
    }
  }, [props.sessionId, reportError]);

  const shouldDispatch = canDispatch(queue, projection);
  useEffect(() => {
    if (!shouldDispatch || dispatchingRef.current) {
      return;
    }
    // 正在按新语言重建：这一份马上要被换掉，不在这时出队，免得新旧两份各发一次（新的那份读回快照时已暂停，
    // 见 carriedQueue）。万一没换掉（语言来回切、最后没变），重建结束后再看一次。
    if (isLocaleRebuilding()) {
      return afterLocaleRebuild(() => setDispatchRetry((count) => count + 1));
    }
    // 先按当前投影对一次账再决定：回合刚以失败 / 中断收口时，对账会把队列暂停；这里拿到的 queue 还是对账之前的，
    // 不先对账就会抢在暂停之前把下一条发出去（对账那个 effect 的更新会被下面的 setQueue 盖掉）。
    const fresh = reconcileQueue(queue, projection, Date.now());
    if (!canDispatch(fresh, projection)) {
      return;
    }
    const next = beginDispatch(fresh, projection.lastSeq);
    if (next.inflight === null) {
      return;
    }
    dispatchingRef.current = true;
    setQueue(next);
    void sendQueued(next.inflight.item);
    // 依赖只认「可以出队」这个布尔：queue / projection 的其它变化不该重跑出队（dispatchRetry 只在上面重建期间等过时才变）。
  }, [shouldDispatch, dispatchRetry]);

  const stopTurn = useCallback((targetTurnId: string) => {
    const intent = resolveStopIntent(targetTurnId, projectionRef.current);
    if (intent.kind === "noop") {
      return;
    }
    if (intent.kind === "mismatch") {
      // 用户的意图是「停」：队列同样在这一刻暂停，等人决定。
      setQueue((current) => pauseQueue(current, "user_stop"));
      setStopMismatch({ endedTurnId: intent.endedTurnId, runningTurnId: intent.runningTurnId });
      return;
    }
    setStopMismatch(null);
    // 本地反馈按既有契约 FEEDBACK_TIMING_MS.actionBusy（0ms）：同步置位、控件禁用，不等远程返回。
    setStopping({ turnId: intent.turnId });
    // 队列从点击这一刻起暂停（不等完成事件），避免终态先到而自动发下一条。
    setQueue((current) => pauseQueue(current, "user_stop"));
    interruptingRef.current += 1;
    void api
      .interrupt(props.sessionId, { turnId: intent.turnId })
      .catch((cause: unknown) => {
        // 请求本身失败：解除中间态并如实报错，绝不无限等终态。目标已非活跃（F5/F6）服务端按幂等返回，不会走到这里。
        setStopping((current) => (current?.turnId === intent.turnId ? null : current));
        reportError(cause, "action");
      })
      .finally(() => {
        interruptingRef.current -= 1;
      });
  }, [props.sessionId, reportError]);

  const stopBackground = useCallback(() => {
    setStopMismatch(null);
    setStopping({ turnId: "" });
    setQueue((current) => pauseQueue(current, "user_stop"));
    interruptingRef.current += 1;
    void api
      .interrupt(props.sessionId, { turnId: "" })
      .catch((cause: unknown) => {
        setStopping((current) => (current?.turnId === "" ? null : current));
        reportError(cause, "action");
      })
      .finally(() => {
        interruptingRef.current -= 1;
      });
  }, [props.sessionId, reportError]);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    // 语言切换重建后，同一个会话的这几项刚从快照读回，不清（会话照样重取，拿到后替换）。
    if (carriedSessionId.current !== props.sessionId) {
      setDrawer(null);
      setSession(null);
      setSkillPath("");
      setTiming(INITIAL_TIMING);
      setStopping(null);
    }
    setStopMismatch(null);

    void api
      .getSession(props.sessionId)
      .then((value) => {
        if (!cancelled) {
          setSession(value);
        }
      })
      .catch((cause) => reportError(cause, "region"));
    void api
      .listProjects()
      .then((response) => {
        if (!cancelled) {
          setProjectRoot(
            response.items.find((item) => item.id === props.projectId)?.rootPath ?? "",
          );
        }
      })
      .catch(() => {
        if (!cancelled) {
          setProjectRoot("");
        }
      });
    void api
      .listSkills(props.projectId)
      .then((response) => {
        if (!cancelled) {
          setSkills(response.items);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSkills([]);
        }
      });
    void api
      .openTargets()
      .then((response) => {
        if (!cancelled) {
          setOpenTargets(response.targets);
        }
      })
      .catch(() => undefined);
    // Codex 的全局默认：Codex 自己的配置，或用 SuDuo 保管的 Key 时设的模型名（A2）。哪一项读不到都按没有算。
    const orNull = <T,>(read: () => Promise<T>): Promise<T | null> => Promise.resolve().then(read).catch(() => null);
    void Promise.all([orNull(() => api.modelProvider()), orNull(() => api.agentSettings())]).then(([provider, agents]) => {
      if (!cancelled) {
        setModelProvider(codexDefaults(provider ?? null, agents ?? null));
      }
    });

    return () => {
      cancelled = true;
    };
  }, [props.projectId, props.sessionId, reportError]);

  // 会话上下文：查不到时如实显示原因并可重试，不当成「没有关联需求」（需求 R2）。
  useEffect(() => {
    let cancelled = false;
    setContext((current) => (current.status === "ready" && current.value.sessionId === props.sessionId ? current : { status: "loading" }));
    void api
      .getSessionContext(props.sessionId)
      .then((value) => {
        if (!cancelled) setContext({ status: "ready", value });
      })
      .catch((cause: unknown) => {
        if (!cancelled) setContext({ status: "error", message: classifyFailure(cause).message });
      });
    return () => {
      cancelled = true;
    };
  }, [props.sessionId, contextAttempt]);
  const retryContext = useCallback(() => setContextAttempt((attempt) => attempt + 1), []);
  /**
   * 会话能不能引用 / 交给别的会话（多 Agent 协作 S7）：关联了 SuDuo 需求或项目的会话才有读会话的工具；
   * 本机会话没有，引用了 Agent 也读不了，就不给入口。
   */
  const referencesSessions = context.status === "ready" && context.value.kind !== "none" && context.value.contextMode !== "legacy";
  /** 能不能在输入框 @ Agent 委派（多 Agent 协作 S8）：主会话才行（子会话、评审会话、试做会话不能委派，R2）。 */
  const canDelegate =
    referencesSessions && session !== null && session.kind === "normal" && session.relation !== "delegate" && session.relation !== "review" && session.relation !== "trial";
  /**
   * 共享到需求（多 Agent 协作 S11）：需求会话才能发布交接包、评审报告、会话快照（挂在需求上）；从 Lark 行开的会话同样可以，
   * 挂在这一行上（需求看板接入 Lark X5，需求 4.9）；房间任务会话不给。
   * 团队服务器还不支持时发布会报错说明（会话页不包 QueryClientProvider，不在这里查服务器能力）。
   */
  const canShare =
    context.status === "ready" &&
    (context.value.kind === "requirement" || context.value.kind === "external") &&
    session !== null &&
    session.kind === "normal" &&
    session.state !== "deleted";
  /**
   * 让 Agent 起草交接包：只给有 handoff_submit 的主会话（子会话、评审、试做没有这个工具；旧版上下文的会话也没有）。
   * 在 S11 之前建的线程里也没有：消息里写明没有工具就直接在回复里写，另有「手写交接包」兜底（R13）。
   */
  const canAgentHandoff =
    canShare && context.status === "ready" && context.value.contextMode !== "legacy" && session.relation !== "delegate" && session.relation !== "review" && session.relation !== "trial";
  const shareActions = useMemo(() => ({ canPublish: canShare, openDraft: (draftId: string) => setOpenDraftId(draftId) }), [canShare]);
  /** 替用户发一条请 Agent 调 handoff_submit 的消息：只入队（经调度，时间线可见），不顺带恢复暂停中的队列。 */
  const requestHandoff = () => {
    setQueue((current) => enqueueItem(current, { id: crypto.randomUUID(), text: t.collab.share.makeHandoffMessage, attachmentIds: [] }));
    if (queue.status === "paused") showMessage(t.collab.share.handoffQueuedPaused, "info");
  };
  /**
   * 交付收尾（知识库 K2-4，KW1–KW4）：替用户发一条请 Agent 做收尾的话——先查清楚、列出打算做的事，等人逐项确认再动手。
   * 和交接包同一种做法：只入队（经调度，时间线可见），SuDuo 自己不改文档。委派子会话、评审、试做没有这个入口。
   */
  const canWrapUp = canShare && context.status === "ready" && session.relation !== "delegate" && session.relation !== "review" && session.relation !== "trial";
  const requestWrapUp = () => {
    setQueue((current) => enqueueItem(current, { id: crypto.randomUUID(), text: t.projectKnowledge.wrapUp.message, attachmentIds: [] }));
    showMessage(queue.status === "paused" ? t.collab.share.handoffQueuedPaused : t.projectKnowledge.wrapUp.queued, "info");
  };
  /**
   * 项目 AI 规范（S11）：会话用的版本与项目当前版本，有新版本时提示、一键应用；协作记录上报的开关。
   * 不用 useQuery（会话页的部分外壳不包 QueryClientProvider），进会话时取一次。
   */
  const linkedProject = context.status === "ready" && context.value.kind !== "none";
  /** 提示只给主会话（委派的子会话、评审、试做、已删除的不提示：它们跟着发起的会话走）。 */
  const rulesNoticeFor =
    linkedProject && session !== null && session.kind === "normal" && session.state !== "deleted" && session.relation !== "delegate" && session.relation !== "review" && session.relation !== "trial";
  const [rulesStatus, setRulesStatus] = useState<SessionAiRulesDto | null>(null);
  const [reporting, setReporting] = useState<boolean | null>(null);
  /** 每次取规范状态（与应用）的序号：晚到的旧结果不盖掉新的（比如应用的回包之后才回来的重取）。 */
  const rulesRequest = useRef(0);
  /**
   * 进会话时取一次；项目成员随时可能存新版本，回到这个窗口时再取（会话页不接云端事件）。重取不先清空，
   * 免得提示条闪一下、打开着的查看对话框被卸掉；focus 与 visibilitychange 一起来时只取一次。
   */
  useEffect(() => {
    setRulesStatus(null);
    if (!rulesNoticeFor) return;
    const load = () => {
      const request = ++rulesRequest.current;
      void Promise.resolve()
        .then(() => api.getSessionAiRules(props.sessionId))
        .then((status) => {
          if (rulesRequest.current === request) setRulesStatus(status);
        })
        .catch(() => undefined);
    };
    load();
    let last = Date.now();
    const refresh = () => {
      if (document.visibilityState !== "visible" || Date.now() - last < 2000) return;
      last = Date.now();
      load();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      rulesRequest.current += 1;
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [rulesNoticeFor, props.sessionId]);
  useEffect(() => {
    setReporting(null);
    let cancelled = false;
    if (canShare) {
      void Promise.resolve()
        .then(() => api.getAiActivityReporting(props.sessionId))
        .then((state) => {
          if (!cancelled) setReporting(state.enabled);
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
    };
  }, [canShare, props.sessionId]);
  const applyRules = async (version: number) => {
    try {
      rulesRequest.current += 1;
      const next = await api.applySessionAiRules(props.sessionId, version);
      rulesRequest.current += 1;
      setRulesStatus(next);
      if (next.used !== null) showMessage(t.collab.share.rulesNotice.applied(next.used), "success");
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: t.collab.share.rulesNotice.failed });
    }
  };
  const toggleReporting = () => {
    if (reporting === null) return;
    void api
      .setAiActivityReporting(props.sessionId, !reporting)
      .then((state) => setReporting(state.enabled))
      .catch((cause: unknown) => reportError(cause, "action"));
  };
  /** 手写交接包：新起一份空的草稿，直接打开发布对话框。 */
  const writeHandoff = () => {
    void api
      .createManualHandoff(props.sessionId)
      .then((draft) => setOpenDraftId(draft.id))
      .catch((cause: unknown) => reportError(cause, "action"));
  };
  /**
   * 共享到讨论（讨论与会话互通 C1）：只在未归档的主会话（需求会话、项目会话，排除子会话、评审、试做、房间任务、已删除、已归档与无项目会话）
   * 且云端功能标志 session_shares_v1 开启时出现。
   */
  const isMainSession =
    session !== null &&
    session.kind === "normal" &&
    session.state !== "deleted" &&
    session.state !== "archived" &&
    session.relation !== "delegate" &&
    session.relation !== "review" &&
    session.relation !== "trial";
  const remoteProjectId = context.status === "ready" ? context.value.remoteProjectId : null;
  const canShareToRoom =
    props.sessionSharesEnabled === true &&
    isMainSession &&
    context.status === "ready" &&
    context.value.kind !== "none" &&
    remoteProjectId !== null;
  /** 手动分享会话内容到讨论（讨论与会话互通 S3）：判断口径与 canShareToRoom 一致，看 room_share_cards_v1。 */
  const canShareCards =
    props.roomShareCardsEnabled === true &&
    isMainSession &&
    context.status === "ready" &&
    context.value.kind !== "none" &&
    remoteProjectId !== null;
  const roundTurnSignature = useMemo(
    () =>
      projection.timeline
        .filter((entry) => entry.kind === "turn")
        .map((entry) => `${entry.turn.id}:${entry.turn.turnId ?? ""}:${entry.turn.status}`)
        .join("|"),
    [projection.timeline],
  );
  useEffect(() => {
    if (!canShareCards) {
      setSessionRounds([]);
      return;
    }
    const request = ++sessionRoundsRequest.current;
    void Promise.resolve()
      .then(() => api.listSessionRounds(props.sessionId))
      .then((response) => {
        if (sessionRoundsRequest.current === request) setSessionRounds(response.items);
      })
      .catch(() => undefined);
    return () => {
      sessionRoundsRequest.current += 1;
    };
  }, [canShareCards, props.sessionId, roundTurnSignature]);
  const refreshRoomShares = useCallback(() => {
    if (!canShareToRoom) return;
    const request = ++roomSharesRequest.current;
    void Promise.resolve()
      .then(() => api.listSessionRoomShares(props.sessionId))
      .then((response) => {
        if (roomSharesRequest.current === request) setRoomShares(response.items);
      })
      .catch(() => undefined);
  }, [canShareToRoom, props.sessionId]);
  /**
   * 进会话时取一次；悬浮讨论窗口的共享面板或别处可能开、关这个会话的共享，回到这个窗口时再取（会话页不接云端事件）。
   * 重取不先清空，免得横幅闪一下；focus 与 visibilitychange 一起来时只取一次。
   */
  useEffect(() => {
    setRoomShares([]);
    if (!canShareToRoom) return;
    refreshRoomShares();
    let last = Date.now();
    const refresh = () => {
      if (document.visibilityState !== "visible" || Date.now() - last < 2000) return;
      last = Date.now();
      refreshRoomShares();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      roomSharesRequest.current += 1;
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [canShareToRoom, props.sessionId, refreshRoomShares]);
  /** 横幅里有到期时间的共享，到最早那条的到期时刻再取一次，让过期的共享及时撤掉。 */
  useEffect(() => {
    if (!canShareToRoom) return;
    const now = Date.now();
    let nextExpiry: number | null = null;
    for (const share of listedActiveShares(roomShares)) {
      const raw = share.remote?.expiresAt;
      if (raw == null) continue;
      const at = Date.parse(raw);
      if (!Number.isFinite(at) || at <= now) continue;
      if (nextExpiry === null || at < nextExpiry) nextExpiry = at;
    }
    if (nextExpiry === null) return;
    const timer = window.setTimeout(() => {
      refreshRoomShares();
    }, Math.min(nextExpiry - now, 2_147_483_647));
    return () => {
      window.clearTimeout(timer);
    };
  }, [canShareToRoom, props.sessionId, roomShares, refreshRoomShares]);
  const needProjectRooms = shareToRoomOpen || shareCardTarget !== null;
  useEffect(() => {
    if (!needProjectRooms || remoteProjectId === null) return;
    let cancelled = false;
    setProjectRoomsLoading(true);
    setProjectRoomsError(null);
    void Promise.resolve()
      .then(() => api.listProjectRooms(remoteProjectId))
      .then((response) => {
        if (!cancelled) setProjectRooms(response.items);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setProjectRoomsError(classifyFailure(cause).message);
      })
      .finally(() => {
        if (!cancelled) setProjectRoomsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [needProjectRooms, remoteProjectId]);
  const roomNames = useMemo(
    () => (projectRooms.length === 0 ? undefined : new Map(projectRooms.map((room) => [room.id, room.name] as const))),
    [projectRooms],
  );
  const closeRoomShare = useCallback(
    async (shareId: string) => {
      try {
        await api.closeSessionRoomShare(shareId);
        showMessage(t.sessions.roomShare.dialog.closed, "success");
        refreshRoomShares();
      } catch (cause) {
        reportError(cause, "action");
      }
    },
    [refreshRoomShares, reportError, t],
  );
  const shareMenu =
    canShare || canShareToRoom || canShareCards
      ? {
          ...(canShareToRoom ? { toRoom: () => setShareToRoomOpen(true) } : {}),
          ...(canShareCards ? { roundsToRoom: () => setShareRoundsOpen(true) } : {}),
          ...(canShare
            ? {
                ...(canAgentHandoff ? { handoff: requestHandoff } : {}),
                writeHandoff,
                snapshot: () => setSnapshotOpen(true),
                ...(reporting === null ? {} : { reporting: { enabled: reporting, toggle: toggleReporting } }),
              }
            : {}),
        }
      : undefined;
  /** 会话在独立工作目录（并行试做的 worktree，S10）里干活：检查点是原目录的，不给「回到开始前」。 */
  const isolated = session?.workspacePath !== undefined;
  /** 文件树、预览、用编辑器打开、回答里的路径链接按会话的工作目录找文件（只在独立目录里的会话带上会话）。 */
  const fileScope = isolated ? props.sessionId : undefined;

  const isTrial = session?.relation === "trial";
  useEffect(() => {
    if (!isTrial) return;
    let cancelled = false;
    // 不用 useQuery（同上）；取不到就不显示链接。
    void Promise.resolve()
      .then(() => api.trialOfSession(props.sessionId))
      .then((found) => {
        if (!cancelled) setTrialId(found.trialId);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [isTrial, props.sessionId]);
  const isDelegate = session?.relation === "delegate";
  const [delegatedParentAgent, setDelegatedParentAgent] = useState<string | null>(null);
  useEffect(() => {
    setDelegatedParentAgent(null);
    if (!isDelegate) return;
    let cancelled = false;
    // 不用 useQuery（同上）；子会话里显示「来自 <发起方 Agent>」，取不到时退回成员栏主理名或「来自发起方」。
    void Promise.resolve()
      .then(() => api.delegatedBy(props.sessionId))
      .then((found) => {
        if (!cancelled) setDelegatedParentAgent(found?.item?.parent?.agentName ?? null);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [isDelegate, props.sessionId]);
  // 不用 useQuery：会话页的测试与部分外壳不包 QueryClientProvider（S5 的教训）。能委派时取一次本机 Agent。
  const [delegateAgents, setDelegateAgents] = useState<ReadonlyArray<{ id: string; name: string }>>([]);
  useEffect(() => {
    if (!canDelegate) return;
    let cancelled = false;
    void Promise.resolve()
      .then(() => api.listLocalAgents())
      .then((list) => {
        if (!cancelled) setDelegateAgents(list.agents.filter((agent) => isUsable(agent)).map((agent) => ({ id: agent.id, name: agent.displayName })));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [canDelegate]);
  const delegate = useCallback(
    async (agentId: string, task: string) => {
      await api.startDelegation(props.sessionId, { agentId, task });
      showMessage(t.collab.delegation.started(delegateAgents.find((agent) => agent.id === agentId)?.name ?? agentId), "success");
    },
    [delegateAgents, props.sessionId, t],
  );


  useEffect(() => {
    let cancelled = false;
    const refreshFiles = () => {
      void (fileScope === undefined ? api.listFiles(props.projectId) : api.listFiles(props.projectId, "", fileScope))
        .then((response) => {
          if (!cancelled) {
            setFiles((current) => ({ ...current, "": response.entries }));
          }
        })
        .catch(() => undefined);
    };
    refreshFiles();

    const refresh = () => {
      refreshFiles();
      void refreshChanges(props.sessionId, setChanges, setChangeStats).catch(
        () => undefined,
      );
    };
    // EventSource 带不了请求头：界面语言放在地址上（语言切换后整页重建，按新语言重连）。
    // 页面隐藏超过 10 秒自动断开，回到前台重连并刷新一次文件列表与改动。
    const watcher = openVisibleEventSource({
      url: () =>
        withLocaleParam(`/api/v1/projects/${encodeURIComponent(props.projectId)}/files/watch`),
      onConnect: (next, { reconnected }) => {
        next.addEventListener("workspace.changed", refresh);
        // 连不上时看一眼是不是本机口令失效了（ADR-0026；EventSource 拿不到状态码）。
        next.onerror = () => void probeLocalAuth();
        if (reconnected) {
          refresh();
        }
      },
    });
    return () => {
      cancelled = true;
      watcher.close();
    };
  }, [props.projectId, props.sessionId, fileScope]);

  useEffect(() => {
    if (carriedSessionId.current !== props.sessionId) setApprovals([]);
    setChanges([]);
    setEvents([]);
    // 语言切换重建：从重建前收到的事件接着来（本地缓存晚 300ms 才写，可能缺最后几条）。
    const fromCarry = carriedSessionId.current === props.sessionId && carried !== undefined && carried.events.length > 0;
    const cached = fromCarry ? carried.events : loadEventCache(props.sessionId);
    // 缓存存的是最新的一段连续窗口：它第一条之前的记录还没取（session/history-loader.ts）。
    const firstCached = cached.at(0);
    const knownHoles: HistoryHole[] = fromCarry
      ? carried.historyHoles
      : firstCached === undefined
        ? []
        : [{ after: 0, before: firstCached.seq }];
    setEvents(cached);
    setHistoryHoles(knownHoles);
    setHistoryStatus("loading");
    void refreshApprovals(props.sessionId, setApprovals).catch(() => undefined);
    void refreshChanges(props.sessionId, setChanges, setChangeStats).catch(
      () => undefined,
    );

    let cancelled = false;
    /** 实时与追平取到的事件共用的后续动作（历史补齐的不走这里）。 */
    const noteRecovery = (event: EventEnvelope<string, JsonValue>) => {
      if (
        event.type === "runtime.recovery-required" &&
        Date.now() - event.ts < RECOVERY_BANNER_FRESH_MS
      ) {
        setPersistentError(messagesFor(currentLocale()).conversation.runtime.recovered);
      }
    };
    // 会话自动改了名（需求「会话自动命名」）：以会话接口为准重取（取到旧的改名事件也不会盖掉之后人改的名），会话头与列表跟着变。
    const refreshTitle = () => {
      void api
        .getSession(props.sessionId)
        .then((fresh) => {
          if (cancelled) return;
          setSession(fresh);
          onSessionChangedRef.current?.(fresh);
        })
        .catch(() => undefined);
    };
    // 追平取到的那一页里有没有审批 / 改动相关的事件：有的话建连时各刷新一次（见 onConnect）。
    const caughtUp = { approvals: false, changes: false };
    const loader = createSessionHistoryLoader({
      fetchPage: (input, signal) => api.sessionEventsHistory(props.sessionId, input, { signal }),
      apply: (incoming, kind, holes) => {
        setEvents((current) => mergeSessionEvents(current, incoming));
        setHistoryHoles(holes);
        if (kind === "latest") {
          // 追平取到的是打开之前、或离开期间发生的事：它们不经实时入口（accept），这里补上同样的后续动作。
          for (const event of incoming) {
            noteRecovery(event);
            if (touchesApprovals(event.type)) caughtUp.approvals = true;
            if (touchesChanges(event.type)) caughtUp.changes = true;
          }
          if (incoming.some((event) => event.type === "session.title-updated")) refreshTitle();
        }
      },
      onStatus: (status) => {
        if (!cancelled) setHistoryStatus(status);
      },
      whenIdle: () => waitForScrollRest(() => scrollActivity.current),
      lastSeq: cached.at(-1)?.seq ?? 0,
      holes: knownHoles,
    });
    historyLoaderRef.current = loader;

    const accept = (raw: Event) => {
      let event: EventEnvelope<string, JsonValue>;
      try {
        event = JSON.parse(
          (raw as MessageEvent<string>).data,
        ) as EventEnvelope<string, JsonValue>;
      } catch {
        return;
      }
      loader.noteLive(event.seq);
      setEvents((current) => mergeSessionEvents(current, [event]));
      // 只有经这条实时入口、且已过回放边界收到的 turn.started 才建本地计时锚点。
      setTiming((current) => onLiveEvent(current, event, Date.now()));
      if (touchesApprovals(event.type)) {
        void refreshApprovals(props.sessionId, setApprovals);
      }
      if (touchesChanges(event.type)) {
        void refreshChanges(props.sessionId, setChanges, setChangeStats);
      }
      noteRecovery(event);
      if (event.type === "session.title-updated") refreshTitle();
    };

    const streamHandle: VisibleEventSourceHandle = openVisibleEventSource({
      url: () =>
        withLocaleParam(
          `/api/v1/sessions/${encodeURIComponent(props.sessionId)}/events?after=${String(loader.lastSeq())}`,
        ),
      // 先最新，后更早：每次建连（首次打开、从后台回来）先经历史接口一次取回手里最后一条之后的内容，
      // 再从账本当时的最后一条接实时；更早的记录接上实时之后在后台从新到旧补。
      beforeConnect: async () => {
        try {
          await loader.catchUp();
        } catch {
          // 历史接口取不到：退回 SSE 从手里最后一条之后逐条重放，会话照样能用。
        }
        if (!cancelled) loader.fill();
      },
      onConnect: (next, { reconnected }) => {
        for (const type of EVENT_TYPES) {
          next.addEventListener(type, accept);
        }
        // 回放边界控制帧：不合并进事件、不进缓存；之后实时到达的 turn.started 才计时。
        next.addEventListener(STREAM_LIVE_CONTROL, () => setTiming(onStreamLive));
        // 连接出错后浏览器会自动重连并从断开处回放：边界作废，等下一个 stream.live。
        next.onerror = () => {
          setTiming(onStreamReset);
          // EventSource 拿不到状态码：问一次是不是本机口令失效了（ADR-0026）。
          void probeLocalAuth();
        };
        // 后台断开期间审批状态或工作区改动可能变化：事件已经追平，顺带刷新审批与改动。
        // 首次建连也可能要刷：打开时那次刷新发出之后、追平那一页取回之前进来的审批 / 改动事件，
        // 随历史页到达、不会再经实时入口触发——不刷的话那张审批卡要等到下一条相关事件才出现。
        if (reconnected || caughtUp.approvals) {
          void refreshApprovals(props.sessionId, setApprovals).catch(() => undefined);
        }
        if (reconnected || caughtUp.changes) {
          void refreshChanges(props.sessionId, setChanges, setChangeStats).catch(() => undefined);
        }
        caughtUp.approvals = false;
        caughtUp.changes = false;
      },
      onDisconnect: () => {
        setTiming(onStreamReset);
      },
    });
    return () => {
      cancelled = true;
      loader.dispose();
      if (historyLoaderRef.current === loader) historyLoaderRef.current = null;
      streamHandle.close();
    };
  }, [props.sessionId]);

  useEffect(() => {
    if (events.length === 0) {
      return;
    }
    const timer = window.setTimeout(
      // 只存连续窗口：还没补上的缺口另一侧的事件不进缓存，下次打开据缓存第一条知道哪里还没取。
      () => saveEventCache(props.sessionId, events, contiguousFromOf(historyHoles)),
      300,
    );
    return () => window.clearTimeout(timer);
  }, [events, historyHoles, props.sessionId]);

  const retryHistory = useCallback(() => {
    historyLoaderRef.current?.fill();
  }, []);

  const toggleDirectory = async (path: string) => {
    const next = new Set(expanded);
    if (next.has(path)) {
      next.delete(path);
      setExpanded(next);
      return;
    }
    next.add(path);
    setExpanded(next);
    if (!files[path]) {
      try {
        const response = fileScope === undefined ? await api.listFiles(props.projectId, path) : await api.listFiles(props.projectId, path, fileScope);
        setFiles((current) => ({ ...current, [path]: response.entries }));
      } catch (cause) {
        reportError(cause, "region");
      }
    }
  };

  /** 项目外的路径（会话回答里生成文件与项目外路径可点击）走本机只读接口，面板里只给「文件管理器」。会话附件始终落在主项目根目录。 */
  const openPreview = async (path: string, line: number | null = null) => {
    setDrawerLoading(true);
    const scope = path.startsWith(".suduo/attachments/") ? undefined : fileScope;
    try {
      setDrawer({
        mode: "preview",
        content: isLocalPath(path)
          ? await api.readLocalFile(path)
          : scope === undefined
            ? await api.readFile(props.projectId, path)
            : await api.readFile(props.projectId, path, scope),
        line,
      });
    } catch (cause) {
      setDrawer({ mode: "fallback", path, message: messageOf(cause) });
    } finally {
      setDrawerLoading(false);
    }
  };

  const openDiff = async (path: string) => {
    setDrawerLoading(true);
    try {
      setDrawer({
        mode: "diff",
        diff: await api.diff(props.sessionId, path),
      });
    } catch (cause) {
      if (phone) {
        setDrawer({ mode: "fallback", path, message: messageOf(cause) });
      } else {
        reportError(cause, "region");
      }
    } finally {
      setDrawerLoading(false);
    }
  };

  // 手机档 URL 与文件查看器同步：`&file=` 出现时加载对应 diff / preview，消失时关闭文件页。
  const openPreviewSyncRef = useRef(openPreview);
  openPreviewSyncRef.current = openPreview;
  const drawerRef = useRef(drawer);
  drawerRef.current = drawer;
  const openDiffSyncRef = useRef(openDiff);
  openDiffSyncRef.current = openDiff;
  useEffect(() => {
    if (!phone) {
      loadedMobileTargetRef.current = null;
      return;
    }
    if (mobileUrl.file === null || mobileUrl.panel === null) {
      loadedMobileTargetRef.current = null;
      setDrawer(null);
      setDrawerLoading(false);
      return;
    }
    if (mobileUrl.view === "patch") {
      // patch 内容在内存里由审批坞直接写入 drawer，无需按路径拉接口；刷新后内存里没有了，就退回检查面板列表，不停在空白页。
      if (drawerRef.current?.mode !== "patch") {
        writeMobileInspectorUrl((params) => {
          params.delete("file");
          params.delete("fileView");
        }, "replace");
      }
      return;
    }
    const desiredMode: "diff" | "preview" =
      mobileUrl.view === "diff" || (mobileUrl.view === null && mobileUrl.panel === "changes") ? "diff" : "preview";
    const line =
      desiredMode === "preview" && pendingMobileLineRef.current?.path === mobileUrl.file
        ? pendingMobileLineRef.current.line
        : null;
    const targetKey = `${props.sessionId}\0${desiredMode}\0${mobileUrl.file}\0${String(line ?? "")}`;
    if (loadedMobileTargetRef.current === targetKey) {
      return;
    }
    loadedMobileTargetRef.current = targetKey;
    if (desiredMode === "diff") {
      void openDiffSyncRef.current(mobileUrl.file);
    } else {
      void openPreviewSyncRef.current(mobileUrl.file, line);
    }
  }, [phone, props.sessionId, mobileUrl.panel, mobileUrl.file, mobileUrl.view]);

  const systemOpen = (path: string, mode: SystemOpenTarget) => {
    // 项目外的文件只读：只能在文件管理器里显示（R3），预览面板也只给这一项。会话附件始终落在主项目根目录。
    const scope = path.startsWith(".suduo/attachments/") ? undefined : fileScope;
    const opening = isLocalPath(path)
      ? api.revealLocalPath(path)
      : scope === undefined
        ? api.openFile(props.projectId, path, mode)
        : api.openFile(props.projectId, path, mode, null, scope);
    void opening.catch((cause: unknown) => reportError(cause, "action"));
  };

  const decideApproval = async (
    approval: ApprovalDto,
    decision: ApprovalDecisionInput,
    optionId?: string,
  ) => {
    try {
      // 审批记录由事件（approval.resolved）进时间线，这里只刷新待处理列表。
      await (optionId === undefined ? api.decideApproval(approval.id, decision) : api.decideApproval(approval.id, decision, optionId));
      await refreshApprovals(props.sessionId, setApprovals);
    } catch (cause) {
      reportError(cause, "action");
    }
  };

  /**
   * 「回到开始前」：取这一轮开始时最近的检查点（回合前自动存档通常就在开始前一刻）。
   * 不是这一轮的自动存档时照实说明它是哪一个、什么时候的，由人决定（ADR-0004：告知而不是拦）。
   */
  const [restoreTarget, setRestoreTarget] = useState<{ checkpoint: GitCheckpointDto; ownAuto: boolean } | null>(null);
  const restoreBefore = async (turn: TurnTimeline) => {
    try {
      const { items } = await api.gitCheckpoints(props.projectId);
      const candidate = items
        .filter((checkpoint) => checkpoint.ts <= turn.startedTs + 2_000)
        .sort((left, right) => right.ts - left.ts)[0];
      if (candidate === undefined) {
        setPersistentError(text.noCheckpoint, "stale_state");
        return;
      }
      const ownAuto = candidate.auto && turn.startedTs - candidate.ts <= 120_000;
      setRestoreTarget({ checkpoint: candidate, ownAuto });
    } catch (cause) {
      reportError(cause, "action");
    }
  };
  const confirmRestore = async () => {
    const target = restoreTarget;
    setRestoreTarget(null);
    if (target === null) return;
    try {
      await api.gitRestore(props.projectId, target.checkpoint.hash);
      await refreshChanges(props.sessionId, setChanges, setChangeStats);
      showMessage(text.restored, "success");
    } catch (cause) {
      reportError(cause, "action");
    }
  };

  /** Codex 报回的是绝对路径：换成会话工作目录（独立目录里的会话是它的 worktree）内的相对路径再查改动；不在里面的说清楚。 */
  const workRoot = session?.workspacePath ?? projectRoot;
  const openChange = (path: string) => {
    const relative = toProjectPath(path, workRoot);
    if (relative === null) {
      setPersistentError(text.outsideProject(path), "stale_state");
      return;
    }
    if (phone) {
      openMobileFile("changes", relative, "diff");
      return;
    }
    void openDiff(relative);
  };
  const displayPath = (path: string) => displayProjectPath(path, workRoot);
  /**
   * 回答里的项目文件链接（需求 4.6；会话回答里的文件路径可点击）：单击在右侧文件面板打开并定位到行；
   * ⌘ / Ctrl 单击用本机编辑器打开（有 VS Code 时跳到行，没有就用系统默认应用）。
   * 行内代码与正文里的路径先经本机确认文件存在再变成链接，确认结果按项目缓存。
   * 项目外的路径与目录（会话回答里生成文件与项目外路径可点击）：项目外的文件单击只读预览、⌘ 点击在文件管理器里显示；
   * 目录单击在文件管理器里打开（程序包只显示位置，R4）。
   */
  const openPreviewRef = useRef(openPreview);
  openPreviewRef.current = openPreview;
  const openTargetsRef = useRef(openTargets);
  openTargetsRef.current = openTargets;
  const fileExistence = useMemo(
    () =>
      new FileExistenceStore((paths) =>
        checkProjectAndLocal(
          paths,
          isLocalPath,
          (inside) => {
            if (fileScope === undefined) {
              return api.existingFiles(props.projectId, inside);
            }
            const attachmentPaths = inside.filter((entry) => entry.startsWith(".suduo/attachments/"));
            const scopedPaths = inside.filter((entry) => !entry.startsWith(".suduo/attachments/"));
            if (attachmentPaths.length === 0) {
              return api.existingFiles(props.projectId, scopedPaths, fileScope);
            }
            if (scopedPaths.length === 0) {
              return api.existingFiles(props.projectId, attachmentPaths);
            }
            return Promise.all([
              api.existingFiles(props.projectId, attachmentPaths),
              api.existingFiles(props.projectId, scopedPaths, fileScope),
            ]).then(([att, scoped]) => ({
              files: [...att.files, ...scoped.files],
              directories: [...att.directories, ...scoped.directories],
            }));
          },
          (local) => api.existingLocalPaths(local),
        ),
      ),
    [props.projectId, fileScope],
  );
  const remote = isRemote();
  const markdownLinks = useMemo<MarkdownLinkHandlers>(
    () => ({
      projectRoot: workRoot,
      projectId: props.projectId,
      ...(fileScope === undefined ? {} : { sessionId: fileScope }),
      remote,
      files: fileExistence,
      onOpenPath: (path, line, options) => {
        if (phone) {
          if (options?.directory === true) return;
          const targetPanel: SidePanelTab = changesRef.current.some((item) => item.path === path) ? "changes" : "files";
          openMobileFile(targetPanel, path, "preview", line);
          return;
        }
        if (remote) {
          // 远程时目录不可点；⌘ / Ctrl 点击也按普通单击走右栏预览。
          if (options?.directory === true) return;
          void openPreviewRef.current(path, line);
          return;
        }
        const local = isLocalPath(path);
        const scope = path.startsWith(".suduo/attachments/") ? undefined : fileScope;
        if (options?.directory === true || (local && options?.external === true)) {
          const opening = local
            ? api.revealLocalPath(path)
            : api.openFile(props.projectId, path, opensAsFolder(path) ? "open" : "reveal", null, scope);
          void opening.catch((cause: unknown) => reportError(cause, "action"));
          return;
        }
        if (options?.external === true) {
          const mode = openTargetsRef.current.includes("vscode") ? "vscode" : "open";
          void (scope === undefined ? api.openFile(props.projectId, path, mode, line) : api.openFile(props.projectId, path, mode, line, scope)).catch(
            (cause: unknown) => reportError(cause, "action"),
          );
          return;
        }
        void openPreviewRef.current(path, line);
      },
    }),
    [workRoot, fileExistence, props.projectId, fileScope, remote, phone, openMobileFile],
  );
  /** 文件改动审批要改的文件：v2 审批只带 itemId，从时间线里同一 item 的改动卡取。 */
  const changesForApproval = (approval: ApprovalDto): FileChangeEntry[] => {
    const payload = approval.request;
    const request =
      payload !== null && typeof payload === "object" && !Array.isArray(payload) ? payload["request"] : null;
    const itemId =
      request !== null && request !== undefined && typeof request === "object" && !Array.isArray(request) ? request["itemId"] : null;
    if (typeof itemId !== "string") return [];
    for (const entry of projection.timeline) {
      if (entry.kind !== "turn") continue;
      for (const block of entry.turn.blocks) {
        if (block.kind === "file-change" && block.id === `files:${itemId}`) return block.changes;
      }
    }
    return [];
  };

  /** 失败回合的「重试」：把开启这一轮的那句话重新排进队列并恢复队列（失败时队列会暂停）。 */
  const retryTurn = (turn: TurnTimeline) => {
    const message = projection.messages.find(
      (candidate) => candidate.role === "user" && candidate.turnId !== null && candidate.turnId === turn.turnId && candidate.attribution !== "merged",
    );
    if (message === undefined || (message.text.trim() === "" && message.attachments.length === 0)) {
      setPersistentError(text.retryMissing, "stale_state");
      return;
    }
    const skillName = message.skills[0];
    const skill = skillName === undefined ? undefined : skills.find((candidate) => candidate.name === skillName);
    const retryAttachments: QueueAttachmentMeta[] = (message.attachmentItems ?? []).flatMap((item): QueueAttachmentMeta[] => {
      if (item.kind === "local-file") {
        return [
          {
            id: item.attachmentId,
            kind: "file",
            fileName: item.fileName,
            mediaType: item.mediaType,
            ...(item.size === undefined ? {} : { size: item.size }),
          },
        ];
      }
      if (item.kind === "local-image") {
        return [
          {
            id: item.attachmentId,
            kind: "image",
            ...(item.fileName ? { fileName: item.fileName } : {}),
          },
        ];
      }
      return [];
    });
    setQueue((current) =>
      resumeQueue(
        enqueueItem(current, {
          id: crypto.randomUUID(),
          text: message.text,
          ...(skill === undefined ? {} : { skill: { name: skill.name, path: skill.path } }),
          attachmentIds: message.attachments,
          ...(retryAttachments.length === 0 ? {} : { attachments: retryAttachments }),
        }),
      ),
    );
  };

  const renameSession = async (title: string) => {
    if (!session || !title || title === session.title) {
      return;
    }
    try {
      const saved = await api.updateSession(session.id, { title });
      setSession(saved);
      props.onSessionChanged?.(saved);
    } catch (cause) {
      reportError(cause, "action");
    }
  };

  // 在会话列表里改了名：会话头跟着变（只在列表标题变化时同步，不会把刚在头部改的名改回去）。
  const listTitle = props.listTitle;
  useEffect(() => {
    if (listTitle === undefined) return;
    setSession((current) => (current === null || current.title === listTitle ? current : { ...current, title: listTitle }));
  }, [listTitle]);

  const mobileBackLabel =
    mobileUrl.panel === "changes"
      ? t.workbench.inspector.tabs.changes
      : mobileUrl.panel === "files"
        ? t.workbench.inspector.tabs.files
        : mobileUrl.panel === "requirement"
          ? t.workbench.inspector.tabs.requirement
          : mobileUrl.panel === "env"
            ? t.workbench.inspector.tabs.env
            : mobileUrl.panel === "members"
              ? t.collab.members.tab
              : t.workbench.viewer.back;

  const inspectorContent =
    drawer === null && drawerLoading ? (
      phone ? (
        <div className="flex h-full min-h-0 flex-col bg-card">
          <header className="shrink-0 border-b border-border bg-card pt-(--safe-top)">
            <div className="flex h-12 items-center gap-1 px-2">
              <button
                type="button"
                onClick={closeMobileFile}
                data-testid="mobile-viewer-back"
                aria-label={t.workbench.viewer.back}
                className="inline-flex min-h-11 min-w-11 shrink-0 items-center gap-0.5 rounded-sm pr-1.5 pl-0.5 text-body font-medium text-foreground outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ChevronLeftIcon className="size-5 shrink-0" aria-hidden="true" />
                <span>{mobileBackLabel}</span>
              </button>
            </div>
          </header>
          <div className="flex items-center gap-2 p-4 text-small text-subtle-foreground" data-testid="drawer-loading" aria-busy="true" role="status">
            <Spinner size="sm" />
            {text.opening}
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-2 p-4 text-small text-subtle-foreground" data-testid="drawer-loading" aria-busy="true" role="status">
          <Spinner size="sm" />
          {text.opening}
        </div>
      )
    ) : drawer !== null ? (
      <Drawer
        state={drawer}
        projectId={props.projectId}
        {...(fileScope === undefined ? {} : { sessionId: fileScope })}
        workRoot={workRoot}
        targets={openTargets}
        {...(phone ? { backLabel: mobileBackLabel } : {})}
        onClose={() => {
          if (phone) {
            closeMobileFile();
          } else {
            setDrawer(null);
          }
        }}
        onSystemOpen={systemOpen}
      />
    ) : session ? (
      <ChangesPanel
        tab={sideTab}
        onTabChange={setSideTab}
        {...(isGroupSession
          ? {
              membersPanel: (
                <MembersPanel
                  sessionId={props.sessionId}
                  activeSessionId={props.sessionId}
                  selectedMember={emptyMemberInfo?.agentId ?? null}
                  routeSearch={routeSearch}
                  delegationSignature={delegationSignature}
                />
              ),
              ...(membersCount === undefined ? {} : { membersCount }),
            }
          : {})}
        requirementPanel={
          <RequirementMaterials
            context={context}
            onRetryContext={retryContext}
            onNavigate={navigateInApp}
            onOpenDoc={(path) => {
              if (phone) {
                openMobileFile("requirement", path, "preview");
              } else {
                void openPreview(path);
              }
            }}
            onWrapUp={canWrapUp ? requestWrapUp : undefined}
          />
        }
        fileTree={
          <RuntimeFileTree
            entries={files[""] ?? []}
            files={files}
            expanded={expanded}
            onToggleDirectory={(path) => void toggleDirectory(path)}
            onPreview={(path) => {
              if (phone) {
                openMobileFile("files", path, "preview");
              } else {
                void openPreview(path);
              }
            }}
          />
        }
        changes={changes}
        additions={changeStats.additions}
        deletions={changeStats.deletions}
        projectId={props.projectId}
        projectRoot={projectRoot}
        {...(session?.workspacePath === undefined ? {} : { isolatedPath: session.workspacePath })}
        running={running > 0}
        openTargets={openTargets}
        onOpen={(path) => {
          if (phone) {
            openMobileFile("changes", path, "diff");
          } else {
            void openDiff(path);
          }
        }}
        onCollapse={() => {
          if (phone) {
            closeMobileInspector();
          } else {
            setSideOpen(false);
          }
        }}
        onSystemOpen={systemOpen}
        onError={setPersistentError}
      />
    ) : null;
  const inspectorVisible = phone
    ? mobileUrl.panel !== null || drawer !== null || drawerLoading
    : drawer !== null || drawerLoading || (sideOpen && session !== null);
  // 并排时记住对话 / 检查面板的宽度（按实际渲染的面板组合分别记）。
  const layout = useDefaultLayout({
    id: "suduo.session.layout",
    panelIds: inspectorVisible && sideBySide ? ["conversation", "inspector"] : ["conversation"],
    storage: safeLocalStorage,
  });
  // 运行时自带的提示（多为模型配置类）收进会话头的提示图标，不进对话流（需求 §4.5）。
  const infoNotices = projection.notices.filter((notice) => notice.level === "info");
  const streamTimeline = useMemo(
    () => projection.timeline.filter((entry) => entry.kind !== "notice" || entry.notice.level !== "info"),
    [projection.timeline],
  );
  const lastUserText = lastManualUserText(projection.messages);
  const leadAgentName =
    session === null ? null : (session.agent?.displayName ?? knownAgentName(session.agentId) ?? session.agentId);
  // 上级被删时成员服务拿子会话自己当「总对话」，那时 lead 是它自己，不能当发起方（成员栏二期）。
  const delegatedFromAgent =
    delegatedParentAgent ?? (isDelegate && membersData != null && membersData.lead.sessionId !== props.sessionId ? membersData.lead.agentName : null);
  // 房间任务会话（ADR-0009）：由房间里的 @ 触发、回答发回房间，会话页只读（只是不给输入入口，服务端不拒绝）。
  const roomTaskSession = session?.kind === "room_task";
  // 会话所属 Agent 的就绪状态（A3，需求 4.5）：没就绪时输入框的位置换成提示卡（原因 + 唯一主动作 + 「仍然开工」）。
  // 不用 useQuery（同上）：进会话时取一次；回合因登录或 Key 失败后再取一次（运行时已把它标成需要登录）。
  const sessionAgentId = session?.agentId ?? null;
  const accessFailures = streamTimeline.filter((entry) => entry.kind === "turn" && entry.turn.error?.access === true).length;
  const [sessionAgent, setSessionAgent] = useState<AgentDto | null>(null);
  useEffect(() => {
    if (sessionAgentId === null) return;
    let cancelled = false;
    void Promise.resolve()
      .then(() => api.listLocalAgentsDetected())
      .then((list) => {
        if (!cancelled) setSessionAgent(list.agents.find((agent) => agent.id === sessionAgentId) ?? null);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [sessionAgentId, accessFailures]);
  /**
   * 点过「仍然开工」收起的卡：记下当时的会话与状态，同一个会话里状态没变就不再出现（变了再出，A3 复核）。
   * 卡放在输入框上方、不替换输入框：草稿、附件、停止与排队都还在。
   */
  const [dismissedReadiness, setDismissedReadiness] = useState<string | null>(null);
  const readinessKey = sessionAgent === null ? null : `${props.sessionId}\n${sessionAgent.id}\n${sessionAgent.status}\n${sessionAgent.reasonCode ?? ""}`;
  const readiness =
    session !== null &&
    sessionAgent !== null &&
    sessionAgent.id === session.agentId &&
    session.state !== "deleted" &&
    needsAttention(sessionAgent) &&
    readinessKey !== dismissedReadiness
      ? sessionAgent
      : null;

  const canSwitchModel =
    session !== null &&
    emptyMemberInfo === null &&
    (session.agent?.capabilities.includes("model_switch") !== false || projection.threadSettings?.model != null);
  const mobileSettingsSummary =
    phone && session !== null
      ? mobileComposerSettingsSummary({
          session,
          provider: modelProvider,
          reported: projection.threadSettings,
          canSwitchModel,
          t,
        })
      : "";

  const conversationSection = (
    <section className="flex h-full min-h-0 min-w-0 flex-1 flex-col" aria-label={text.conversationLabel}>
      {/* 回答里的项目文件链接点开在右侧文件面板（需求 4.6）；查看空闲成员时换成空状态（R5.6）。 */}
      {emptyMemberInfo !== null ? (
        <MemberEmptyState
          agentId={emptyMemberInfo.agentId}
          agentName={emptyMemberInfo.agentName}
          modelKey={emptyMemberInfo.modelKey}
          leadSessionId={emptyMemberInfo.leadSessionId}
          routeSearch={routeSearch}
        />
      ) : (
        <MarkdownLinkContext.Provider value={markdownLinks}>
          <ShareContext.Provider value={shareActions}>
            <ConversationStream
              key={props.sessionId}
              scrollCarryKey={`conversation-scroll:session:${props.sessionId}`}
              timeline={streamTimeline}
              rounds={sessionRounds}
              historyLoading={historyStatus === "loading"}
              historyFailed={historyStatus === "failed"}
              onRetryHistory={retryHistory}
              scrollActivity={scrollActivity}
              now={now}
              leadAgentName={leadAgentName}
              delegatedFromAgent={delegatedFromAgent}
              actions={{
                projectId: props.projectId,
                remoteProjectId,
                ...(roomNames === undefined ? {} : { roomNames }),
                onOpenAttachment: (path) => {
                  if (phone) {
                    openMobileFile("files", path, "preview");
                    return;
                  }
                  setSideOpen(true);
                  void openPreview(path);
                },
                onRevealAttachment: (path) => systemOpen(path, "reveal"),
                onOpenChange: openChange,
                displayPath,
                onViewChanges: () => {
                  if (phone) {
                    openMobilePanel("changes");
                    return;
                  }
                  setDrawer(null);
                  setSideOpen(true);
                  setSideTab("changes");
                },
                // 房间任务会话只读：在这里重试等于私下追问，回答回不到房间；重试在房间消息上做。
                ...(roomTaskSession
                  ? {}
                  : {
                      onRetry: retryTurn,
                      onSwitchModel: () => {
                        if (phone) setMobileSettingsOpen(true);
                        else setModelMenuOpen(true);
                      },
                    }),
                // ADR-0004 红线：还原会覆盖 Codex 正在写的文件，有回合在跑时不提供（与环境页的还原一致）；
                // 在独立工作目录里干活的会话也不提供（检查点是原目录的，还原会改到原目录）。
                ...(running > 0 || isolated ? {} : { onRestoreBefore: (turn: TurnTimeline) => void restoreBefore(turn) }),
                // 认证失败（没登录、Key 无效）：去这家 Agent 详情页的「接入」（A3，需求 4.10）。
                ...(session === null ? {} : { onOpenAccess: () => navigateInApp(settingsHref(agentAccessTarget(session.agentId))) }),
                // 手动分享到讨论与引用到输入框（讨论与会话互通 S3）：仅主会话且 room_share_cards_v1 开启时提供。
                ...(canShareCards
                  ? {
                      onShareTurn: (roundIndex: number) => setShareCardTarget({ kind: "message", roundIndex }),
                      onShareExcerpt: (excerpt) => setShareCardTarget({ kind: "excerpt", ...excerpt }),
                      onQuoteToInput: (selectedText: string, roundIndex: number) => {
                        queuePendingDraft(props.sessionId, formatSessionQuote(selectedText, roundIndex, t));
                      },
                    }
                  : phone && !roomTaskSession
                    ? {
                        onQuoteToInput: (selectedText: string, roundIndex: number) => {
                          queuePendingDraft(props.sessionId, formatSessionQuote(selectedText, roundIndex, t));
                        },
                      }
                    : {}),
              }}
              empty={<EmptyConversation />}
            />
          </ShareContext.Provider>
        </MarkdownLinkContext.Provider>
      )}
      {openDraftId === null ? null : <SharedDraftDialog draftId={openDraftId} onClose={() => setOpenDraftId(null)} />}
      {snapshotOpen ? (
        <SnapshotDialog
          sessionId={props.sessionId}
          onClose={() => setSnapshotOpen(false)}
          onCreated={(draftId) => {
            setSnapshotOpen(false);
            setOpenDraftId(draftId);
          }}
        />
      ) : null}
      <ConfirmDialog
        open={restoreTarget !== null}
        onOpenChange={(open) => !open && setRestoreTarget(null)}
        title={text.restore.title}
        description={
          restoreTarget === null
            ? ""
            : text.restore.description(
                restoreTarget.ownAuto
                  ? text.restore.ownAuto(formatClock(restoreTarget.checkpoint.ts))
                  : text.restore.nearest(checkpointLabel(restoreTarget.checkpoint, t), formatClock(restoreTarget.checkpoint.ts)),
              )
        }
        confirmLabel={text.restore.confirm}
        onConfirm={() => void confirmRestore()}
      />
      <div
        className={cn(
          "shrink-0",
          phone ? "border-t border-border bg-card px-3 pt-2" : "px-6 pb-4",
          // 给消息流留出可滑动的区域。输入框、提示和安全区按实际高度占位，剩下的高度交给审批卡。
          // 横屏长草稿等极矮场景允许底栏整体滚动。输入候选浮层需要向上越过底栏边界。
          pendingApprovals > 0 && emptyMemberInfo === null &&
            "flex max-h-[80%] flex-col overflow-y-auto overscroll-y-contain has-[[role=listbox]]:overflow-visible",
        )}
        style={phone ? { paddingBottom: "calc(var(--keyboard-inset, 0px) + var(--safe-bottom, 0px) + 8px)" } : undefined}
      >
        {emptyMemberInfo !== null ? null : (
          <ApprovalDock
            approvals={approvals}
            agentName={session === null ? null : (session.agent?.displayName ?? (session.agentId === "codex" ? "Codex" : session.agentId))}
            {...(session === null ? {} : { sessionApprovalMode: session.approvalMode })}
            onDecide={decideApproval}
            changesFor={changesForApproval}
            displayPath={displayPath}
            onViewPatch={(change) => {
              const shownPath = displayPath(change.path);
              setDrawer({ mode: "patch", path: shownPath, diff: change.diff, label: text.pendingPatch });
              if (phone) {
                openMobileFile("changes", shownPath, "patch");
              } else {
                setSideOpen(true);
              }
            }}
          />
        )}
        {stopMismatch !== null && (
          <div
            className="mx-auto mb-2 flex w-full max-w-[760px] items-center gap-2 rounded-md bg-muted px-3 py-2 text-small text-foreground"
            data-testid="stop-mismatch-notice"
            role="status"
          >
            <span className="flex-1">{text.stopMismatch.text}</span>
            {projection.runningTurnIds.includes(stopMismatch.runningTurnId) && (
              <Button size="sm" variant="danger-ghost" data-testid="stop-current-turn" onClick={() => stopTurn(stopMismatch.runningTurnId)}>
                {text.stopMismatch.stopCurrent}
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={() => setStopMismatch(null)}>{text.stopMismatch.dismiss}</Button>
          </div>
        )}
        {context.status === "ready" && context.value.contextMode === "legacy" ? (
          <LegacySessionBanner context={context.value} onNavigate={navigateInApp} />
        ) : null}
        {context.status === "ready" && context.value.remoteProjectId !== null && context.value.kind !== "none" && !roomTaskSession ? (
          <LarkSessionBanner external={context.value.kind === "external"} toolUnavailable={larkToolUnavailable} onNavigate={navigateInApp} />
        ) : null}
        {error && (
          <div className="mx-auto mb-2 flex w-full max-w-[760px] items-start gap-2">
            <div className="min-w-0 flex-1">
              <RegionError kind={error.kind} message={error.message} />
            </div>
            <Button size="icon-sm" variant="ghost" aria-label={text.dismissError} onClick={() => setError(null)}>
              <XIcon />
            </Button>
          </div>
        )}
        {roomTaskSession ? (
          <RoomTaskReadonlyNotice roomTask={props.roomTask ?? null} onNavigate={navigateInApp} />
        ) : (
          <>
          {readiness === null ? null : (
            <ReadinessCard
              className="mx-auto mb-2 w-full max-w-[760px]"
              agent={readiness}
              onAgentChange={setSessionAgent}
              onNavigate={(target) => navigateInApp(settingsHref(target))}
              onProceed={() => setDismissedReadiness(readinessKey)}
            />
          )}
          <Composer
            disabled={!session || emptyMemberInfo !== null}
            projectId={props.projectId}
            projectRoot={projectRoot}
            sessionId={props.sessionId}
            skills={skills}
            skillPath={skillPath}
            usage={emptyMemberInfo === null ? projection.usage : null}
            lastUserText={lastUserText}
            joinsRunningTurn={session?.agent?.capabilities.includes("active_turn_guidance") !== false}
            referencesSessions={referencesSessions}
            {...(props.sessionSharesEnabled === true && remoteProjectId !== null
              ? { roomReferences: { remoteProjectId, requirementId: contextRequirement?.remoteRequirementId ?? null } }
              : {})}
            {...(emptyMemberInfo === null ? {} : { placeholder: t.collab.members.empty.composerPlaceholder(emptyMemberInfo.agentName) })}
            {...(canDelegate && emptyMemberInfo === null ? { delegateAgents, onDelegate: delegate } : {})}
            {...(prefill === null || prefill.sessionId !== props.sessionId
              ? {}
              : { initialDraft: prefill.text, draftKey: prefill.key, draftMode: "append" as const })}
            {...(emptyMemberInfo !== null
              ? {}
              : {
                  runState: {
                    status: headStatus,
                    ...(backgroundOnlyCount > 0 ? { backgroundCount: backgroundOnlyCount } : {}),
                    stepText:
                      activeMeta !== undefined
                        ? stepText(activeMeta.currentStep ?? null, t)
                        : projection.backgroundTasks[0] !== undefined
                          ? [projection.backgroundTasks[0].title, projection.backgroundTasks[0].detail].filter(Boolean).join(" · ")
                          : null,
                    elapsedMs,
                    pendingApprovals: approvals.length,
                    stopping:
                      stopping !== null &&
                      (stopping.turnId === "" ? backgroundOnlyCount > 0 : activeTurnId === stopping.turnId),
                    onStop: () => {
                      if (activeTurnId === null) {
                        if (backgroundOnlyCount > 0) stopBackground();
                        return;
                      }
                      // 还有没做完的委派：问一句是否一并停止（需求 4.11 停止级联）。
                      if (activeDelegations > 0) setCascadeTurn(activeTurnId);
                      else stopTurn(activeTurnId);
                    },
                    onJumpToApproval: () => {
                      document.querySelector('[data-testid="approval-card"]')?.scrollIntoView({ behavior: "smooth", block: "center" });
                    },
                  },
                  queue: {
                    items: queue.items,
                    status: queue.status,
                    pausedReason: queue.pausedReason,
                    onEnqueue: (draft) =>
                      setQueue((current) => {
                        const next = enqueueItem(current, {
                          id: crypto.randomUUID(),
                          text: draft.text,
                          ...(draft.skill === undefined ? {} : { skill: draft.skill }),
                          attachmentIds: draft.attachmentIds,
                          ...(draft.attachments === undefined ? {} : { attachments: draft.attachments }),
                        });
                        // 你点的停止还没生效时排进来的：和点停止之前排的一样留着等你决定（点停止那一刻队列是空的，没有进入暂停）。
                        return stopping === null ? next : pauseQueue(next, "user_stop");
                      }),
                    onRemove: (id) => setQueue((current) => removeQueueItem(current, id)),
                    onUpdate: (id, text) => setQueue((current) => updateQueueItem(current, id, text)),
                    onTake: (id) => {
                      const taken = takeQueueItem(queue, id);
                      if (taken.item !== null) {
                        setQueue(taken.state);
                      }
                      return taken.item;
                    },
                    onResume: () => setQueue((current) => resumeQueue(current)),
                  },
                })}
            {...(phone && session !== null && emptyMemberInfo === null
              ? {
                  mobileSettings: {
                    summary: mobileSettingsSummary,
                    onOpen: () => setMobileSettingsOpen(true),
                  },
                }
              : {})}
            settingsSlot={
              session && emptyMemberInfo === null ? (
                <ApprovalModeSwitcher
                  approvalModeLocked={approvalLock.locked}
                  {...(approvalLock.max === undefined ? {} : { maxApprovalMode: approvalLock.max })}
                  session={session}
                  onChange={async (approvalMode) => {
                    try {
                      setSession(await api.updateSession(session.id, { approvalMode }));
                    } catch (cause) {
                      reportError(cause, "action");
                    }
                  }}
                />
              ) : null
            }
            modelSlot={
              // 不支持切换模型的 Agent 不出现模型选择（需求 4.3 / R8）；ACP 的模型要会话报了配置项才知道（A4）。
              // 空闲成员空状态不显示主理的模型切换器（R5.6）。
              canSwitchModel && session !== null ? (
                <SessionModelSwitcher
                  session={session}
                  provider={modelProvider}
                  reported={projection.threadSettings}
                  open={modelMenuOpen}
                  onOpenChange={setModelMenuOpen}
                  onChanged={setSession}
                  onOpenSettings={openSettingsPage}
                  onError={(cause) => reportError(cause, "action")}
                />
              ) : null
            }
            onSkillPath={setSkillPath}
            onError={setPersistentError}
            onOpenAttachment={(relativePath) => {
              if (phone) {
                openMobileFile("files", relativePath, "preview");
              } else {
                void openPreview(relativePath);
              }
            }}
          />
          {phone && session !== null && emptyMemberInfo === null ? (
            <MobileSessionSettingsSheet
              open={mobileSettingsOpen}
              onOpenChange={setMobileSettingsOpen}
              session={session}
              provider={modelProvider}
              reported={projection.threadSettings}
              canSwitchModel={canSwitchModel}
              approvalModeLocked={approvalLock.locked}
              {...(approvalLock.max === undefined ? {} : { maxApprovalMode: approvalLock.max })}
              usage={projection.usage}
              onSessionChange={setSession}
              onError={(cause) => reportError(cause, "action")}
              onOpenSettings={openSettingsPage}
            />
          ) : null}
          </>
        )}
      </div>
    </section>
  );

  return (
    <>
      {canQueryMembers && session !== null ? (
        <SessionMembersSync
          sessionId={props.sessionId}
          delegationSignature={delegationSignature}
          onData={setMembersData}
        />
      ) : null}
      {requestsActive ? (
        <div className="pointer-events-none fixed inset-x-0 top-0 z-50 h-0.5 overflow-hidden" aria-hidden="true">
          <div className="h-full w-1/3 animate-progress bg-primary motion-reduce:animate-none" />
        </div>
      ) : null}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col" data-testid="session-runtime">
        {session ? (
          phone ? (
            <MobileSessionHeader
              session={session}
              status={headStatus}
              {...(backgroundOnlyCount > 0 ? { backgroundTaskCount: backgroundOnlyCount } : {})}
              requirement={headerRequirement}
              projectRoot={session.workspacePath ?? projectRoot}
              notices={infoNotices}
              onRename={(title) => void renameSession(title)}
              onOpenRequirement={() => openMobilePanel("requirement")}
              onOpenInspector={() => openMobilePanel(isGroupSession ? "members" : "changes")}
              onNavigate={navigateInApp}
              {...(session.kind === "normal" && session.state !== "deleted" && referencesSessions ? { onContinue: () => setContinueOpen(true) } : {})}
              {...(session.kind === "normal" && session.state !== "deleted" && session.relation !== "review" && referencesSessions ? { onReview: () => setReviewOpen(true) } : {})}
              {...(trialId === null ? {} : { trialId })}
              {...(session.kind === "normal" && session.state !== "deleted" && session.relation !== "delegate" && session.relation !== "review" && session.relation !== "trial"
                ? {
                    onWorkMode: (saved: SessionDto) => {
                      setSession(saved);
                      props.onSessionChanged?.(saved);
                      void queryClient?.invalidateQueries({ queryKey: sessionMembersQueryKey(props.sessionId) });
                    },
                  }
                : {})}
              {...(shareMenu === undefined ? {} : { onShare: shareMenu })}
            />
          ) : (
            <SessionHeader
              session={session}
              status={headStatus}
              {...(backgroundOnlyCount > 0 ? { backgroundTaskCount: backgroundOnlyCount } : {})}
              requirement={headerRequirement}
              projectRoot={session.workspacePath ?? projectRoot}
              notices={infoNotices}
              inspectorOpen={inspectorVisible}
              onRename={(title) => void renameSession(title)}
              onOpenRequirement={() => {
                setDrawer(null);
                setSideOpen(true);
                setSideTab("requirement");
              }}
              onToggleInspector={toggleInspector}
              {...(props.onExpandSessionList === undefined ? {} : { onExpandList: props.onExpandSessionList })}
              {...(session.kind === "normal" && session.state !== "deleted" && referencesSessions ? { onContinue: () => setContinueOpen(true) } : {})}
              {...(session.kind === "normal" && session.state !== "deleted" && session.relation !== "review" && referencesSessions ? { onReview: () => setReviewOpen(true) } : {})}
              {...(trialId === null ? {} : { trialId })}
              {...(session.kind === "normal" && session.state !== "deleted" && session.relation !== "delegate" && session.relation !== "review" && session.relation !== "trial"
                ? {
                    onWorkMode: (saved: SessionDto) => {
                      setSession(saved);
                      props.onSessionChanged?.(saved);
                      void queryClient?.invalidateQueries({ queryKey: sessionMembersQueryKey(props.sessionId) });
                    },
                  }
                : {})}
              {...(shareMenu === undefined ? {} : { onShare: shareMenu })}
            />
          )
        ) : props.onExpandSessionList === undefined || phone ? null : (
          <div className="flex h-[52px] shrink-0 items-center border-b border-border px-3">
            <Button
              size="icon-sm"
              variant="ghost"
              type="button"
              aria-label={t.conversation.list.expand}
              title={touch ? t.conversation.list.expand : t.conversation.list.expandTitle}
              data-testid="session-list-expand"
              onClick={props.onExpandSessionList}
            >
              <PanelLeftOpenIcon />
            </Button>
          </div>
        )}
        {session && canShareToRoom ? <SessionRoomShareBanner shares={roomShares} onCloseShare={closeRoomShare} /> : null}
        {session?.relation === "delegate" ? <DelegatedBar sessionId={session.id} routeSearch={routeSearch} /> : null}
        {session ? <SessionLinksBar links={session.links} /> : null}
        <RulesNotice status={rulesStatus} onApply={applyRules} />
        {session ? (
          <ContinueSessionDialog session={session} open={continueOpen} onOpenChange={setContinueOpen} />
        ) : null}
        {session ? <ReviewDialog session={session} open={reviewOpen} onOpenChange={setReviewOpen} /> : null}
        {session && canShareToRoom ? (
          <ShareSessionToRoomDialog
            session={session}
            rooms={projectRooms}
            roomsLoading={projectRoomsLoading}
            roomsError={projectRoomsError}
            requirementId={contextRequirement?.remoteRequirementId ?? null}
            externalItemId={contextExternal?.externalItemId ?? null}
            shares={roomShares}
            open={shareToRoomOpen}
            onOpenChange={setShareToRoomOpen}
            onChanged={refreshRoomShares}
          />
        ) : null}
        {session && canShareCards && shareRoundsOpen ? (
          <ShareRoundsPickerDialog
            sessionId={props.sessionId}
            onClose={() => setShareRoundsOpen(false)}
            onConfirm={(rounds) => {
              setShareRoundsOpen(false);
              setShareCardTarget({ kind: "rounds", rounds });
            }}
          />
        ) : null}
        {session && canShareCards && remoteProjectId !== null ? (
          <ShareContentToRoomDialog
            session={session}
            rooms={projectRooms}
            roomsLoading={projectRoomsLoading}
            roomsError={projectRoomsError}
            remoteProjectId={remoteProjectId}
            requirementId={contextRequirement?.remoteRequirementId ?? null}
            externalItemId={contextExternal?.externalItemId ?? null}
            target={shareCardTarget}
            onClose={() => setShareCardTarget(null)}
            onNavigate={navigateInApp}
          />
        ) : null}
        <CascadeStopDialog
          open={cascadeTurn !== null}
          count={activeDelegations}
          onOpenChange={(open) => {
            if (!open) setCascadeTurn(null);
          }}
          onStopThis={() => {
            if (cascadeTurn !== null) stopTurn(cascadeTurn);
          }}
          onStopAll={() => {
            if (cascadeTurn !== null) stopTurn(cascadeTurn);
            void api.cancelAllDelegations(props.sessionId).catch((cause: unknown) => reportError(cause, "action"));
          }}
        />
        {phone ? (
          conversationSection
        ) : (
          <PanelGroup orientation="horizontal" className="min-h-0 flex-1" defaultLayout={layout.defaultLayout} onLayoutChanged={layout.onLayoutChanged}>
            <Panel id="conversation" minSize={420}>
              {conversationSection}
            </Panel>
            {inspectorVisible && sideBySide ? (
              <>
                <PanelSeparator className="w-px bg-border outline-none transition-colors hover:bg-primary data-[separator=active]:bg-primary focus-visible:bg-primary" />
                <Panel id="inspector" defaultSize={400} minSize={320} maxSize={720}>
                  <div className="flex h-full min-w-0 flex-col overflow-hidden bg-card" aria-label={text.inspectorLabel} data-testid="session-inspector">
                    {inspectorContent}
                  </div>
                </Panel>
              </>
            ) : null}
          </PanelGroup>
        )}
        {phone && inspectorVisible ? <MobileInspectorOverlay>{inspectorContent}</MobileInspectorOverlay> : null}
        {!phone && inspectorVisible && !sideBySide ? (
          <InspectorOverlay onClose={() => setSideOpen(false)} viewerOpen={drawer !== null}>
            {inspectorContent}
          </InspectorOverlay>
        ) : null}
      </div>
    </>
  );
}

function RuntimeFileTree(props: {
  entries: FileEntryDto[];
  files: Record<string, FileEntryDto[]>;
  expanded: Set<string>;
  onToggleDirectory(path: string): void;
  onPreview(path: string): void;
  depth?: number;
}) {
  const text = useT().conversation.runtime.fileTree;
  const depth = props.depth ?? 0;
  if (props.entries.length === 0) {
    return depth === 0 ? (
      <p className="m-0 px-3 py-4 text-small text-subtle-foreground">{text.empty}</p>
    ) : (
      <p className="m-0 py-1 text-caption text-subtle-foreground" style={{ paddingLeft: 12 + (depth + 1) * 14 }}>{text.emptyDirectory}</p>
    );
  }
  return (
    <ul className="m-0 flex list-none flex-col p-0" role={depth === 0 ? "tree" : "group"} aria-label={depth === 0 ? text.label : undefined}>
      {props.entries.map((entry) => {
        const directory = entry.type === "directory";
        const open = directory && props.expanded.has(entry.path);
        return (
          <li key={entry.path} role="treeitem" aria-expanded={directory ? open : undefined} aria-selected={false}>
            <button
              type="button"
              className="flex h-7 w-full items-center gap-1.5 rounded-sm pr-2 text-left text-small text-foreground outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset max-md:h-auto max-md:min-h-11 max-md:rounded-none max-md:border-b max-md:border-border max-md:py-2 max-md:pr-3 max-md:text-body max-md:active:bg-muted"
              style={{ paddingLeft: 8 + depth * 14 }}
              title={entry.path}
              onClick={() => (directory ? props.onToggleDirectory(entry.path) : props.onPreview(entry.path))}
            >
              {directory ? (
                <ChevronRightIcon className={cn("size-3.5 shrink-0 text-subtle-foreground transition-transform max-md:size-4", open && "rotate-90")} aria-hidden="true" />
              ) : (
                <span className="size-3.5 shrink-0 max-md:hidden" aria-hidden="true" />
              )}
              {directory ? (
                <FolderLucideIcon className="size-3.5 shrink-0 text-subtle-foreground max-md:size-4" aria-hidden="true" />
              ) : (
                <FileLucideIcon className="size-3.5 shrink-0 text-subtle-foreground max-md:size-4" aria-hidden="true" />
              )}
              <span className="min-w-0 flex-1 truncate max-md:font-mono max-md:text-small">
                <span className="max-md:hidden">{entry.name}</span>
                <span className="hidden max-md:inline">{truncateMiddlePath(entry.name, 30)}</span>
              </span>
              {!directory ? (
                <ChevronRightIcon className="hidden size-4 shrink-0 text-subtle-foreground max-md:block" aria-hidden="true" />
              ) : null}
            </button>
            {open && (
              <RuntimeFileTree
                entries={props.files[entry.path] ?? []}
                files={props.files}
                expanded={props.expanded}
                onToggleDirectory={props.onToggleDirectory}
                onPreview={props.onPreview}
                depth={depth + 1}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** 委派与评审子会话的审批也列在审批坞里（多 Agent 协作 S8/S9），它们的变化经 delegation.updated / review.updated 告知。 */
function touchesApprovals(type: string): boolean {
  return type.startsWith("approval.") || type === "delegation.updated" || type === "review.updated";
}

function touchesChanges(type: string): boolean {
  return type === "file.patch-updated" || type === "workspace.changed";
}

async function refreshApprovals(
  sessionId: string,
  setter: (items: ApprovalDto[]) => void,
) {
  setter((await api.listApprovals(sessionId)).items);
}

async function refreshChanges(
  sessionId: string,
  setter: (items: WorkspaceChange[]) => void,
  setStats: (stats: { additions: number; deletions: number }) => void,
) {
  const response = await api.listChanges(sessionId);
  setter(response.items);
  setStats({ additions: response.additions, deletions: response.deletions });
}

/** 站内跳转：会话画布不依赖路由上下文（测试与内嵌场景），用 history + popstate 通知路由。 */
function navigateInApp(path: string): void {
  window.history.pushState({}, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

/**
 * 旧版需求会话（创建时没有挂 suduo 工具）：输入框上方一行提示，不打断对话（需求 七 · 已有的需求会话）。
 */
function LegacySessionBanner({ context, onNavigate }: { context: SessionContextDto; onNavigate(path: string): void }) {
  const text = useT().conversation.runtime.legacy;
  const href = requirementPageHref(context);
  return (
    <Banner
      tone="info"
      className="mx-auto mb-2 w-full max-w-[760px]"
      data-testid="legacy-session-banner"
      actions={
        href === null ? undefined : (
          <a
            href={href}
            className="rounded-xs font-medium whitespace-nowrap text-primary-text underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="legacy-session-back"
            onClick={(event) => {
              // 新标签 / 新窗口打开交给浏览器；普通点击站内跳转。
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
              event.preventDefault();
              onNavigate(href);
            }}
          >
            {text.back}
          </a>
        )
      }
    >
      {text.text}
    </Banner>
  );
}

/** 房间任务会话「在讨论里查看」：打开对应房间并展开这个话题。 */
function roomThreadHref(task: SessionRoomTaskDto): string {
  return `/p/${encodeURIComponent(task.remoteProjectId)}/rooms/${encodeURIComponent(task.roomId)}?thread=${encodeURIComponent(task.threadRootId)}`;
}

/** 房间任务会话的输入区：换成一行只读说明；知道对应的房间话题时给「在讨论里查看」（同会话列表菜单）。 */
function RoomTaskReadonlyNotice({ roomTask, onNavigate }: { roomTask: SessionRoomTaskDto | null; onNavigate(path: string): void }) {
  const text = useT().conversation.runtime.roomTask;
  const href = roomTask === null ? null : roomThreadHref(roomTask);
  return (
    <div
      className="mx-auto flex w-full max-w-[760px] items-center gap-2 rounded-lg border border-dashed border-border px-3.5 py-3 text-small text-subtle-foreground"
      data-testid="room-task-readonly"
    >
      <LockIcon className="size-4 shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1">{text.text}</span>
      {href === null ? null : (
        <a
          href={href}
          className="shrink-0 rounded-xs font-medium whitespace-nowrap text-primary-text underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={(event) => {
            // 新标签 / 新窗口打开交给浏览器；普通点击站内跳转。
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
            event.preventDefault();
            onNavigate(href);
          }}
        >
          {text.openInRoom}
        </a>
      )}
    </div>
  );
}

function EmptyConversation() {
  const text = useT().conversation.runtime.empty;
  return (
    <div className="flex flex-col items-center gap-2 py-16 text-center">
      <h2 className="m-0 text-section font-semibold text-foreground">{text.title}</h2>
      <p className="m-0 max-w-[420px] text-small text-muted-foreground">
        {text.description({
          skill: <kbd key="skill" className="font-mono">/</kbd>,
          file: <kbd key="file" className="font-mono">@</kbd>,
        })}
      </p>
    </div>
  );
}

/** 本地存储不可用（隐私模式、被禁用）时静默退化为不记忆。 */
const safeLocalStorage = {
  getItem(key: string): string | null {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  setItem(key: string, value: string): void {
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // 记不住宽度不影响使用。
    }
  },
};

/**
 * 手机档全屏检查面板容器：盖在会话页与顶栏之上（z-40，低于弹窗与底部面板 z-60），
 * 顶部返回与标签由内部 ChangesPanel / Drawer 承接。
 */
function MobileInspectorOverlay({ children }: { children: ReactNode }) {
  const t = useT();
  return (
    <div
      className="fixed inset-0 z-40 flex flex-col overflow-hidden bg-background"
      role="region"
      aria-label={t.conversation.runtime.inspectorLabel}
      data-testid="session-inspector"
    >
      {children}
    </div>
  );
}

const SIDE_TAB_STORAGE_KEY = "suduo.session.sideTab";
const MOBILE_LOCATION_EVENT = "suduo:mobile-location";

function readStoredSideTab(): SidePanelTab {
  try {
    const raw = window.localStorage.getItem(SIDE_TAB_STORAGE_KEY);
    if (raw === null) return "changes";
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "string" && (SIDE_PANEL_TABS as readonly string[]).includes(parsed)
      ? (parsed as SidePanelTab)
      : "changes";
  } catch {
    return "changes";
  }
}

/**
 * 右栏标签偏好：电脑 / 平板档读写 localStorage（与原 `usePersistentChoice` 等价）；
 * 手机档完全不读、不写 `suduo.session.sideTab`，改由 URL `?panel=` 驱动。
 */
function useSideTabPreference(phone: boolean): [SidePanelTab, (next: SidePanelTab) => void] {
  const [value, setValue] = useState<SidePanelTab>(() => (phone ? "changes" : readStoredSideTab()));
  const hydratedDesktopRef = useRef(!phone);
  useEffect(() => {
    if (phone || hydratedDesktopRef.current) return;
    hydratedDesktopRef.current = true;
    setValue(readStoredSideTab());
  }, [phone]);
  const save = useCallback((next: SidePanelTab) => {
    setValue(next);
    try {
      window.localStorage.setItem(SIDE_TAB_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // 存储满 / 隐私模式：静默降级为会话内记忆。
    }
  }, []);
  return [value, save];
}

function subscribeMobileSearch(listener: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener("popstate", listener);
  window.addEventListener(MOBILE_LOCATION_EVENT, listener);
  return () => {
    window.removeEventListener("popstate", listener);
    window.removeEventListener(MOBILE_LOCATION_EVENT, listener);
  };
}

function getMobileSearchSnapshot(): string {
  return typeof window === "undefined" ? "" : window.location.search;
}

function parseMobileInspectorUrl(searchStr: string): {
  panel: SidePanelTab | null;
  file: string | null;
  view: "diff" | "preview" | "patch" | null;
} {
  if (searchStr === "") return { panel: null, file: null, view: null };
  const params = new URLSearchParams(searchStr.startsWith("?") ? searchStr.slice(1) : searchStr);
  const rawPanel = params.get("panel");
  const panel =
    rawPanel !== null && (SIDE_PANEL_TABS as readonly string[]).includes(rawPanel)
      ? (rawPanel as SidePanelTab)
      : null;
  const rawFile = params.get("file");
  const file = rawFile !== null && rawFile.trim() !== "" ? rawFile : null;
  const rawView = params.get("fileView");
  const view = rawView === "diff" || rawView === "preview" || rawView === "patch" ? rawView : null;
  return { panel, file, view };
}

function readMobileHistoryLayer(): "panel" | "file" | null {
  if (typeof window === "undefined") return null;
  const state = window.history.state as { mobileInspectorLayer?: unknown } | null;
  if (state?.mobileInspectorLayer === "panel" || state?.mobileInspectorLayer === "file") {
    return state.mobileInspectorLayer;
  }
  return null;
}

function writeMobileInspectorUrl(
  mutate: (params: URLSearchParams) => void,
  mode: "push" | "replace",
  layer?: "panel" | "file",
): void {
  if (typeof window === "undefined") return;
  const params = new URLSearchParams(window.location.search.startsWith("?") ? window.location.search.slice(1) : window.location.search);
  mutate(params);
  const qs = params.toString();
  const nextUrl = `${window.location.pathname}${qs === "" ? "" : `?${qs}`}${window.location.hash}`;
  const currentState =
    window.history.state !== null && typeof window.history.state === "object"
      ? (window.history.state as Record<string, unknown>)
      : {};
  if (mode === "push") {
    // 新条目不能沿用当前条目的路由键与序号：序号加一，返回判断（hasInAppHistory、前进 / 后退方向）才对得上。
    const nextState: Record<string, unknown> = { ...currentState };
    delete nextState["key"];
    delete nextState["__TSR_key"];
    const index = currentState["__TSR_index"];
    nextState["__TSR_index"] = typeof index === "number" ? index + 1 : 1;
    if (layer !== undefined) nextState["mobileInspectorLayer"] = layer;
    window.history.pushState(nextState, "", nextUrl);
  } else {
    window.history.replaceState(currentState, "", nextUrl);
  }
  window.dispatchEvent(new Event(MOBILE_LOCATION_EVENT));
}

/**
 * 窄屏（<1280）时的检查面板：浮在对话上方、会话头之下（不挡会话头的开关）。
 * 打开时焦点移进面板，Esc 收起并把焦点还给之前的位置（技术设计 §6.5）；文件查看器开着时 Esc 先交给它。
 */
function InspectorOverlay({ children, viewerOpen, onClose }: { children: ReactNode; viewerOpen: boolean; onClose(): void }) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    ref.current?.focus({ preventScroll: true });
    return () => previous?.focus({ preventScroll: true });
  }, []);
  return (
    <div
      ref={ref}
      tabIndex={-1}
      className="absolute top-[53px] right-0 bottom-0 z-30 flex w-[min(420px,100%)] flex-col overflow-hidden border-l border-border bg-card shadow-3 outline-none"
      role="region"
      aria-label={t.conversation.runtime.inspectorLabel}
      data-testid="session-inspector"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented || viewerOpen) return;
        const target = event.target;
        if (target instanceof HTMLElement && ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) return;
        event.preventDefault();
        onClose();
      }}
    >
      {children}
    </div>
  );
}
