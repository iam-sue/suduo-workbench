import {
  Fragment,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { SendMessageAccepted, SessionListItemDto, SkillDto } from "@suduo/client-contracts";
import type { RoomDto, RoomMessageDto } from "@suduo/cloud-contracts";
import { api } from "../api/client.js";
import { shouldSubmitOnEnter, useTouchDevice } from "../app/touch.js";
import { formatBytes, formatDuration, isSubPath, messageOf } from "../ui/format.js";
import {
  ArrowUpIcon,
  AtSignIcon,
  CameraIcon,
  ChevronDownIcon,
  FileIcon,
  FileTextIcon,
  HistoryIcon,
  HashIcon,
  ImageIcon,
  ListPlusIcon,
  ListOrderedIcon,
  MessageSquareTextIcon,
  MessagesSquareIcon,
  PaperclipIcon,
  PlusIcon,
  SplitIcon,
  SquareIcon,
  XIcon,
  ZapIcon,
} from "lucide-react";
import { appendDraftText, roomLinkText, sessionLinkText, topicPreviewText } from "../features/sessions/session-links.js";
import type { SessionUiStatus } from "../ui/session-status.js";
import type { ContextUsage } from "../event-projection/timeline.js";
import { useLayoutTier } from "../ui/layout-tier.js";
import { useKeyboardOpen } from "../ui/use-visual-viewport.js";
import {
  BottomSheet,
  BottomSheetContent,
  BottomSheetHeader,
  BottomSheetTitle,
} from "@/components/ui/bottom-sheet";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { ImageLightboxDialog } from "./ImageLightbox.js";
import { VoiceInputButton } from "../features/voice/VoiceInputButton.js";
import { appendDictation } from "../features/voice/append-dictation.js";
import { useVoiceTerms } from "../features/voice/voice-terms.js";
import { useCarried, useCarrySource, useLossCheck, useT } from "../i18n/provider.js";
import {
  buildMessageContent,
  inferAttachmentKind,
  type PausedReason,
  type QueueAttachmentMeta,
  type QueueItem,
  type QueueStatus,
} from "../session/queue.js";
import { loadComposerDraft, saveComposerDraft, settleSentDraft } from "../session/composer-drafts.js";

/**
 * 输入框里的附件草稿：只需要 id 就能发送；size / fileName / kind 用于 chip 显示与区分图片/文件，
 * 从队列取回时可能只有 id（不伪造 AttachmentDto，它的 size 必填）。
 */
export interface DraftAttachment {
  id: string;
  size?: number;
  fileName?: string;
  mediaType?: string;
  kind?: "image" | "file";
}

/** 排队的一份草稿（PR5）：与发送用同一套内容组装；skill 连 name 一起交出去。 */
export interface QueueDraft {
  text: string;
  skill: { name: string; path: string } | undefined;
  attachmentIds: string[];
  attachments?: QueueAttachmentMeta[];
}

/**
 * Composer 收到的队列视图与动作（PR5）。队列状态机与出队都在宿主（SessionRuntime），
 * Composer 只负责布局、入口与把项取回输入框。
 */
export interface ComposerQueue {
  items: readonly QueueItem[];
  status: QueueStatus;
  pausedReason: PausedReason | null;
  onEnqueue(draft: QueueDraft): void;
  onRemove(id: string): void;
  onUpdate(id: string, text: string): void;
  /** 取回：宿主从队列移除并把项交回；Composer 把它填进输入框。 */
  onTake(id: string): QueueItem | null;
  onResume(): void;
}

/**
 * 对话栏运行态（PR3）：状态行 + 停止控件的输入。判定来自 `sessionUiStatus`（与顶栏徽章同一函数），
 * 步骤与时长来自投影和本地计时锚点；这里只负责把它们说成人话，不做任何判定。
 */
export interface ComposerRunState {
  status: SessionUiStatus;
  /** 前台回合已结束、仅剩后台任务在跑时的任务数量。 */
  backgroundCount?: number;
  /** 「正在执行 pnpm test」；没有步骤时为 null。 */
  stepText: string | null;
  /** 本页实时见过该回合开始时才有；null 表示只显示「运行中」，不显示时长。 */
  elapsedMs: number | null;
  pendingApprovals: number;
  /** 已点停止、终态未到：控件禁用并显示「停止中…」。 */
  stopping: boolean;
  onStop(): void;
  onJumpToApproval(): void;
}

/** "/" 与 "@" 触发的选择面板状态。 */
interface PaletteState {
  kind: "skill" | "file";
  query: string;
  tokenStart: number;
  caret: number;
  index: number;
}

interface FileIndexCache {
  status: "loading" | "ready" | "error";
  items: string[];
  truncated: boolean;
}

const PALETTE_LIMIT = 8;
/** 「@」面板里会话最多列几个（其余位置给文件）。 */
const SESSION_PALETTE_LIMIT = 4;
/** 「@」面板里讨论最多列几个、最近的话题最多列几条（讨论与会话互通 S2）。 */
const ROOM_PALETTE_LIMIT = 5;
const ROOM_TOPIC_PALETTE_LIMIT = 5;
const ROOM_CACHE_TTL_MS = 30_000;
const ROOM_TOPIC_SOURCE_LIMIT = 5;
/** 输入框里 @ 的 Agent：`@[Claude Code](suduo://agent/claude-code)`（多 Agent 协作 S8）。 */
const AGENT_HANDLE = /@\[([^\]\n]*)\]\(suduo:\/\/agent\/([a-z0-9-]+)\)/u;

interface ReferableTopic {
  room: RoomDto;
  message: RoomMessageDto;
  opening: string;
  isCurrentRequirement: boolean;
}

interface ReferableRoomsCache {
  rooms: RoomDto[];
  topics: ReferableTopic[];
}

function sortReferableRooms(rooms: readonly RoomDto[], currentReqIds: ReadonlySet<string>): RoomDto[] {
  const rank = (room: RoomDto): number => {
    const archived = room.archivedAt !== null;
    if (!archived && currentReqIds.has(room.id)) return 0;
    if (!archived && room.kind === "project_default") return 1;
    if (!archived) return 2;
    if (currentReqIds.has(room.id)) return 3;
    return 4;
  };
  const activityOf = (room: RoomDto): number => Date.parse(room.lastMessage?.createdAt ?? room.createdAt) || 0;
  return [...rooms].sort((left, right) => rank(left) - rank(right) || activityOf(right) - activityOf(left));
}

/**
 * 切换语言时带过重建的草稿（i18n/carry.ts）：输入框里的字与已传好的图片。
 * maybeSent：切换时正在直接发送、结果没等到的那一段（强制切换才会遇到；别的标签页的切换会等它发完）。
 * 重建后它还留在输入框里，消息却可能已经发出——不替人删（发失败时删掉就丢了），提示先核对再决定。
 */
interface ComposerCarry {
  text: string;
  attachments: DraftAttachment[];
  maybeSent: string | null;
}

export function Composer(props: {
  disabled: boolean;
  projectId: string;
  projectRoot: string;
  sessionId: string;
  skills: SkillDto[];
  skillPath: string;
  /** 外部动作只可预填草稿；发送仍只由用户点击或按 Enter 触发。 */
  initialDraft?: string;
  /** 同一草稿重复触发时递增，确保再次写入并聚焦。 */
  draftKey?: string | number;
  /** 预填草稿的写入方式：默认替换；"append" 时接在已有草稿后面，不覆盖。 */
  draftMode?: "replace" | "append";
  /** 右下角的模型切换器等扩展位（App 层组装，Composer 只管布局）。 */
  modelSlot?: ReactNode;
  onSkillPath(path: string): void;
  /** 当前页面新发消息的 turn，用于仅在该回合完成后解析受控 action 建议。 */
  onMessageAccepted?(accepted: SendMessageAccepted): void;
  onError(message: string): void;
  /** 运行态：不传或 idle/completed/error 时既无状态行也无停止控件。 */
  runState?: ComposerRunState;
  /** 队列（PR5）：不传则没有队列面板与排队入口。 */
  queue?: ComposerQueue;
  /** 底栏左侧的会话级设置（审批档等）。 */
  settingsSlot?: ReactNode;
  /** 上下文用量（用量环）；还没有用量事件时不显示。 */
  usage?: ContextUsage | null;
  /** 输入框为空时按 ↑ 取回的上一条消息。 */
  lastUserText?: string | null;
  /** 「@」面板列不列本机会话（会话有读会话的工具时才列，多 Agent 协作 S7）。 */
  referencesSessions?: boolean;
  /** 「@」面板列不列项目讨论与最近话题（只在有远程项目且 session_shares_v1 开启时传入，讨论与会话互通 S2）。 */
  roomReferences?: {
    remoteProjectId: string;
    requirementId?: string | null;
  };
  /** 可以委派的本机 Agent（多 Agent 协作 S8）：「@」面板里列出，选中后这条消息作为任务交给它。不传时不列。 */
  delegateAgents?: ReadonlyArray<{ id: string; name: string }>;
  /** 消息里 @ 了 Agent：不发给本会话的 Agent，而是开一个委派。 */
  onDelegate?(agentId: string, task: string): Promise<void>;
  /** 点击草稿里的非图片附件 chip 时在右侧预览面板打开。 */
  onOpenAttachment?(relativePath: string): void;
  /** 覆盖默认占位提示（如空闲成员空状态）。 */
  placeholder?: string;
  /**
   * 这个 Agent 能不能在回合进行中接收消息（能力 active_turn_guidance）。运行中的提示据此如实写：能的写「来得及就并入这一轮」，
   * 不能的写「排在这一轮之后」。不传按能处理（老版本本机服务不带 Agent 信息）。
   */
  joinsRunningTurn?: boolean;
  /** 手机档下方「模型 · 档位」摘要行与打开设置面板的回调（由宿主 SessionRuntime 组装）。 */
  mobileSettings?: {
    summary: string;
    onOpen(): void;
  };
}) {
  const t = useT();
  const copy = t.workbench.composer;
  const mobileCopy = t.conversation.mobile.composer;
  const touch = useTouchDevice();
  const phone = useLayoutTier() === "phone";
  const keyboardOpen = useKeyboardOpen();
  const [plusOpen, setPlusOpen] = useState(false);
  const [queueSheetOpen, setQueueSheetOpen] = useState(false);
  const [fallbackSettingsOpen, setFallbackSettingsOpen] = useState(false);
  const carryKey = `composer:${props.sessionId}`;
  const carried = useCarried<ComposerCarry>(carryKey);
  /** 切走前存下的草稿（composer-drafts.ts）：挂上时读一次；切语言带过来的那份优先。 */
  const [stored] = useState(() => loadComposerDraft(props.sessionId));
  const [text, setText] = useState(carried?.text ?? stored?.text ?? "");
  // 语音输入（需求：语音输入）：转写出的文字接到输入框已有内容后面，不自动发。
  const voiceTerms = useVoiceTerms(
    props.roomReferences === undefined || props.roomReferences.remoteProjectId === "" ? null : props.roomReferences.remoteProjectId,
  );
  const voiceInput = (
    <VoiceInputButton terms={voiceTerms} disabled={props.disabled} onText={(dictated) => setText((current) => appendDictation(current, dictated))} />
  );
  const [attachments, setAttachments] = useState<DraftAttachment[]>(carried?.attachments ?? stored?.attachments ?? []);
  const [maybeSent, setMaybeSent] = useState<string | null>(carried?.maybeSent ?? null);
  /** 正在直接发送的那一段（结果回来前）。 */
  const sendingText = useRef<string | null>(null);
  useCarrySource(carryKey, (): ComposerCarry => ({ text, attachments, maybeSent: sendingText.current ?? maybeSent }));
  const [dragActive, setDragActive] = useState(false);
  const dragDepth = useRef(0);
  /** 发送按钮自己的 0ms 忙碌态；不影响 textarea 与其它按钮。 */
  const [sending, setSending] = useState(false);
  /** 图片上传自己的动作态；不影响 textarea 与发送。 */
  const [uploading, setUploading] = useState(false);
  // 发送或上传的请求还没回来时重建，结果会落空（发出去的字留在框里、传好的图丢掉）：别的标签页切语言时等它回来。
  useLossCheck(sending || uploading);
  /**
   * 在途发送回调的会话归属守卫：切会话后回调不得作用于新会话的草稿。
   * 用 ref 而不是闭包里的 props，闭包拿到的是发起那一刻的旧值。
   */
  const sessionRef = useRef(props.sessionId);
  const [palette, setPalette] = useState<PaletteState | null>(null);
  const [previewImage, setPreviewImage] = useState<{ title: string; src: string } | null>(null);
  const [fileIndex, setFileIndex] = useState<FileIndexCache | null>(null);
  /** 「@」面板里可以引用的本机会话（多 Agent 协作 S7）：第一次打开面板时取一次。 */
  const [referable, setReferable] = useState<SessionListItemDto[] | null>(null);
  /** 上次取会话列表的时刻：失败或超过半分钟再打开面板时重取（会话随时在变）。 */
  const referableFetchedAt = useRef<number | null>(null);
  /** 「@」面板里可以引用的项目讨论与最近话题（讨论与会话互通 S2）：打开 @ 时取一次，缓存 30 秒。 */
  const [referableRooms, setReferableRooms] = useState<ReferableRoomsCache | null>(null);
  const referableRoomsCache = useRef<{ key: string; fetchedAt: number | null; seq: number }>({
    key: "",
    fetchedAt: null,
    seq: 0,
  });
  const appliedDraftKey = useRef<string | number | undefined>(undefined);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const galleryInputRef = useRef<HTMLInputElement>(null);
  const pendingCaret = useRef<number | null>(null);
  const indexProject = useRef("");
  /** 输入框里的草稿属于哪个会话：换会话那一次渲染里字还是上一个会话的，不能存到新会话名下。 */
  const draftOwner = useRef(props.sessionId);

  useEffect(() => {
    if (stored !== null && stored.skillPath !== "" && props.skillPath === "") {
      props.onSkillPath(stored.skillPath);
    }
    // 只在挂上时取回一次技能。
  }, []);

  // 草稿随改随存；必须排在下面「换会话」那段之前，同一次提交里先跳过、再换主人。
  useEffect(() => {
    if (draftOwner.current !== props.sessionId) {
      return;
    }
    saveComposerDraft(props.sessionId, { text, attachments, skillPath: props.skillPath });
  }, [props.sessionId, text, attachments, props.skillPath]);

  useEffect(() => {
    const element = textareaRef.current;
    if (element) {
      element.style.height = "auto";
      const maxHeight = phone ? 144 : 220;
      element.style.height = `${String(Math.min(element.scrollHeight, maxHeight))}px`;
      if (pendingCaret.current !== null) {
        element.setSelectionRange(pendingCaret.current, pendingCaret.current);
        pendingCaret.current = null;
      }
    }
  }, [text, phone]);

  useEffect(() => {
    sessionRef.current = props.sessionId;
    setPalette(null);
    setFileIndex(null);
    indexProject.current = "";
    appliedDraftKey.current = undefined;
    if (draftOwner.current !== props.sessionId) {
      draftOwner.current = props.sessionId;
      const next = loadComposerDraft(props.sessionId);
      setText(next?.text ?? "");
      setAttachments(next?.attachments ?? []);
    }
  }, [props.projectId, props.sessionId]);

  const roomRefKey =
    props.roomReferences === undefined || props.roomReferences.remoteProjectId === ""
      ? ""
      : `${props.roomReferences.remoteProjectId}:${props.roomReferences.requirementId ?? ""}`;
  useEffect(() => {
    if (referableRoomsCache.current.key !== roomRefKey) {
      referableRoomsCache.current = { key: roomRefKey, fetchedAt: null, seq: referableRoomsCache.current.seq + 1 };
      setReferableRooms(null);
    }
  }, [roomRefKey]);

  useEffect(() => {
    if (props.initialDraft === undefined) {
      return;
    }
    if (props.draftKey !== undefined && appliedDraftKey.current === props.draftKey) {
      return;
    }
    appliedDraftKey.current = props.draftKey;
    const incoming = props.initialDraft;
    if (props.draftMode === "append") {
      setText((current) => {
        const next = appendDraftText(current, incoming);
        pendingCaret.current = next.length;
        return next;
      });
    } else {
      setText(incoming);
      pendingCaret.current = incoming.length;
    }
    setPalette(null);
    const frame = window.requestAnimationFrame(() => textareaRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [props.draftKey, props.draftMode, props.initialDraft]);

  useEffect(() => {
    if (props.disabled) {
      dragDepth.current = 0;
      setDragActive(false);
      setPalette(null);
    }
  }, [props.disabled]);

  const ensureFileIndex = () => {
    if (indexProject.current === props.projectId && fileIndex) {
      return;
    }
    indexProject.current = props.projectId;
    setFileIndex({ status: "loading", items: [], truncated: false });
    api
      .fileIndex(props.projectId)
      .then((response) =>
        setFileIndex({
          status: "ready",
          items: response.items,
          truncated: response.truncated,
        }),
      )
      .catch(() => setFileIndex({ status: "error", items: [], truncated: false }));
  };

  const detectPalette = (value: string, caret: number): PaletteState | null => {
    const before = value.slice(0, caret);
    const slash = /^\/(\S*)$/.exec(before);
    if (slash) {
      return { kind: "skill", query: slash[1] ?? "", tokenStart: 0, caret, index: 0 };
    }
    const at = /(^|[\s（(【"'`：:，,、])@([^\s@]*)$/.exec(before);
    if (at) {
      const query = at[2] ?? "";
      return {
        kind: "file",
        query,
        tokenStart: before.length - query.length - 1,
        caret,
        index: 0,
      };
    }
    return null;
  };

  const ensureReferable = () => {
    if (props.referencesSessions !== true) return;
    const fetchedAt = referableFetchedAt.current;
    if (fetchedAt !== null && Date.now() - fetchedAt < 30_000) return;
    referableFetchedAt.current = Date.now();
    api
      .listAllSessions({ state: "active", limit: 50 })
      .then((response) => setReferable(response.items))
      .catch(() => {
        referableFetchedAt.current = null;
      });
  };

  /** 取这个项目的讨论以及当前需求讨论、项目默认讨论里最近的顶层消息；30 秒内打开 @ 复用缓存。 */
  const ensureReferableRooms = () => {
    const refs = props.roomReferences;
    if (refs === undefined || refs.remoteProjectId === "") return;
    const key = `${refs.remoteProjectId}:${refs.requirementId ?? ""}`;
    const cache = referableRoomsCache.current;
    if (cache.key === key && cache.fetchedAt !== null && Date.now() - cache.fetchedAt < ROOM_CACHE_TTL_MS) {
      return;
    }
    const seq = cache.seq + 1;
    referableRoomsCache.current = { key, fetchedAt: Date.now(), seq };
    const requirementId = refs.requirementId ?? null;
    const requirementPromise =
      requirementId !== null && requirementId !== ""
        ? api.listRequirementRooms(requirementId).catch(() => ({ items: [] as RoomDto[] }))
        : Promise.resolve({ items: [] as RoomDto[] });
    void Promise.all([api.listProjectRooms(refs.remoteProjectId), requirementPromise])
      .then(async ([projectResponse, requirementResponse]) => {
        if (referableRoomsCache.current.seq !== seq) return;
        const currentReqIds = new Set<string>(requirementResponse.items.map((room) => room.id));
        const merged = new Map<string, RoomDto>();
        for (const room of projectResponse.items) {
          merged.set(room.id, room);
          if (requirementId !== null && requirementId !== "" && room.requirement?.id === requirementId) {
            currentReqIds.add(room.id);
          }
        }
        for (const room of requirementResponse.items) {
          merged.set(room.id, room);
        }
        const sortedRooms = sortReferableRooms([...merged.values()], currentReqIds);
        // 话题来源：当前需求讨论 + 项目默认讨论（只取未归档房间）。
        const topicRooms: RoomDto[] = [];
        const seenTopicRoom = new Set<string>();
        for (const room of sortedRooms) {
          if (room.archivedAt !== null) continue;
          if (!currentReqIds.has(room.id) && room.kind !== "project_default") continue;
          if (seenTopicRoom.has(room.id)) continue;
          seenTopicRoom.add(room.id);
          topicRooms.push(room);
          if (topicRooms.length >= ROOM_TOPIC_SOURCE_LIMIT) break;
        }
        const messageLists = await Promise.all(
          topicRooms.map((room) =>
            api
              .listRoomMessages(room.id, { limit: 20 })
              .then((page) => ({ room, items: page.items }))
              .catch(() => ({ room, items: [] as RoomMessageDto[] })),
          ),
        );
        if (referableRoomsCache.current.seq !== seq) return;
        const topics: ReferableTopic[] = [];
        for (const { room, items } of messageLists) {
          const isCurrentRequirement = currentReqIds.has(room.id);
          for (const message of items) {
            if (message.threadRootId !== null || message.authorKind === "system") continue;
            const opening = topicPreviewText(message.body);
            if (opening === "") continue;
            topics.push({ room, message, opening, isCurrentRequirement });
          }
        }
        topics.sort(
          (left, right) =>
            (Date.parse(right.message.createdAt) || 0) - (Date.parse(left.message.createdAt) || 0) ||
            Number(right.isCurrentRequirement) - Number(left.isCurrentRequirement) ||
            right.message.seq - left.message.seq,
        );
        setReferableRooms({ rooms: sortedRooms, topics });
      })
      .catch(() => {
        if (referableRoomsCache.current.seq === seq) {
          referableRoomsCache.current = { ...referableRoomsCache.current, fetchedAt: null };
        }
      });
  };

  const onTextChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const value = event.target.value;
    setText(value);
    const caret = event.target.selectionStart;
    const next = detectPalette(value, caret);
    setPalette(next);
    if (next?.kind === "file") {
      ensureFileIndex();
      ensureReferable();
      ensureReferableRooms();
    }
  };

  /** 可以委派的 Agent：名字或 id 包含输入的字（多 Agent 协作 S8）。 */
  const agentMatches = (): ReadonlyArray<{ id: string; name: string }> => {
    if (props.delegateAgents === undefined || props.onDelegate === undefined) return [];
    const query = (palette?.query ?? "").toLowerCase();
    return props.delegateAgents.filter((agent) => query === "" || agent.name.toLowerCase().includes(query) || agent.id.includes(query)).slice(0, 3);
  };

  const applyAgent = (agent: { id: string; name: string }) => {
    if (!palette) {
      return;
    }
    const inserted = `@[${agent.name}](suduo://agent/${agent.id}) `;
    setText(text.slice(0, palette.tokenStart) + inserted + text.slice(palette.caret));
    pendingCaret.current = palette.tokenStart + inserted.length;
    setPalette(null);
    textareaRef.current?.focus();
  };

  /** 可以引用的其他会话：标题或 Agent 名包含输入的字，当前项目的在前，最多 4 个（文件在后面）。 */
  const sessionMatches = (): SessionListItemDto[] => {
    if (referable === null || props.referencesSessions !== true) return [];
    const query = (palette?.query ?? "").toLowerCase();
    return referable
      .filter(
        (item) =>
          item.id !== props.sessionId &&
          (query === "" ||
            item.title.toLowerCase().includes(query) ||
            (item.agent?.displayName ?? item.agentId).toLowerCase().includes(query)),
      )
      .toSorted((left, right) => Number(right.project.id === props.projectId) - Number(left.project.id === props.projectId))
      .slice(0, SESSION_PALETTE_LIMIT);
  };

  const applySession = (item: SessionListItemDto) => {
    if (!palette) {
      return;
    }
    const inserted = `${sessionLinkText(item)} `;
    const nextText = text.slice(0, palette.tokenStart) + inserted + text.slice(palette.caret);
    setText(nextText);
    pendingCaret.current = palette.tokenStart + inserted.length;
    setPalette(null);
    textareaRef.current?.focus();
  };

  /** 可以引用的项目讨论：当前需求排最前，按房间名过滤，最多 5 个（讨论与会话互通 S2）。 */
  const roomMatches = (): RoomDto[] => {
    if (referableRooms === null || props.roomReferences === undefined) return [];
    const query = (palette?.query ?? "").toLowerCase();
    return referableRooms.rooms
      .filter((room) => query === "" || room.name.toLowerCase().includes(query))
      .slice(0, ROOM_PALETTE_LIMIT);
  };

  /** 最近的话题（当前需求讨论与项目默认讨论里的顶层消息）：按话题开头与房间名过滤，最多 5 条。 */
  const roomTopicMatches = (): ReferableTopic[] => {
    if (referableRooms === null || props.roomReferences === undefined) return [];
    const query = (palette?.query ?? "").toLowerCase();
    return referableRooms.topics
      .filter(
        (topic) =>
          query === "" ||
          topic.opening.toLowerCase().includes(query) ||
          topic.room.name.toLowerCase().includes(query),
      )
      .slice(0, ROOM_TOPIC_PALETTE_LIMIT);
  };

  const applyRoom = (room: RoomDto) => {
    if (!palette) {
      return;
    }
    const inserted = `${roomLinkText({ roomId: room.id, roomName: room.name }, t)} `;
    setText(text.slice(0, palette.tokenStart) + inserted + text.slice(palette.caret));
    pendingCaret.current = palette.tokenStart + inserted.length;
    setPalette(null);
    textareaRef.current?.focus();
  };

  const applyRoomTopic = (topic: ReferableTopic) => {
    if (!palette) {
      return;
    }
    const inserted = `${roomLinkText(
      { roomId: topic.room.id, roomName: topic.room.name, topic: topic.opening, threadRootId: topic.message.id },
      t,
    )} `;
    setText(text.slice(0, palette.tokenStart) + inserted + text.slice(palette.caret));
    pendingCaret.current = palette.tokenStart + inserted.length;
    setPalette(null);
    textareaRef.current?.focus();
  };

  const skillMatches = (): SkillDto[] => {
    const query = (palette?.query ?? "").toLowerCase();
    return props.skills
      .filter(
        (skill) =>
          query === "" ||
          skill.name.toLowerCase().includes(query) ||
          (skill.description ?? "").toLowerCase().includes(query),
      )
      .slice(0, PALETTE_LIMIT);
  };

  const fileMatches = (): string[] => {
    if (!fileIndex || fileIndex.status !== "ready") {
      return [];
    }
    const query = (palette?.query ?? "").toLowerCase();
    if (query === "") {
      return fileIndex.items.slice(0, PALETTE_LIMIT);
    }
    const starts: string[] = [];
    const contains: string[] = [];
    for (const path of fileIndex.items) {
      const lower = path.toLowerCase();
      const base = lower.slice(lower.lastIndexOf("/") + 1);
      if (base.startsWith(query) || lower.startsWith(query)) {
        starts.push(path);
      } else if (lower.includes(query)) {
        contains.push(path);
      }
      if (starts.length >= PALETTE_LIMIT) {
        break;
      }
    }
    return [...starts, ...contains].slice(0, PALETTE_LIMIT);
  };

  const applySkill = (skill: SkillDto) => {
    if (!palette) {
      return;
    }
    props.onSkillPath(skill.path);
    const after = text.slice(palette.caret);
    setText(after.trimStart());
    pendingCaret.current = 0;
    setPalette(null);
    textareaRef.current?.focus();
  };

  const applyFile = (path: string) => {
    if (!palette) {
      return;
    }
    const inserted = `@${path} `;
    const nextText =
      text.slice(0, palette.tokenStart) + inserted + text.slice(palette.caret);
    setText(nextText);
    pendingCaret.current = palette.tokenStart + inserted.length;
    setPalette(null);
    textareaRef.current?.focus();
  };

  const matchedRooms = palette?.kind === "file" ? roomMatches() : [];
  const matchedTopics = palette?.kind === "file" ? roomTopicMatches() : [];
  const hasRoomGroup = matchedRooms.length > 0 || matchedTopics.length > 0;
  const paletteItems: { key: string; group?: string; node: ReactNode; apply(): void }[] =
    palette === null
      ? []
      : palette.kind === "skill"
        ? skillMatches().map((skill) => ({
            key: skill.path,
            node: (
              <>
                <ZapIcon size={14} />
                <span className="shrink-0 font-medium">{skill.name}</span>
                {!isSubPath(skill.path, props.projectRoot) && (
                  <span className="shrink-0 rounded-xs bg-muted px-1 text-caption text-muted-foreground">{copy.globalSkill}</span>
                )}
                {skill.description && (
                  <span className="min-w-0 truncate text-caption text-subtle-foreground">{skill.description}</span>
                )}
              </>
            ),
            apply: () => applySkill(skill),
          }))
        : [
            ...agentMatches().map((agent) => ({
              key: `agent:${agent.id}`,
              node: (
                <>
                  <SplitIcon size={14} />
                  <span className="shrink-0 font-medium" data-testid="palette-agent">{agent.name}</span>
                  <span className="min-w-0 truncate text-caption text-subtle-foreground">{t.collab.palette.agentHint(agent.name)}</span>
                </>
              ),
              apply: () => applyAgent(agent),
            })),
            ...sessionMatches().map((item) => ({
              key: `session:${item.id}`,
              ...(hasRoomGroup ? { group: t.sessionLinks.palette.sessions } : {}),
              node: (
                <>
                  <MessagesSquareIcon size={14} />
                  <span className="min-w-0 truncate font-medium" data-testid="palette-session">{item.title}</span>
                  <span className="shrink-0 text-caption text-subtle-foreground">
                    {t.sessionLinks.palette.sessionMeta(item.agent?.displayName ?? item.agentId, item.project.name)}
                  </span>
                </>
              ),
              apply: () => applySession(item),
            })),
            ...matchedRooms.map((room) => ({
              key: `room:${room.id}`,
              group: t.sessionLinks.palette.rooms,
              node: (
                <>
                  <HashIcon size={14} />
                  <span className="min-w-0 truncate font-medium" data-testid="palette-room">{room.name}</span>
                  <span className="shrink-0 text-caption text-subtle-foreground">
                    {room.kind === "project_default"
                      ? t.rooms.kind.project
                      : room.kind === "external"
                        ? t.rooms.kind.external
                        : t.rooms.kind.requirement}
                  </span>
                </>
              ),
              apply: () => applyRoom(room),
            })),
            ...matchedTopics.map((topic) => ({
              key: `room-topic:${topic.room.id}:${topic.message.id}`,
              group: t.sessionLinks.palette.rooms,
              node: (
                <>
                  <MessageSquareTextIcon size={14} />
                  <span className="min-w-0 truncate font-medium" data-testid="palette-room-topic">{topic.opening}</span>
                  <span className="shrink-0 text-caption text-subtle-foreground">{topic.room.name}</span>
                </>
              ),
              apply: () => applyRoomTopic(topic),
            })),
            ...fileMatches().map((path) => ({
              key: path,
              ...(hasRoomGroup ? { group: t.sessionLinks.palette.files } : {}),
              node: (
                <>
                  <FileIcon size={14} />
                  <span className="shrink-0 font-medium">{path.slice(path.lastIndexOf("/") + 1)}</span>
                  <span className="min-w-0 truncate font-mono text-caption text-subtle-foreground">{path}</span>
                </>
              ),
              apply: () => applyFile(path),
            })),
          ];

  const canSend =
    !props.disabled &&
    Boolean(props.sessionId) &&
    (text.trim() !== "" || props.skillPath !== "" || attachments.length > 0);

  const send = async () => {
    if (!canSend) {
      return;
    }
    // @ 了 Agent（多 Agent 协作 S8，需求 4.3「用户在输入框 @Agent 写任务」）：这条作为任务委派出去。
    const delegated = AGENT_HANDLE.exec(text);
    if (delegated !== null && props.onDelegate !== undefined) {
      // 委派只带文字、一次一家：带了附件 / 技能或 @ 了几家时说明，不悄悄丢掉。
      if (attachments.length > 0 || props.skillPath !== "") {
        props.onError(t.collab.delegation.textOnly);
        return;
      }
      if (new Set([...text.matchAll(new RegExp(AGENT_HANDLE.source, "gu"))].map((match) => match[2])).size > 1) {
        props.onError(t.collab.delegation.oneAgent);
        return;
      }
      const task = text.replaceAll(delegated[0], "").trim();
      if (task === "") return;
      const submittedSessionId = props.sessionId;
      const submittedText = text;
      setSending(true);
      try {
        await props.onDelegate(delegated[2]!, task);
        settleSentDraft(submittedSessionId, { text: submittedText, attachmentIds: new Set(), skillPath: "" });
        setText((current) => (current === submittedText ? "" : current));
        setPalette(null);
      } catch (cause) {
        props.onError(messageOf(cause));
      } finally {
        setSending(false);
      }
      return;
    }
    const skill = props.skills.find((item) => item.path === props.skillPath);
    const content = buildMessageContent({
      text,
      skill,
      attachmentIds: attachments.map((attachment) => attachment.id),
      attachments,
    });
    if (content.length === 0) {
      return;
    }
    // 输入框在等响应期间不再禁用，用户随时可能改字或加图。发送成功只能移除
    // 「本次提交的那一份」，不能无条件清空——否则等待期间新打的字会被清掉。
    const submittedSessionId = props.sessionId;
    const submittedText = text;
    const submittedSkillPath = props.skillPath;
    const submittedAttachmentIds = new Set(attachments.map((item) => item.id));
    setSending(true);
    sendingText.current = submittedText;
    try {
      const accepted = await api.sendMessage(submittedSessionId, { content });
      // 结果回来时输入框可能已经切走（卸载了改不到它），先从存下的草稿里去掉发出的这一份。
      settleSentDraft(submittedSessionId, {
        text: submittedText,
        attachmentIds: submittedAttachmentIds,
        skillPath: submittedSkillPath,
      });
      if (sessionRef.current !== submittedSessionId) {
        // 会话已切走：这条回调属于上一个会话，不得改动新会话的草稿。
        return;
      }
      props.onMessageAccepted?.(accepted);
      setMaybeSent(null);
      setText((current) => (current === submittedText ? "" : current));
      if (props.skillPath === submittedSkillPath) {
        props.onSkillPath("");
      }
      setAttachments((current) =>
        current.filter((item) => !submittedAttachmentIds.has(item.id)),
      );
      setPalette(null);
    } catch (cause) {
      if (sessionRef.current !== submittedSessionId) {
        return;
      }
      props.onError(messageOf(cause));
    } finally {
      sendingText.current = null;
      setSending(false);
    }
  };

  /** 排队：把当前草稿整份交给队列，只清这一份（同发送的快照规则）。 */
  const enqueue = () => {
    if (!canSend || props.queue === undefined) {
      return;
    }
    const skill = props.skills.find((item) => item.path === props.skillPath);
    const draft: QueueDraft = {
      text: text.trim(),
      skill: skill === undefined ? undefined : { name: skill.name, path: skill.path },
      attachmentIds: attachments.map((attachment) => attachment.id),
      ...(attachments.length === 0 ? {} : { attachments: attachments.map((attachment) => ({ ...attachment })) }),
    };
    if (draft.text === "" && draft.skill === undefined && draft.attachmentIds.length === 0) {
      return;
    }
    const submittedText = text;
    const submittedSkillPath = props.skillPath;
    const submittedAttachmentIds = new Set(draft.attachmentIds);
    props.queue.onEnqueue(draft);
    setText((current) => (current === submittedText ? "" : current));
    if (props.skillPath === submittedSkillPath) {
      props.onSkillPath("");
    }
    setAttachments((current) => current.filter((item) => !submittedAttachmentIds.has(item.id)));
    setPalette(null);
  };

  /** 取回输入框：文本回 textarea、skill 回选中、附件按 id 回 chip（大小可能未知）。 */
  const takeFromQueue = (id: string) => {
    const item = props.queue?.onTake(id) ?? null;
    if (item === null) {
      return;
    }
    setText((current) => (current.trim() === "" ? item.text : `${current}\n${item.text}`));
    if (item.skill !== undefined) {
      props.onSkillPath(item.skill.path);
    }
    const metaById = new Map((item.attachments ?? []).map((meta) => [meta.id, meta] as const));
    setAttachments((current) => [
      ...current,
      ...item.attachmentIds
        .filter((attachmentId) => !current.some((entry) => entry.id === attachmentId))
        .map((attachmentId): DraftAttachment => {
          const meta = metaById.get(attachmentId);
          return meta === undefined ? { id: attachmentId } : { ...meta };
        }),
    ]);
    pendingCaret.current = null;
    textareaRef.current?.focus();
  };

  const queueActive = props.runState !== undefined && isActiveRun(props.runState.status);

  const uploadFiles = async (files: File[]) => {
    if (props.disabled || files.length === 0 || !props.projectId) {
      return;
    }
    setUploading(true);
    try {
      const uploaded = await Promise.all(
        files.map(async (rawFile) => {
          const normalizedFile = ensureFileName(rawFile);
          if (typeof api.uploadFileAttachment === "function") {
            return api.uploadFileAttachment(props.projectId, normalizedFile);
          }
          return api.uploadAttachment(
            props.projectId,
            normalizedFile.type || "application/octet-stream",
            arrayBufferToBase64(await normalizedFile.arrayBuffer()),
          );
        }),
      );
      setAttachments((current) => [
        ...current,
        ...uploaded.map(
          (attachment): DraftAttachment => ({
            id: attachment.id,
            size: attachment.size,
            ...(attachment.fileName ? { fileName: attachment.fileName } : {}),
            ...(attachment.mediaType ? { mediaType: attachment.mediaType } : {}),
            ...(attachment.kind ? { kind: attachment.kind } : {}),
          }),
        ),
      ]);
    } catch (cause) {
      props.onError(messageOf(cause));
    } finally {
      setUploading(false);
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (props.disabled) {
      return;
    }
    const pastedFiles = [...event.clipboardData.files];
    if (pastedFiles.length === 0) {
      return;
    }
    event.preventDefault();
    void uploadFiles(pastedFiles);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (props.disabled) {
      return;
    }
    const composing = event.nativeEvent.isComposing || event.keyCode === 229;
    if (palette && !composing) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const count = paletteItems.length;
        if (count > 0) {
          const delta = event.key === "ArrowDown" ? 1 : -1;
          setPalette({
            ...palette,
            index: (palette.index + delta + count) % count,
          });
        }
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        paletteItems[palette.index]?.apply();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setPalette(null);
        return;
      }
    }
    // 输入框为空时：Esc 停止正在跑的这一轮；↑ 取回上一条消息。
    if (!composing && !palette && text === "" && attachments.length === 0) {
      // 等你确认时 Esc 不停止整轮（那会让审批失效）：审批在审批卡上处理。
      if (event.key === "Escape" && props.runState !== undefined && props.runState.status === "running" && !props.runState.stopping) {
        event.preventDefault();
        props.runState.onStop();
        return;
      }
      if (event.key === "ArrowUp" && props.lastUserText !== undefined && props.lastUserText !== null && props.lastUserText !== "") {
        event.preventDefault();
        setText(props.lastUserText);
        pendingCaret.current = props.lastUserText.length;
        return;
      }
    }
    // PR5：补全面板关闭时，运行中按 Tab = 排队（面板打开时上面已把 Tab 当作接受候选）。
    if (event.key === "Tab" && !composing && !event.shiftKey && queueActive && canSend && props.queue !== undefined) {
      event.preventDefault();
      enqueue();
      return;
    }
    if (event.key !== "Enter") {
      return;
    }
    // IME 组合态的回车用于选字，不发送。
    if (composing) {
      return;
    }
    if (shouldSubmitOnEnter(event, touch)) {
      event.preventDefault();
      void send();
    }
  };

  const onPickFiles = (event: ChangeEvent<HTMLInputElement>) => {
    const files = [...(event.target.files ?? [])];
    event.target.value = "";
    if (props.disabled) {
      return;
    }
    void uploadFiles(files);
  };

  const selectedSkill = props.skills.find(
    (skill) => skill.path === props.skillPath,
  );

  const insertMobileTrigger = (kind: "file" | "skill") => {
    setPlusOpen(false);
    if (kind === "skill") {
      const next = text.startsWith("/") ? text : `/${text}`;
      setText(next);
      pendingCaret.current = 1;
      setPalette({ kind: "skill", query: "", tokenStart: 0, caret: 1, index: 0 });
    } else {
      const element = textareaRef.current;
      const caret = element?.selectionStart ?? text.length;
      const prefix = text.slice(0, caret);
      const needsSpace = prefix.length > 0 && !/[\s（(【"'`：:，,、]$/u.test(prefix);
      const inserted = needsSpace ? " @" : "@";
      const next = prefix + inserted + text.slice(caret);
      const tokenStart = prefix.length + (needsSpace ? 1 : 0);
      const nextCaret = tokenStart + 1;
      setText(next);
      pendingCaret.current = nextCaret;
      setPalette({ kind: "file", query: "", tokenStart, caret: nextCaret, index: 0 });
      ensureFileIndex();
      ensureReferable();
      ensureReferableRooms();
    }
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  };

  if (phone) {
    const hasQueue = props.queue !== undefined && (props.queue.items.length > 0 || props.queue.status === "paused");
    // 对齐电脑（R2）：运行中停止一直在；有草稿时停止旁边还有发送（立即发出，含 @Agent 委派），排队另给一个按钮。
    const runActive = props.runState !== undefined && isActiveRun(props.runState.status);
    const showSendButton = !runActive || canSend;
    const canRecallLast = text.trim() === "" && props.lastUserText !== undefined && props.lastUserText !== null && props.lastUserText !== "";
    const usageWindow = props.usage?.contextWindow ?? null;
    const usagePercent =
      props.usage !== undefined && props.usage !== null && usageWindow !== null && usageWindow > 0
        ? Math.min(100, Math.round((props.usage.usedTokens / usageWindow) * 100))
        : null;
    const hasSettingsBar =
      !keyboardOpen &&
      (props.mobileSettings !== undefined ||
        usagePercent !== null ||
        props.settingsSlot !== undefined ||
        props.modelSlot !== undefined);

    return (
      <div className="relative w-full" data-testid="mobile-composer">
        {/* 排队一行摘要（技术设计 §三） */}
        {hasQueue && props.queue !== undefined ? (
          <button
            type="button"
            data-testid="mobile-queue-bar"
            onClick={() => setQueueSheetOpen(true)}
            className="mb-2 flex min-h-10 w-full items-center gap-2 rounded-lg border border-border bg-card px-3 text-left text-small text-foreground outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ListOrderedIcon className="size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate font-medium">
              {props.queue.status === "paused"
                ? `${mobileCopy.queuePaused} · ${mobileCopy.queueBar(props.queue.items.length)}`
                : mobileCopy.queueBar(props.queue.items.length)}
            </span>
            <span className="shrink-0 text-caption font-medium text-primary-text">{mobileCopy.queueManage}</span>
          </button>
        ) : null}

        {maybeSent !== null ? (
          <div
            className="mb-2 flex items-start gap-2 rounded-md bg-warning-soft px-3 py-2 text-caption text-foreground"
            data-testid="composer-maybe-sent"
            role="status"
          >
            <span className="flex-1">{copy.maybeSent}</span>
            <button
              type="button"
              className="shrink-0 rounded-xs px-1 text-muted-foreground outline-none"
              onClick={() => setMaybeSent(null)}
            >
              {copy.maybeSentDismiss}
            </button>
          </div>
        ) : null}

        {/* 手机档待审批时审批坞就在输入框正上方，不再重复占一行「等你确认 · 去看看」 */}
        {props.runState?.status === "approval" ? null : <RunStatusLine runState={props.runState} />}

        {/* @ 与 / 候选全宽显示在输入框上方 */}
        {palette ? (
          <div
            className="absolute inset-x-0 bottom-[calc(100%+6px)] z-30 max-h-72 overflow-y-auto rounded-xl border border-border bg-popover p-1.5 shadow-3"
            role="listbox"
            aria-label={copy.palette.label}
            data-testid="mobile-composer-palette"
          >
            <div className="flex items-center justify-between px-2.5 py-1 text-caption text-subtle-foreground">
              <span className="font-medium text-muted-foreground">
                {palette.kind === "skill" ? copy.palette.skillTitle : copy.palette.fileTitle}
              </span>
            </div>
            {palette.kind === "file" && fileIndex?.status === "loading" ? <PaletteNote>{copy.palette.indexing}</PaletteNote> : null}
            {palette.kind === "file" && fileIndex?.status === "error" ? <PaletteNote>{copy.palette.indexFailed}</PaletteNote> : null}
            {paletteItems.length === 0 && palette.kind === "skill" ? (
              <PaletteNote>{props.skills.length === 0 ? copy.palette.noSkills : copy.palette.noMatches}</PaletteNote>
            ) : null}
            {paletteItems.length === 0 && palette.kind === "file" && fileIndex?.status === "ready" ? (
              <PaletteNote>{copy.palette.noMatches}</PaletteNote>
            ) : null}
            {paletteItems.map((item, itemIndex) => (
              <Fragment key={item.key}>
                {item.group !== undefined && item.group !== paletteItems[itemIndex - 1]?.group ? (
                  <div
                    role="presentation"
                    className="px-2.5 pt-2 pb-0.5 text-caption font-medium text-subtle-foreground"
                    data-testid="palette-group"
                  >
                    {item.group}
                  </div>
                ) : null}
                <button
                  type="button"
                  role="option"
                  data-testid="palette-item"
                  aria-selected={itemIndex === palette.index}
                  className={cn(
                    "flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-small text-foreground active:bg-popover-hover [&_svg]:shrink-0 [&_svg]:text-subtle-foreground",
                    itemIndex === palette.index && "bg-popover-hover",
                  )}
                  // 触屏：按下时不让输入框失焦（失焦会收起候选），抬起后的 click 才选中。
                  onPointerDown={(event) => event.preventDefault()}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => item.apply()}
                >
                  {item.node}
                </button>
              </Fragment>
            ))}
            {palette.kind === "file" && fileIndex?.truncated ? <PaletteNote>{copy.palette.truncated}</PaletteNote> : null}
          </div>
        ) : null}

        {/* 运行中有草稿：可以加入排队（这一轮结束后再发），发送键则立即发出（同电脑的「排队」与「发送」） */}
        {runActive && canSend && props.queue !== undefined ? (
          <div className="mb-2 flex items-center justify-between gap-2 px-1 text-caption text-muted-foreground" data-testid="mobile-composer-run-actions">
            <span className="min-w-0 truncate">{mobileCopy.runningHint}</span>
            <button
              type="button"
              data-testid="mobile-composer-enqueue"
              onClick={enqueue}
              className="inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-full border border-border bg-card px-3 text-small font-medium text-foreground outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ListPlusIcon className="size-4" aria-hidden="true" />
              {copy.queue}
            </button>
          </div>
        ) : null}

        {/* 已选技能与附件 chips */}
        {attachments.length > 0 || selectedSkill ? (
          <div className="mb-2 flex flex-wrap gap-1.5">
            {selectedSkill ? (
              <span
                className="inline-flex h-7 items-center gap-1 rounded-md bg-primary-soft pr-1 pl-2 text-caption font-medium text-primary-text"
                data-testid="skill-chip"
              >
                <ZapIcon size={12} />
                {selectedSkill.name}
                {!isSubPath(selectedSkill.path, props.projectRoot) ? (
                  <span className="font-normal opacity-80">{copy.globalSkill}</span>
                ) : null}
                <ChipRemove label={copy.removeSkill} disabled={props.disabled} onClick={() => props.onSkillPath("")} />
              </span>
            ) : null}
            {attachments.map((attachment) => (
              <DraftAttachmentChip
                key={attachment.id}
                attachment={attachment}
                projectId={props.projectId}
                copy={copy}
                disabled={props.disabled}
                onPreviewImage={(target) => setPreviewImage(target)}
                onOpenFile={props.onOpenAttachment}
                onRemove={() => setAttachments((current) => current.filter((item) => item.id !== attachment.id))}
              />
            ))}
          </div>
        ) : null}

        {/* 隐藏文件选择器：拍照 / 相册 / 文件 */}
        <input
          ref={cameraInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          hidden
          disabled={props.disabled}
          data-testid="mobile-camera-input"
          onChange={onPickFiles}
        />
        <input
          ref={galleryInputRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          disabled={props.disabled}
          data-testid="mobile-gallery-input"
          onChange={onPickFiles}
        />
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          disabled={props.disabled}
          data-testid="mobile-file-input"
          onChange={onPickFiles}
        />

        {/* 一行：［＋］［输入框（随内容增高到 6 行）］［发送 / 停止］ */}
        <div className="flex items-end gap-2" data-testid="mobile-composer-row">
          <button
            type="button"
            aria-label={mobileCopy.plusLabel}
            data-testid="mobile-composer-plus"
            disabled={props.disabled || uploading}
            onClick={() => setPlusOpen(true)}
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-xl border border-border bg-muted text-foreground outline-none transition-colors active:bg-muted-strong focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-45"
          >
            {uploading ? <Spinner size="sm" /> : <PlusIcon className="size-5" aria-hidden="true" />}
          </button>

          <div className="flex min-h-11 min-w-0 flex-1 items-center rounded-xl border border-border bg-card px-3 py-2 transition-colors focus-within:border-border-strong">
            <label htmlFor={`composer-${props.sessionId}`} className="sr-only">
              {copy.messageLabel}
            </label>
            <textarea
              id={`composer-${props.sessionId}`}
              ref={textareaRef}
              rows={1}
              data-testid="message-input"
              value={text}
              disabled={props.disabled}
              onChange={onTextChange}
              onPaste={onPaste}
              onKeyDown={onKeyDown}
              onBlur={() => setPalette(null)}
              className="block max-h-[144px] min-h-[24px] w-full resize-none overflow-y-auto border-0 bg-transparent p-0 text-[16px] leading-[22px] text-foreground outline-none placeholder:text-subtle-foreground disabled:cursor-not-allowed disabled:opacity-60"
              placeholder={
                props.placeholder !== undefined
                  ? props.placeholder
                  : selectedSkill
                    ? copy.placeholder.withSkill(selectedSkill.name)
                    : mobileCopy.placeholder
              }
            />
          </div>

          {voiceInput}

          {runActive && props.runState !== undefined ? (
            <button
              type="button"
              data-testid="interrupt-turn"
              disabled={props.runState.stopping}
              aria-label={props.runState.stopping ? copy.stoppingLabel : copy.stopLabel}
              onClick={props.runState.onStop}
              className="inline-flex size-11 shrink-0 items-center justify-center rounded-xl border border-border bg-card text-foreground outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            >
              {props.runState.stopping ? <Spinner size="sm" /> : <SquareIcon className="size-4 fill-current" aria-hidden="true" />}
            </button>
          ) : null}
          {showSendButton ? (
            <button
              type="button"
              data-testid="send-message"
              disabled={!canSend}
              aria-label={copy.send}
              onClick={() => void send()}
              className="inline-flex size-11 shrink-0 items-center justify-center rounded-xl bg-primary text-primary-foreground outline-none transition-colors active:bg-primary-hover focus-visible:ring-2 focus-visible:ring-ring disabled:bg-muted-strong disabled:text-disabled-foreground"
            >
              {sending ? <Spinner size="sm" /> : <ArrowUpIcon className="size-5" aria-hidden="true" />}
            </button>
          ) : null}
        </div>

        {/* 下面一行：模型 · 档位 · 上下文（键盘弹起时隐藏，对照原型 08 / 11） */}
        {hasSettingsBar ? (
          <button
            type="button"
            data-testid="mobile-composer-settings-bar"
            onClick={() => {
              if (props.mobileSettings !== undefined) props.mobileSettings.onOpen();
              else setFallbackSettingsOpen(true);
            }}
            className="mt-1.5 flex min-h-9 w-full items-center gap-2 rounded-md px-1 text-left text-small text-muted-foreground outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="inline-flex min-w-0 flex-1 items-center gap-1">
              <span className="truncate">{props.mobileSettings?.summary ?? mobileCopy.settingsTitle}</span>
              <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" aria-hidden="true" />
            </span>
            {usagePercent === null ? null : (
              <span className="inline-flex shrink-0 items-center gap-2" data-testid="context-ring">
                <span className="h-1.5 w-12 overflow-hidden rounded-full bg-muted-strong" aria-hidden="true">
                  <span
                    className={cn(
                      "block h-full rounded-full",
                      usagePercent >= 90 ? "bg-danger" : usagePercent >= 80 ? "bg-warning" : "bg-primary",
                    )}
                    style={{ width: `${String(usagePercent)}%` }}
                  />
                </span>
                <span className="font-mono text-caption text-subtle-foreground">{usagePercent}%</span>
              </span>
            )}
          </button>
        ) : null}

        {/* 「＋」底部面板：拍照 / 相册 / 文件 / @ / /（对照原型 09） */}
        <BottomSheet open={plusOpen} onOpenChange={setPlusOpen}>
          <BottomSheetContent showCloseButton data-testid="mobile-plus-sheet">
            <BottomSheetHeader>
              <BottomSheetTitle>{mobileCopy.plusTitle}</BottomSheetTitle>
            </BottomSheetHeader>
            <div className="grid grid-cols-3 gap-2.5 pb-1">
              <button
                type="button"
                data-testid="mobile-plus-camera"
                onClick={() => {
                  setPlusOpen(false);
                  cameraInputRef.current?.click();
                }}
                className="flex min-h-[76px] flex-col items-center justify-center gap-1.5 rounded-xl border border-border bg-card px-2 py-3 text-small font-medium text-foreground active:bg-muted"
              >
                <CameraIcon className="size-5 text-foreground" aria-hidden="true" />
                <span>{mobileCopy.camera}</span>
              </button>
              <button
                type="button"
                data-testid="mobile-plus-gallery"
                onClick={() => {
                  setPlusOpen(false);
                  galleryInputRef.current?.click();
                }}
                className="flex min-h-[76px] flex-col items-center justify-center gap-1.5 rounded-xl border border-border bg-card px-2 py-3 text-small font-medium text-foreground active:bg-muted"
              >
                <ImageIcon className="size-5 text-foreground" aria-hidden="true" />
                <span>{mobileCopy.gallery}</span>
              </button>
              <button
                type="button"
                data-testid="mobile-plus-file"
                onClick={() => {
                  setPlusOpen(false);
                  fileInputRef.current?.click();
                }}
                className="flex min-h-[76px] flex-col items-center justify-center gap-1.5 rounded-xl border border-border bg-card px-2 py-3 text-small font-medium text-foreground active:bg-muted"
              >
                <FileTextIcon className="size-5 text-foreground" aria-hidden="true" />
                <span>{mobileCopy.file}</span>
              </button>
              <button
                type="button"
                data-testid="mobile-plus-mention"
                onClick={() => insertMobileTrigger("file")}
                className="flex min-h-[76px] flex-col items-center justify-center gap-1.5 rounded-xl border border-border bg-card px-2 py-3 text-small font-medium text-foreground active:bg-muted"
              >
                <AtSignIcon className="size-5 text-foreground" aria-hidden="true" />
                <span>{mobileCopy.mention}</span>
              </button>
              <button
                type="button"
                data-testid="mobile-plus-skills"
                onClick={() => insertMobileTrigger("skill")}
                className="flex min-h-[76px] flex-col items-center justify-center gap-1.5 rounded-xl border border-border bg-card px-2 py-3 text-small font-medium text-foreground active:bg-muted"
              >
                <ZapIcon className="size-5 text-foreground" aria-hidden="true" />
                <span>{mobileCopy.skills}</span>
              </button>
              {canRecallLast ? (
                <button
                  type="button"
                  data-testid="mobile-plus-recall"
                  onClick={() => {
                    // 同电脑上空输入框按 ↑：取回上一条发出的消息再改。
                    setPlusOpen(false);
                    const last = props.lastUserText ?? "";
                    setText(last);
                    pendingCaret.current = last.length;
                    window.requestAnimationFrame(() => textareaRef.current?.focus());
                  }}
                  className="flex min-h-[76px] flex-col items-center justify-center gap-1.5 rounded-xl border border-border bg-card px-2 py-3 text-small font-medium text-foreground active:bg-muted"
                >
                  <HistoryIcon className="size-5 text-foreground" aria-hidden="true" />
                  <span>{mobileCopy.recallLast}</span>
                </button>
              ) : null}
            </div>
          </BottomSheetContent>
        </BottomSheet>

        {/* 排队管理底部面板 */}
        {props.queue !== undefined ? (
          <BottomSheet open={queueSheetOpen} onOpenChange={setQueueSheetOpen}>
            <BottomSheetContent showCloseButton data-testid="mobile-queue-sheet">
              <BottomSheetHeader>
                <BottomSheetTitle>{mobileCopy.queueTitle}</BottomSheetTitle>
              </BottomSheetHeader>
              <QueuePanel
                sessionId={props.sessionId}
                queue={props.queue}
                onTake={(id) => {
                  takeFromQueue(id);
                  setQueueSheetOpen(false);
                }}
              />
            </BottomSheetContent>
          </BottomSheet>
        ) : null}

        {/* 独立使用 Composer（未传 mobileSettings）时的兜底设置面板 */}
        {props.mobileSettings === undefined && (props.settingsSlot !== undefined || props.modelSlot !== undefined) ? (
          <BottomSheet open={fallbackSettingsOpen} onOpenChange={setFallbackSettingsOpen}>
            <BottomSheetContent showCloseButton data-testid="mobile-composer-fallback-settings">
              <BottomSheetHeader>
                <BottomSheetTitle>{mobileCopy.settingsTitle}</BottomSheetTitle>
              </BottomSheetHeader>
              <div className="flex flex-wrap items-center gap-2">
                {props.settingsSlot}
                {props.modelSlot}
              </div>
            </BottomSheetContent>
          </BottomSheet>
        ) : null}

        <ImageLightboxDialog
          open={previewImage !== null}
          onOpenChange={(open) => !open && setPreviewImage(null)}
          title={previewImage?.title ?? ""}
          src={previewImage?.src ?? ""}
        />
      </div>
    );
  }

  return (
    <div
      className="relative mx-auto w-full max-w-[760px]"
      onDragOver={(event) => {
        if (props.disabled) {
          return;
        }
        if (event.dataTransfer.types.includes("Files")) {
          event.preventDefault();
          dragDepth.current += 1;
          setDragActive(true);
        }
      }}
      onDragLeave={() => {
        if (props.disabled) {
          dragDepth.current = 0;
          setDragActive(false);
          return;
        }
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) {
          setDragActive(false);
        }
      }}
      onDrop={(event) => {
        event.preventDefault();
        dragDepth.current = 0;
        setDragActive(false);
        if (props.disabled) {
          return;
        }
        void uploadFiles([...event.dataTransfer.files]);
      }}
    >
      {props.queue !== undefined && <QueuePanel sessionId={props.sessionId} queue={props.queue} onTake={takeFromQueue} />}
      {maybeSent !== null && (
        <div
          className="mb-2 flex items-start gap-2 rounded-md bg-warning-soft px-3 py-2 text-caption text-foreground"
          data-testid="composer-maybe-sent"
          role="status"
        >
          <span className="flex-1">{copy.maybeSent}</span>
          <button
            type="button"
            className="shrink-0 rounded-xs px-1 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => setMaybeSent(null)}
          >
            {copy.maybeSentDismiss}
          </button>
        </div>
      )}
      <RunStatusLine runState={props.runState} />
      <div
        className={cn(
          "relative rounded-lg border bg-card shadow-1 transition-colors focus-within:border-border-strong",
          dragActive ? "border-primary bg-primary-soft" : "border-border",
        )}
      >
        {dragActive && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-lg text-small font-medium text-primary-text">
            {copy.dropImages}
          </div>
        )}
        {palette && (
          <div
            className="absolute right-2 bottom-[calc(100%+6px)] left-2 z-30 max-h-72 overflow-y-auto rounded-md border border-border bg-popover p-1 shadow-3"
            role="listbox"
            aria-label={copy.palette.label}
          >
            <div className="flex items-center justify-between px-2 py-1 text-caption text-subtle-foreground">
              <span className="font-medium text-muted-foreground">{palette.kind === "skill" ? copy.palette.skillTitle : copy.palette.fileTitle}</span>
              <span>{copy.palette.keys}</span>
            </div>
            {palette.kind === "file" && fileIndex?.status === "loading" && <PaletteNote>{copy.palette.indexing}</PaletteNote>}
            {palette.kind === "file" && fileIndex?.status === "error" && <PaletteNote>{copy.palette.indexFailed}</PaletteNote>}
            {paletteItems.length === 0 && palette.kind === "skill" && (
              <PaletteNote>
                {props.skills.length === 0 ? copy.palette.noSkills : copy.palette.noMatches}
              </PaletteNote>
            )}
            {paletteItems.length === 0 && palette.kind === "file" && fileIndex?.status === "ready" && <PaletteNote>{copy.palette.noMatches}</PaletteNote>}
            {paletteItems.map((item, itemIndex) => (
              <Fragment key={item.key}>
                {item.group !== undefined && item.group !== paletteItems[itemIndex - 1]?.group ? (
                  <div
                    role="presentation"
                    className="px-2 pt-1.5 pb-0.5 text-caption font-medium text-subtle-foreground"
                    data-testid="palette-group"
                  >
                    {item.group}
                  </div>
                ) : null}
                <button
                  type="button"
                  role="option"
                  data-testid="palette-item"
                  aria-selected={itemIndex === palette.index}
                  className={cn(
                    "flex h-8 w-full items-center gap-2 rounded-sm px-2 text-left text-small text-foreground [&_svg]:shrink-0 [&_svg]:text-subtle-foreground",
                    itemIndex === palette.index && "bg-popover-hover",
                  )}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    item.apply();
                  }}
                  onMouseEnter={() => setPalette({ ...palette, index: itemIndex })}
                >
                  {item.node}
                </button>
              </Fragment>
            ))}
            {palette.kind === "file" && fileIndex?.truncated && <PaletteNote>{copy.palette.truncated}</PaletteNote>}
          </div>
        )}
        {(attachments.length > 0 || selectedSkill) && (
          <div className="flex flex-wrap gap-1.5 px-3 pt-2.5">
            {selectedSkill && (
              <span className="inline-flex h-6 items-center gap-1 rounded-sm bg-primary-soft pr-1 pl-2 text-caption font-medium text-primary-text" data-testid="skill-chip">
                <ZapIcon size={12} />
                {selectedSkill.name}
                {!isSubPath(selectedSkill.path, props.projectRoot) && <span className="font-normal opacity-80">{copy.globalSkill}</span>}
                <ChipRemove label={copy.removeSkill} disabled={props.disabled} onClick={() => props.onSkillPath("")} />
              </span>
            )}
            {attachments.map((attachment) => (
              <DraftAttachmentChip
                key={attachment.id}
                attachment={attachment}
                projectId={props.projectId}
                copy={copy}
                disabled={props.disabled}
                onPreviewImage={(target) => setPreviewImage(target)}
                onOpenFile={props.onOpenAttachment}
                onRemove={() => setAttachments((current) => current.filter((item) => item.id !== attachment.id))}
              />
            ))}
          </div>
        )}
        <label htmlFor={`composer-${props.sessionId}`} className="sr-only">{copy.messageLabel}</label>
        <textarea
          id={`composer-${props.sessionId}`}
          ref={textareaRef}
          rows={1}
          data-testid="message-input"
          value={text}
          disabled={props.disabled}
          onChange={onTextChange}
          onPaste={onPaste}
          onKeyDown={onKeyDown}
          onBlur={() => setPalette(null)}
          className="block max-h-[220px] min-h-11 w-full resize-none overflow-y-auto border-0 bg-transparent px-3.5 pt-2.5 pb-1 text-body text-foreground outline-none placeholder:text-subtle-foreground disabled:cursor-not-allowed disabled:opacity-60 touch:text-[16px]"
          placeholder={
            props.placeholder !== undefined
              ? props.placeholder
              : selectedSkill
                ? copy.placeholder.withSkill(selectedSkill.name)
                : queueActive
                  ? props.joinsRunningTurn === false
                    ? touch
                      ? copy.placeholder.runningAfterTouch
                      : copy.placeholder.runningAfter
                    : touch
                      ? copy.placeholder.runningTouch
                      : copy.placeholder.running
                  : copy.placeholder.default
          }
        />
        <div className="flex items-center gap-1 px-2 pt-1 pb-2">
          <button
            type="button"
            className="inline-flex h-7 items-center gap-1.5 rounded-sm px-2 text-small text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            data-testid="attach-image"
            disabled={props.disabled || uploading}
            title={copy.attachImage}
            onClick={() => fileInputRef.current?.click()}
          >
            {uploading ? <Spinner size="sm" /> : <PaperclipIcon size={15} />}
            {copy.attach}
          </button>
          <input ref={fileInputRef} type="file" multiple hidden disabled={props.disabled} onChange={onPickFiles} />
          {voiceInput}
          {props.settingsSlot}
          {props.modelSlot}
          <div className="flex-1" />
          {props.usage !== undefined && props.usage !== null && <ContextRing usage={props.usage} />}
          {props.queue !== undefined && queueActive && (
            <button
              type="button"
              className="inline-flex h-7 items-center gap-1 rounded-sm px-2 text-small text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
              data-testid="queue-message"
              disabled={!canSend}
              title={touch ? copy.queueTitleTouch : copy.queueTitle}
              onClick={enqueue}
            >
              {copy.queue}
            </button>
          )}
          {/* R2：运行中停止与发送并存、都可点；终态后停止控件整个消失（不是禁用）。 */}
          {props.runState !== undefined && isActiveRun(props.runState.status) && (
            <button
              type="button"
              className="inline-flex h-7 items-center gap-1.5 rounded-sm border border-border px-2 text-small font-medium text-foreground outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
              data-testid="interrupt-turn"
              disabled={props.runState.stopping}
              title={props.runState.stopping ? copy.stoppingTitle : touch ? copy.stopLabel : copy.stopTitle}
              aria-label={props.runState.stopping ? copy.stoppingLabel : copy.stopLabel}
              onClick={props.runState.onStop}
            >
              {props.runState.stopping ? <Spinner size="sm" /> : <SquareIcon size={13} />}
              {props.runState.stopping ? copy.stopping : copy.stop}
            </button>
          )}
          <button
            type="button"
            className="inline-flex size-8 items-center justify-center rounded-md bg-primary text-primary-foreground outline-none hover:bg-primary-hover focus-visible:ring-2 focus-visible:ring-ring disabled:bg-muted-strong disabled:text-disabled-foreground"
            data-testid="send-message"
            disabled={!canSend}
            title={touch ? copy.send : copy.sendTitle}
            aria-label={copy.send}
            onClick={() => void send()}
          >
            {sending ? <Spinner size="sm" /> : <ArrowUpIcon size={15} />}
          </button>
        </div>
      </div>
      <ImageLightboxDialog
        open={previewImage !== null}
        onOpenChange={(open) => !open && setPreviewImage(null)}
        title={previewImage?.title ?? ""}
        src={previewImage?.src ?? ""}
      />
    </div>
  );
}

function DraftAttachmentChip({
  attachment,
  projectId,
  copy,
  disabled,
  onPreviewImage,
  onOpenFile,
  onRemove,
}: {
  attachment: DraftAttachment;
  projectId: string;
  copy: ReturnType<typeof useT>["workbench"]["composer"];
  disabled: boolean;
  onPreviewImage(target: { title: string; src: string }): void;
  onOpenFile: ((relativePath: string) => void) | undefined;
  onRemove(): void;
}) {
  const [thumbBroken, setThumbBroken] = useState(false);
  const kind = inferAttachmentKind(attachment.id, attachment.kind, attachment.mediaType);
  const relativePath = `.suduo/attachments/${attachment.id}`;

  if (kind === "file") {
    const leaf = attachment.fileName ?? attachment.id.slice(attachment.id.lastIndexOf("/") + 1);
    const label = attachment.size === undefined ? leaf : copy.fileWithSize(leaf, formatBytes(attachment.size));
    const canOpen = projectId !== "" && onOpenFile !== undefined;
    const isTextOrPdf =
      attachment.mediaType !== undefined &&
      (attachment.mediaType.startsWith("text/") || attachment.mediaType === "application/pdf");
    const Icon = isTextOrPdf ? FileTextIcon : FileIcon;
    return (
      <span
        className="inline-flex h-7 max-w-[260px] items-center gap-1 rounded-sm bg-muted pr-1 pl-2 text-caption text-muted-foreground"
        data-testid="attachment-chip"
        data-attachment-id={attachment.id}
        data-attachment-kind="file"
      >
        <button
          type="button"
          disabled={!canOpen}
          className={cn(
            "inline-flex min-w-0 items-center gap-1.5 rounded-xs outline-none",
            canOpen && "cursor-pointer hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
          )}
          title={leaf}
          onClick={() => canOpen && onOpenFile(relativePath)}
        >
          <Icon size={12} className="shrink-0" />
          <span className="truncate">{label}</span>
        </button>
        <ChipRemove label={copy.removeAttachment(leaf)} disabled={disabled} onClick={onRemove} />
      </span>
    );
  }

  const hasCustomName =
    attachment.fileName !== undefined &&
    attachment.fileName !== "" &&
    attachment.fileName !== attachment.id;
  const displayTitle = hasCustomName ? attachment.fileName! : copy.image;
  const label =
    attachment.size === undefined
      ? displayTitle
      : hasCustomName
        ? copy.fileWithSize(attachment.fileName!, formatBytes(attachment.size))
        : copy.imageWithSize(formatBytes(attachment.size));
  const canPreview = projectId !== "" && typeof api.fileRawUrl === "function";
  const src = canPreview ? api.fileRawUrl(projectId, relativePath) : "";
  return (
    <span
      className="inline-flex h-7 max-w-[260px] items-center gap-1 rounded-sm bg-muted pr-1 pl-1.5 text-caption text-muted-foreground"
      data-testid="attachment-chip"
      data-attachment-id={attachment.id}
      data-attachment-kind="image"
    >
      <button
        type="button"
        disabled={!canPreview}
        className={cn(
          "inline-flex min-w-0 items-center gap-1.5 rounded-xs outline-none",
          canPreview && "cursor-pointer hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
        )}
        onClick={() => canPreview && onPreviewImage({ title: displayTitle, src })}
      >
        {canPreview && !thumbBroken ? (
          <img
            src={src}
            alt=""
            className="size-4.5 shrink-0 rounded-xs object-cover"
            onError={() => setThumbBroken(true)}
          />
        ) : (
          <ImageIcon size={12} className="shrink-0" />
        )}
        <span className="truncate">{label}</span>
      </button>
      <ChipRemove label={hasCustomName ? copy.removeAttachment(displayTitle) : copy.removeImage} disabled={disabled} onClick={onRemove} />
    </span>
  );
}

function ensureFileName(file: File): File {
  if (file.name && file.name.trim() !== "") {
    return file;
  }
  const ext =
    file.type === "image/jpeg"
      ? ".jpg"
      : file.type === "image/gif"
        ? ".gif"
        : file.type === "image/webp"
          ? ".webp"
          : file.type.startsWith("image/")
            ? ".png"
            : ".bin";
  return new File([file], `pasted${ext}`, { type: file.type });
}

function PaletteNote({ children }: { children: ReactNode }) {
  return <div className="px-2 py-2 text-small text-subtle-foreground">{children}</div>;
}

function ChipRemove({ label, disabled, onClick }: { label: string; disabled: boolean; onClick(): void }) {
  return (
    <button
      type="button"
      disabled={disabled}
      className="inline-flex size-4 items-center justify-center rounded-xs opacity-70 outline-none hover:bg-black/10 hover:opacity-100 focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40 dark:hover:bg-white/10"
      title={label}
      aria-label={label}
      onClick={onClick}
    >
      <XIcon size={11} />
    </button>
  );
}

/** 上下文用量环：最近一次请求占了模型上下文窗口的多少；超过八成变色提醒。 */
function ContextRing({ usage }: { usage: ContextUsage }) {
  const t = useT();
  if (usage.contextWindow === null) return null;
  const ratio = Math.min(1, usage.usedTokens / usage.contextWindow);
  const percent = Math.round(ratio * 100);
  const radius = 7;
  const circumference = 2 * Math.PI * radius;
  const tone = ratio >= 0.9 ? "text-danger" : ratio >= 0.8 ? "text-warning" : "text-primary-text";
  return (
    <span
      className="inline-flex h-7 items-center gap-1 px-1 text-caption text-subtle-foreground"
      title={t.workbench.composer.context.title(percent, formatTokens(usage.usedTokens), formatTokens(usage.contextWindow))}
      data-testid="context-ring"
    >
      <svg viewBox="0 0 18 18" className="size-4 -rotate-90" aria-hidden="true">
        <circle cx="9" cy="9" r={radius} fill="none" stroke="currentColor" strokeWidth="2" className="text-muted-strong" />
        <circle
          cx="9"
          cy="9"
          r={radius}
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeDasharray={`${circumference * ratio} ${circumference}`}
          className={tone}
        />
      </svg>
      <span className="sr-only">{t.workbench.composer.context.used}</span>
      {percent}%
    </span>
  );
}

function formatTokens(value: number): string {
  return value >= 1000 ? `${Math.round(value / 1000)}k` : String(value);
}

function isActiveRun(status: SessionUiStatus): boolean {
  return status === "running" || status === "approval";
}

/**
 * 输入框上方的队列面板（PR5）：列出排队项，可编辑 / 删除 / 取回；暂停时说清理由并给「恢复」。
 * 只承诺当前标签页，标题里直说。
 */
function QueuePanel({ sessionId, queue, onTake }: { sessionId: string; queue: ComposerQueue; onTake(id: string): void }) {
  const t = useT();
  const copy = t.workbench.composer.queuePanel;
  // 正在改的那一项：切换语言时带过重建（i18n/carry.ts）。
  const carryKey = `queue-edit:${sessionId}`;
  const carried = useCarried<{ id: string; text: string } | null>(carryKey);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(carried ?? null);
  useCarrySource(carryKey, () => editing);
  if (queue.items.length === 0 && queue.status !== "paused") {
    return null;
  }
  const link =
    "rounded-xs px-1 text-caption text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring";
  return (
    <div className="mb-2 rounded-md border border-border bg-card px-3 py-2" data-testid="queue-panel" data-status={queue.status}>
      <div className="flex items-center gap-2 text-caption">
        <b className="font-medium text-foreground">{copy.title(queue.items.length)}</b>
        <span className="text-subtle-foreground">{copy.scope}</span>
      </div>
      {queue.status === "paused" && queue.pausedReason !== null && (
        <div className="mt-1.5 flex items-center gap-2 rounded-sm bg-warning-soft px-2 py-1 text-caption text-foreground" data-testid="queue-paused" data-reason={queue.pausedReason} role="status">
          <span className="flex-1">{copy.paused(copy.pausedReasons[queue.pausedReason])}</span>
          {/* 每一种暂停都给恢复入口（需求 4.3）；没有可发项时恢复只是解除暂停，不会发任何东西。 */}
          <button type="button" className={link} data-testid="queue-resume" onClick={queue.onResume}>
            {copy.resume}
          </button>
        </div>
      )}
      <ol className="m-0 mt-1 flex list-none flex-col p-0">
        {queue.items.map((item, index) => (
          <li
            className="flex min-h-7 items-center gap-2 border-t border-border py-1 first:border-t-0"
            data-testid="queue-item"
            data-index={index}
            data-item-id={item.id}
            key={item.id}
            {...(item.unconfirmed === true ? { "data-unconfirmed": "true" } : {})}
          >
            {editing?.id === item.id ? (
              <div className="flex w-full flex-col gap-1.5">
                <textarea
                  rows={2}
                  aria-label={copy.editLabel}
                  className="w-full resize-none rounded-sm border border-border bg-background px-2 py-1 text-small text-foreground outline-none focus:border-primary touch:text-[16px]"
                  value={editing.text}
                  onChange={(event) => setEditing({ id: item.id, text: event.target.value })}
                />
                <div className="flex justify-end gap-1">
                  <button
                    type="button"
                    className={link}
                    onClick={() => {
                      queue.onUpdate(item.id, editing.text);
                      setEditing(null);
                    }}
                  >
                    {copy.save}
                  </button>
                  <button type="button" className={link} onClick={() => setEditing(null)}>{copy.cancel}</button>
                </div>
              </div>
            ) : (
              <>
                <span className="w-4 shrink-0 text-caption text-subtle-foreground">{index + 1}</span>
                <span className="flex min-w-0 flex-1 items-center gap-1.5 truncate text-small text-foreground" title={item.text}>
                  {item.unconfirmed === true && <QueueTag>{copy.unconfirmed}</QueueTag>}
                  {item.skill !== undefined && (
                    <QueueTag>
                      <ZapIcon size={11} />
                      {item.skill.name}
                    </QueueTag>
                  )}
                  <span className="truncate">{item.text === "" ? copy.noText : item.text}</span>
                  {item.attachmentIds.length > 0 && (
                    <QueueTag>
                      <ImageIcon size={11} />
                      {item.attachmentIds.length}
                    </QueueTag>
                  )}
                </span>
                <span className="flex shrink-0 gap-0.5">
                  <button type="button" className={link} data-testid="queue-item-edit" onClick={() => setEditing({ id: item.id, text: item.text })}>
                    {copy.edit}
                  </button>
                  <button type="button" className={link} data-testid="queue-item-take" onClick={() => onTake(item.id)}>
                    {copy.take}
                  </button>
                  <button type="button" className={link} data-testid="queue-item-delete" onClick={() => queue.onRemove(item.id)}>
                    {copy.remove}
                  </button>
                </span>
              </>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}

function QueueTag({ children }: { children: ReactNode }) {
  return <span className="inline-flex shrink-0 items-center gap-0.5 rounded-xs bg-muted px-1 text-caption text-muted-foreground">{children}</span>;
}

/**
 * 输入框上方那一行：跑没跑、跑到哪、跑了多久；等审批时换成「等你确认」，不再转圈。
 * 状态语义与会话头徽章来自同一判定函数，这里只是多说了步骤与时长。
 */
function RunStatusLine({ runState }: { runState: ComposerRunState | undefined }) {
  const t = useT();
  const copy = t.workbench.composer;
  if (runState === undefined || !isActiveRun(runState.status)) {
    return null;
  }
  if (runState.status === "approval") {
    return (
      <div className="mb-1.5 flex items-center gap-2 px-1 text-caption" data-testid="run-status-line" data-status="approval" role="status">
        <span className="size-2 rounded-full bg-warning" aria-hidden="true" />
        <span className="font-medium text-foreground">{copy.run.waiting(runState.pendingApprovals)}</span>
        <button
          type="button"
          className="rounded-xs px-1 text-primary-text outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="run-status-approval-link"
          onClick={runState.onJumpToApproval}
        >
          {copy.run.review}
        </button>
      </div>
    );
  }
  return (
    <div className="mb-1.5 flex min-w-0 items-center gap-2 px-1 text-caption text-muted-foreground" data-testid="run-status-line" data-status="running" role="status">
      <span className="relative flex size-2 shrink-0" aria-hidden="true">
        <span className="absolute inline-flex size-full animate-ping rounded-full bg-primary opacity-50 motion-reduce:animate-none" />
        <span className="relative inline-flex size-2 rounded-full bg-primary" />
      </span>
      <span className="shrink-0 font-medium text-foreground">
        {runState.stopping
          ? copy.stopping
          : runState.backgroundCount !== undefined && runState.backgroundCount > 0
            ? copy.run.backgroundWorking(runState.backgroundCount)
            : copy.run.working}
      </span>
      <span aria-hidden="true">·</span>
      <span className="min-w-0 truncate" data-testid="run-status-step">{runState.stepText ?? copy.run.running}</span>
      {runState.elapsedMs !== null && (
        <>
          <span aria-hidden="true">·</span>
          <span className="shrink-0 font-mono" data-testid="run-status-elapsed">{formatDuration(runState.elapsedMs)}</span>
        </>
      )}
    </div>
  );
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}
