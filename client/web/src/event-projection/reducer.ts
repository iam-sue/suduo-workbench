import {
  MESSAGE_NOTICE_KINDS,
  type BackgroundTaskItem,
  type EventEnvelope,
  type JsonValue,
  type MessageNoticeDto,
  type MessageNoticeKind,
  type MessageRoomSourceDto,
} from "@suduo/client-contracts";
import {
  completedAgentMessageText,
  localizeTurnError,
  noticeOf,
  objectValue,
} from "./shared.js";
import { buildTimeline, type ContextUsage, type TimelineEntry } from "./timeline.js";
import { currentLocale } from "../i18n/locale.js";
import { messagesFor, type Messages } from "../i18n/messages/index.js";

/**
 * 事件投影层（UI 重设计版）。
 *
 * 与旧版的差异：工具/命令 item 不再平铺，而是聚合为 per-turn 的 TurnGroup
 * 状态机（consult 结论 Q1）：
 * - turn 终态事件统一收口未完成 step，避免永久 spinner；
 * - turnId 为 null 的 item 进入独立「未归属过程」组，不猜测归属；
 * - 事件缓存从 turn 中段开始回放时，该组标记 truncatedHead（partial）。
 */

/** 用户消息的归属三态（需求 R3）：只表达能证实的一种，证实不了就退回「已提交」。 */
export type MessageAttribution = "submitted" | "merged" | "new-turn";

export type ConversationAttachment =
  | { kind: "local-image"; attachmentId: string; fileName: string }
  | { kind: "image-url"; url: string; fileName: string }
  | { kind: "local-file"; attachmentId: string; fileName: string; mediaType: string; size?: number };

export interface ConversationMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  ts: number;
  /**
   * 该消息所属的真实回合。
   * user 消息：由 userMessage item 报回的 `clientId → turnId` 映射解析得到
   * （message.submitted 自身不带 turnRef）；找不到映射或映射有歧义时为 null。
   * 它是「已证实的关联事实」，与 attribution 相互独立。
   */
  turnId: string | null;
  /** 发送时生成的关联键（message.submitted.payload.clientTurnId）；assistant 消息为 null。 */
  clientTurnId: string | null;
  /**
   * 归属三态：「这条话是新开了一轮，还是并入了正在跑的一轮」能证实到什么程度。
   * 与 turnId 独立——turnId 已知但该回合未见 turn.started 时仍是 "submitted"。
   * 只对 role=user 有意义；assistant 消息恒为 "new-turn"。
   */
  attribution: MessageAttribution;
  /** 归属到的回合以 interrupted 终止且本条是插入型（merged）：Codex 会清掉未消费的插入输入，这条可能没被处理到。 */
  interruptedNote: boolean;
  attachments: string[];
  /** 结构化附件清单（含图片 URL 与非图片本地文件）；测试夹具只给 attachments 时组件自动按图片回退。 */
  attachmentItems?: ConversationAttachment[];
  /** 随消息发送的 skill 名称（气泡上显示标记，用户能确认已带上）。 */
  skills: string[];
  /** SuDuo 代发消息的标记（代发消息的展示 R1）；人自己打的消息与老消息为 undefined。 */
  notice?: MessageNoticeDto;
  /** 讨论里真人发进共享会话的消息来源（message.submitted.payload.source）；普通消息与老消息为 undefined。 */
  source?: MessageRoomSourceDto;
}

export interface ToolStep {
  id: string;
  turnId: string | null;
  title: string;
  kind: "command" | "file" | "thinking" | "tool";
  status: "running" | "completed" | "aborted";
  background?: boolean;
  detail: string;
  output: string;
  ts: number;
  /** 首次出现的事件 seq。「当前步骤」按它取最新，不按 ts（ts 保留首次时间且同毫秒会并列）。 */
  seq: number;
}

/** 状态行要说的「正在做什么」：running step 里 seq 最大的那个。说法按 kind 决定，不看 title。 */
export interface CurrentStep {
  kind: ToolStep["kind"];
  title: string;
  detail: string;
}

export type TurnStatus =
  | "running"
  | "completed"
  | "interrupted"
  | "failed"
  | "partial";

export interface TurnGroup {
  /** null 表示「未归属过程」（事件缺失 turnRef）。 */
  turnId: string | null;
  status: TurnStatus;
  steps: ToolStep[];
  /** 首个证据（turn.started 或首个 item）的时间。 */
  startedTs: number;
  endedTs: number | null;
  /** 回放从 turn 中段开始（缓存截断），过程记录可能不完整。 */
  truncatedHead: boolean;
  commandCount: number;
  fileCount: number;
  /** turn 失败原因（已本地化）；仅 status === "failed" 时存在。 */
  errorMessage: string | null;
  /** 仍在进行的最新一步；没有 running step 时为 null。 */
  currentStep: CurrentStep | null;
}

export interface StreamNotice {
  id: string;
  ts: number;
  text: string;
  /** important=工作台自己的重要提示（如线程重建）；info=runtime 自带的提示，弱化展示。 */
  level: "important" | "info";
  /** 每次都是一件新发生的事（后台任务被结束、重启时那一轮没收尾）：时间线上不按文字去重。 */
  repeatable?: true;
}

/**
 * 覆盖所有回合（含没有任何 step 的纯文本回合）的终态元数据。
 * 过程卡列表 `turns` 的显示规则不受它影响（无 step 仍不出过程卡）；
 * 动作卡追踪与队列出队节拍都应该等这里的终态，而不是等 `turns`。
 */
export interface TurnMeta {
  turnId: string;
  status: TurnStatus;
  sawStart: boolean;
  startedTs: number;
  endedTs: number | null;
  /** 终态事件（turn.completed / turn.interrupted / turn.start-failed）的 seq；未终态为 null。供出队水位比较，不用投影全局 lastSeq 代替。 */
  endedSeq: number | null;
  /** 仍在进行的最新一步（状态行用）；没有 running step 时为 null。 */
  currentStep: CurrentStep | null;
}

export interface ConversationProjection {
  messages: ConversationMessage[];
  turns: TurnGroup[];
  notices: StreamNotice[];
  runningTurnIds: string[];
  lastSeq: number;
  /** 以真实 turnId 为键；未归属过程（turnId=null）不在其中。 */
  turnMeta: Map<string, TurnMeta>;
  /** 消息流渲染用：用户消息 / 回合 / 会话提示按先后排列（timeline.ts）。 */
  timeline: TimelineEntry[];
  /** 最近一次上下文用量；还没收到用量事件为 null。 */
  usage: ContextUsage | null;
  /**
   * Agent 报的线程当前设置（thread.settings-updated 的最新一条，A4）：Claude 的实际模型、ACP 配置项的当前值；
   * 没报过为 null。模型芯片据此显示当前实际模型。
   */
  threadSettings: ThreadSettings | null;
  /** 当前仍在运行的后台任务（子 Agent、后台命令等）。 */
  backgroundTasks: BackgroundTaskItem[];
  /** 最后一个后台任务刚结束、Agent 正准备启动自动汇总轮首字时的衔接态。 */
  awaitingFollowup: boolean;
}

export interface ThreadSettings {
  model: string | null;
  effort: string | null;
}

interface TurnState {
  key: string;
  turnId: string | null;
  sawStart: boolean;
  /** Agent 自己接着干的回合（turn.started 带 trigger = agent）：不是哪条消息开的，落进来的消息都算并入。 */
  byAgent: boolean;
  terminal: "completed" | "interrupted" | "failed" | null;
  startedTs: number;
  endedTs: number | null;
  endedSeq: number | null;
  steps: Map<string, ToolStep>;
  errorMessage: string | null;
}

const UNATTACHED_KEY = "\u0000unattached";

/**
 * 文字（步骤标题、错误与提示）按调用时的语言取：`t` 默认是当前语言的字典。
 * 投影不缓存（缓存的是原始事件），切换语言时界面整体重建、重新投影，文字随之换成新语言。
 */
export function projectEvents(
  events: readonly EventEnvelope<string, JsonValue>[],
  t: Messages = messagesFor(currentLocale()),
): ConversationProjection {
  const messages: ConversationMessage[] = [];
  const turnStates = new Map<string, TurnState>();
  const order: string[] = [];
  const notices: StreamNotice[] = [];
  /**
   * 归属证据（技术设计 §三-3）：Codex 在 userMessage item 里把我们发送时传的
   * clientId 连同**真正收下它的回合**一起报回来。这里只记事实，归属三态在事件
   * 循环结束后按全貌求值——「T 内 seq 最小」要看完整个回合才知道。
   */
  const userItemsByTurn = new Map<string, Map<string, number>>();
  const clientIdToTurn = new Map<string, string>();
  /** 同一 clientId 被报到两个不同回合 = 歧义事件：无法证实就不说错，整条退回「已提交」。 */
  const conflictingClientIds = new Set<string>();
  const recordUserItem = (turnId: string, clientId: string, seq: number) => {
    const known = clientIdToTurn.get(clientId);
    if (known !== undefined && known !== turnId) {
      conflictingClientIds.add(clientId);
      return;
    }
    clientIdToTurn.set(clientId, turnId);
    const items = userItemsByTurn.get(turnId) ?? new Map<string, number>();
    items.set(clientId, Math.min(items.get(clientId) ?? seq, seq));
    userItemsByTurn.set(turnId, items);
  };

  const turnOf = (turnId: string | null, ts: number): TurnState => {
    const key = turnId ?? UNATTACHED_KEY;
    const existing = turnStates.get(key);
    if (existing) {
      return existing;
    }
    const created: TurnState = {
      key,
      turnId,
      sawStart: false,
      byAgent: false,
      terminal: null,
      startedTs: ts,
      endedTs: null,
      endedSeq: null,
      steps: new Map(),
      errorMessage: null,
    };
    turnStates.set(key, created);
    order.push(key);
    return created;
  };

  const sorted = [...events].sort((left, right) => left.seq - right.seq);
  for (const event of sorted) {
    const payload = objectValue(event.payload);
    const turnId = event.turnRef?.turnId ?? null;
    // 凡带真实 turnId 的事件都让该回合在 turnMeta 里有一条——message.delta 等分支
    // 在下面会直接 continue，不能指望它们各自去建状态。
    if (turnId !== null) {
      turnOf(turnId, event.ts);
    }

    if (event.type === "message.submitted") {
      const content = Array.isArray(payload["content"]) ? payload["content"] : [];
      const text = content
        .map((item) => objectValue(item))
        .filter((item) => item["type"] === "text")
        .map((item) => String(item["text"] ?? ""))
        .join("\n");
      const attachments = content
        .map((item) => objectValue(item))
        .filter((item) => item["type"] === "local-image" || item["type"] === "local-file")
        .map((item) => String(item["attachmentId"] ?? t.timeline.imageAttachment));
      const attachmentItems: ConversationAttachment[] = [];
      for (const rawItem of content) {
        const item = objectValue(rawItem);
        if (item["type"] === "local-image") {
          const attachmentId = String(item["attachmentId"] ?? "");
          if (attachmentId !== "") {
            const explicitName = typeof item["fileName"] === "string" && item["fileName"] !== "" ? item["fileName"] : null;
            attachmentItems.push({
              kind: "local-image",
              attachmentId,
              fileName: explicitName ?? attachmentBaseName(attachmentId) ?? t.timeline.imageAttachment,
            });
          }
        } else if (item["type"] === "image-url") {
          const url = String(item["url"] ?? "");
          if (url !== "") {
            attachmentItems.push({
              kind: "image-url",
              url,
              fileName: urlBaseName(url) ?? t.timeline.imageAttachment,
            });
          }
        } else if (item["type"] === "local-file") {
          const attachmentId = String(item["attachmentId"] ?? "");
          if (attachmentId !== "") {
            const explicitName = typeof item["fileName"] === "string" && item["fileName"] !== "" ? item["fileName"] : null;
            const mediaType = typeof item["mediaType"] === "string" && item["mediaType"] !== "" ? item["mediaType"] : "application/octet-stream";
            const size = typeof item["size"] === "number" && Number.isFinite(item["size"]) ? item["size"] : undefined;
            attachmentItems.push({
              kind: "local-file",
              attachmentId,
              fileName: explicitName ?? attachmentBaseName(attachmentId) ?? attachmentId,
              mediaType,
              ...(size === undefined ? {} : { size }),
            });
          }
        }
      }
      const skills = content
        .map((item) => objectValue(item))
        .filter((item) => item["type"] === "skill")
        .map((item) => String(item["name"] ?? "skill"));
      const notice = parseMessageNotice(payload["notice"]);
      const source = parseMessageRoomSource(payload["source"]);
      messages.push({
        id: event.eventId,
        role: "user",
        text,
        ts: event.ts,
        // message.submitted 不带 turnRef；真实回合由循环后的归属求值回填。
        turnId: null,
        clientTurnId:
          typeof payload["clientTurnId"] === "string" ? payload["clientTurnId"] : null,
        attribution: "submitted",
        interruptedNote: false,
        attachments,
        attachmentItems,
        skills,
        ...(notice === undefined ? {} : { notice }),
        ...(source === undefined ? {} : { source }),
      });
      continue;
    }

    if (event.type === "message.delta") {
      // 同一回合可能有多段回复（中间穿插工具步骤）：按 itemId 分段，不能按回合合并，否则后段覆盖前段。
      const itemId = typeof payload["itemId"] === "string" ? payload["itemId"] : null;
      const id = "assistant:" + (itemId ?? turnId ?? event.eventId);
      const existing = messages.find((message) => message.id === id);
      const delta = String(payload["text"] ?? "");
      if (existing) {
        existing.text += delta;
      } else {
        messages.push({
          id,
          role: "assistant",
          text: delta,
          ts: event.ts,
          turnId,
          clientTurnId: null,
          attribution: "new-turn",
          interruptedNote: false,
          attachments: [],
          skills: [],
        });
      }
      continue;
    }

    if (event.type === "turn.started" && turnId) {
      const turn = turnOf(turnId, event.ts);
      turn.sawStart = true;
      turn.startedTs = Math.min(turn.startedTs, event.ts);
      if (objectValue(payload["turn"])["trigger"] === "agent") turn.byAgent = true;
      continue;
    }

    if (
      (event.type === "turn.completed" ||
        event.type === "turn.interrupted" ||
        event.type === "turn.start-failed") &&
      turnId
    ) {
      const turn = turnOf(turnId, event.ts);
      // Codex 的失败回合也走 turn.completed（payload.turn.status = "failed"），
      // 必须读 payload 区分，否则失败被静默显示成「已完成」。
      const nativeTurn = objectValue(payload["turn"]);
      const failedCompletion =
        event.type === "turn.completed" && nativeTurn["status"] === "failed";
      turn.terminal =
        event.type === "turn.completed"
          ? failedCompletion
            ? "failed"
            : "completed"
          : event.type === "turn.interrupted"
            ? "interrupted"
            : "failed";
      if (turn.terminal === "failed") {
        const error = objectValue(nativeTurn["error"] ?? payload["error"]);
        turn.errorMessage = localizeTurnError(
          String(error["message"] ?? payload["message"] ?? ""),
          t,
        );
      }
      turn.endedTs = event.ts;
      turn.endedSeq = event.seq;
      // 终态收口：未完成的普通 step 不再等待 item.completed；已放入后台（background=true）的步骤只在回合中断/失败时中止，正常完成时继续等后台通知。
      for (const step of turn.steps.values()) {
        if (step.status === "running") {
          if (step.background === true && turn.terminal === "completed") continue;
          step.status = turn.terminal === "completed" ? "completed" : "aborted";
        }
      }
      continue;
    }

    const notice = noticeOf(event, t);
    if (notice !== undefined) {
      // 同一条提示每回合都可能重发：按最终展示文本去重，只留最早一条。
      if (notice !== null && !notices.some((existing) => existing.text === notice.text)) notices.push(notice);
      continue;
    }

    // runtime.error / runtime.recovery-required 由时间线（timeline.ts）落到所属回合的错误卡或会话提示，
    // 这里不再记成一个无人读取、也不会清除的全局字符串。

    if (event.type === "item.started" || event.type === "item.completed") {
      const item = objectValue(payload["item"]);
      const itemId = String(item["id"] ?? payload["itemId"] ?? event.eventId);
      const rawType = String(item["type"] ?? "tool");
      if (/^agentmessage$/i.test(rawType)) {
        // 回填端点会过滤 message.delta；agentMessage 的 completed 事件带完整正文，
        // 因此需要能独立重建助手气泡。若此前已有同一 item 的流式文本，完整正文覆盖它避免重复。
        if (event.type === "item.completed") {
          const text = completedAgentMessageText(item, payload);
          const id = "assistant:" + itemId;
          const existing = messages.find((message) => message.id === id);
          if (existing && text !== "") {
            existing.text = text;
          } else if (text !== "") {
            messages.push({
              id,
              role: "assistant",
              text,
              ts: event.ts,
              turnId,
              clientTurnId: null,
              attribution: "new-turn",
              interruptedNote: false,
              attachments: [],
              skills: [],
            });
          }
        }
        continue;
      }
      // 用户消息有独立的 message.submitted 事件，不进工作过程卡；
      // 但它的 item 是归属证据：clientId 对应我们发送时的 clientTurnId，turnRef 是真正收下它的回合。
      if (/^usermessage$/i.test(rawType)) {
        const clientId = item["clientId"];
        if (typeof clientId === "string" && clientId !== "" && turnId !== null) {
          recordUserItem(turnId, clientId, event.seq);
        }
        continue;
      }
      const kind = toolKind(rawType);
      const turn = turnOf(turnId, event.ts);
      const existing = turn.steps.get(itemId);
      const isBackground = item["background"] === true || existing?.background === true;
      turn.steps.set(itemId, {
        id: itemId,
        turnId,
        title: toolTitle(item, kind, t),
        kind,
        status: event.type === "item.completed" ? "completed" : "running",
        ...(isBackground ? { background: true } : {}),
        detail: toolDetail(item),
        output: existing?.output ?? "",
        ts: existing?.ts ?? event.ts,
        seq: existing?.seq ?? event.seq,
      });
      continue;
    }

    if (event.type === "command.output-delta") {
      const itemId = String(payload["itemId"] ?? event.eventId);
      const turn = turnOf(turnId, event.ts);
      const existing = turn.steps.get(itemId) ?? {
        id: itemId,
        turnId,
        title: t.timeline.process.command,
        kind: "command" as const,
        status: "running" as const,
        detail: "",
        output: "",
        ts: event.ts,
        seq: event.seq,
      };
      existing.output += String(payload["delta"] ?? "");
      turn.steps.set(itemId, existing);
    }
  }

  // 归属三态（技术设计 §三-3）：按序求值、命中即停。判据只依赖 Codex 自己的事件次序，
  // 不看本机入账先后、不看 HTTP 响应，因此历史回放与实时得到同一结果。
  for (const message of messages) {
    if (message.role !== "user" || message.clientTurnId === null) {
      continue;
    }
    const clientId = message.clientTurnId;
    if (conflictingClientIds.has(clientId)) {
      continue;
    }
    const attributedTurnId = clientIdToTurn.get(clientId);
    if (attributedTurnId === undefined) {
      continue; // ① 找不到 item → 已提交
    }
    message.turnId = attributedTurnId;
    const state = turnStates.get(attributedTurnId);
    if (!state?.sawStart) {
      continue; // ② 所属回合未见 turn.started → 已提交（关联事实保留在 turnId）
    }
    const items = userItemsByTurn.get(attributedTurnId);
    const mySeq = items?.get(clientId);
    if (items === undefined || mySeq === undefined) {
      continue;
    }
    const firstSeq = Math.min(...items.values());
    // ③ 回合内 seq 最小的 userMessage item → 已作为新一轮；④ 其余 → 已并入当前工作。
    // Agent 自己接着干的回合不是哪条消息开的：落进去的消息哪怕是第一条也算并入（Claude Code 会这样）。
    message.attribution = mySeq === firstSeq && !state.byAgent ? "new-turn" : "merged";
    message.interruptedNote =
      message.attribution === "merged" && state.terminal === "interrupted";
  }

  const bgState = latestBackgroundState(sorted);
  if (bgState.sawUpdate && bgState.tasks.length === 0 && !bgState.awaitingFollowup) {
    for (const state of turnStates.values()) {
      for (const step of state.steps.values()) {
        if (step.background === true && step.status === "running") {
          step.status = "completed";
        }
      }
    }
  }

  const turns: TurnGroup[] = [];
  const runningTurnIds: string[] = [];
  const turnMeta = new Map<string, TurnMeta>();
  for (const key of order) {
    const state = turnStates.get(key);
    if (!state) {
      continue;
    }
    if (state.turnId !== null && state.sawStart && state.terminal === null) {
      runningTurnIds.push(state.turnId);
    }
    if (state.turnId !== null) {
      turnMeta.set(state.turnId, {
        turnId: state.turnId,
        status: turnStatus(state),
        sawStart: state.sawStart,
        startedTs: state.startedTs,
        endedTs: state.endedTs,
        endedSeq: state.endedSeq,
        currentStep: currentStepOf(state),
      });
    }
    // 纯 turn.started/terminal、无任何 step 的 turn 不产出过程卡；
    // 失败 turn 例外——它往往一个 step 都没有（如模型限流），但失败必须可见。
    if (state.steps.size === 0 && state.terminal !== "failed") {
      continue;
    }
    const steps = [...state.steps.values()].sort((left, right) => left.ts - right.ts);
    turns.push({
      turnId: state.turnId,
      status: turnStatus(state),
      steps,
      startedTs: state.startedTs,
      endedTs: state.endedTs,
      truncatedHead: state.turnId !== null && !state.sawStart,
      commandCount: steps.filter((step) => step.kind === "command").length,
      fileCount: steps.filter((step) => step.kind === "file").length,
      errorMessage: state.errorMessage,
      currentStep: currentStepOf(state),
    });
  }
  turns.sort((left, right) => left.startedTs - right.startedTs);

  return {
    messages,
    turns,
    notices,
    runningTurnIds,
    lastSeq: sorted.at(-1)?.seq ?? 0,
    turnMeta,
    ...buildTimeline(sorted, messages, turnMeta, t),
    threadSettings: latestThreadSettings(sorted),
    backgroundTasks: bgState.tasks,
    awaitingFollowup: bgState.awaitingFollowup,
  };
}

function latestBackgroundState(sorted: readonly EventEnvelope<string, JsonValue>[]): {
  sawUpdate: boolean;
  tasks: BackgroundTaskItem[];
  awaitingFollowup: boolean;
} {
  let sawTurnStartedAfter = false;
  for (let index = sorted.length - 1; index >= 0; index -= 1) {
    const event = sorted[index]!;
    if (event.type === "turn.started") {
      sawTurnStartedAfter = true;
      continue;
    }
    if (event.type !== "background.tasks-updated") continue;
    const payload = objectValue(event.payload);
    const rawTasks = Array.isArray(payload["tasks"]) ? payload["tasks"] : [];
    const tasks: BackgroundTaskItem[] = [];
    for (const raw of rawTasks) {
      const item = objectValue(raw);
      const taskId = typeof item["taskId"] === "string" ? item["taskId"] : "";
      if (taskId === "") continue;
      const kindRaw = item["kind"];
      const kind: BackgroundTaskItem["kind"] =
        kindRaw === "agent" || kindRaw === "command" ? kindRaw : "other";
      const title = typeof item["title"] === "string" && item["title"].trim() !== "" ? item["title"].trim() : taskId;
      const detail = typeof item["detail"] === "string" && item["detail"].trim() !== "" ? item["detail"].trim() : undefined;
      const startedAt = typeof item["startedAt"] === "number" && Number.isFinite(item["startedAt"]) ? item["startedAt"] : undefined;
      tasks.push({
        taskId,
        kind,
        title,
        ...(detail === undefined ? {} : { detail }),
        ...(startedAt === undefined ? {} : { startedAt }),
      });
    }
    return {
      sawUpdate: true,
      tasks,
      awaitingFollowup: payload["awaitingFollowup"] === true && !sawTurnStartedAfter,
    };
  }
  return { sawUpdate: false, tasks: [], awaitingFollowup: false };
}

/** 最新一条线程设置（Codex 的 thread/settings/updated 与 Claude / ACP 报的同形：payload.threadSettings）。 */
export function latestThreadSettings(sorted: readonly EventEnvelope<string, JsonValue>[]): ThreadSettings | null {
  for (let index = sorted.length - 1; index >= 0; index -= 1) {
    const event = sorted[index]!;
    if (event.type !== "thread.settings-updated") continue;
    const settings = objectValue(objectValue(event.payload)["threadSettings"]);
    const text = (value: JsonValue | undefined) => (typeof value === "string" && value !== "" ? value : null);
    return { model: text(settings["model"]), effort: text(settings["effort"]) };
  }
  return null;
}

function currentStepOf(state: TurnState): CurrentStep | null {
  let latest: ToolStep | null = null;
  for (const step of state.steps.values()) {
    if (step.status === "running" && (latest === null || step.seq > latest.seq)) {
      latest = step;
    }
  }
  return latest === null ? null : { kind: latest.kind, title: latest.title, detail: latest.detail };
}

function turnStatus(state: TurnState): TurnStatus {
  if (state.terminal !== null) {
    return state.terminal;
  }
  if (state.turnId === null) {
    // 未归属过程无法判定生命周期：有 running step 视为进行中，否则不完整。
    return [...state.steps.values()].some((step) => step.status === "running")
      ? "running"
      : "partial";
  }
  if (state.sawStart) {
    return "running";
  }
  return "partial";
}

function toolKind(value: string): ToolStep["kind"] {
  const lower = value.toLowerCase();
  if (lower.includes("reasoning")) {
    return "thinking";
  }
  if (lower.includes("command")) {
    return "command";
  }
  if (lower.includes("file") || lower.includes("patch")) {
    return "file";
  }
  return "tool";
}

function toolTitle(item: Record<string, JsonValue>, kind: ToolStep["kind"], t: Messages): string {
  if (kind === "command") {
    return t.timeline.process.command;
  }
  if (kind === "file") {
    return t.timeline.process.file;
  }
  if (kind === "thinking") {
    return t.timeline.step.thinking;
  }
  return String(item["name"] ?? item["type"] ?? t.timeline.step.toolCall);
}

function toolDetail(item: Record<string, JsonValue>): string {
  const command = item["command"];
  if (typeof command === "string") {
    return command;
  }
  if (Array.isArray(command)) {
    return command.map(String).join(" ");
  }
  return String(item["path"] ?? item["status"] ?? "");
}

function attachmentBaseName(value: string): string | null {
  const normalized = value.replaceAll("\\", "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1).trim();
  return base === "" ? null : base;
}

function urlBaseName(value: string): string | null {
  try {
    const pathname = new URL(value).pathname;
    const base = decodeURIComponent(pathname.slice(pathname.lastIndexOf("/") + 1)).trim();
    return base === "" ? null : base;
  } catch {
    return null;
  }
}

const VALID_NOTICE_KINDS: ReadonlySet<string> = new Set(MESSAGE_NOTICE_KINDS);

function parseMessageNotice(raw: JsonValue | undefined): MessageNoticeDto | undefined {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, JsonValue>;
  const kind = record["kind"];
  if (typeof kind !== "string" || !VALID_NOTICE_KINDS.has(kind)) return undefined;
  const notice: MessageNoticeDto = { kind: kind as MessageNoticeKind };
  if (typeof record["delegationId"] === "string" && record["delegationId"] !== "") notice.delegationId = record["delegationId"];
  if (typeof record["reviewId"] === "string" && record["reviewId"] !== "") notice.reviewId = record["reviewId"];
  if (record["first"] === true) notice.first = true;
  if (typeof record["label"] === "string" && record["label"] !== "") notice.label = record["label"];
  return notice;
}

function parseMessageRoomSource(raw: JsonValue | undefined): MessageRoomSourceDto | undefined {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, JsonValue>;
  if (record["kind"] !== "room") return undefined;
  const roomId = record["roomId"];
  const roomName = record["roomName"];
  const threadRootId = record["threadRootId"];
  const messageId = record["messageId"];
  const runId = record["runId"];
  const authorRaw = record["author"];
  const byOwner = record["byOwner"];
  if (
    typeof roomId !== "string" ||
    roomId === "" ||
    typeof roomName !== "string" ||
    typeof threadRootId !== "string" ||
    typeof messageId !== "string" ||
    typeof runId !== "string" ||
    typeof byOwner !== "boolean" ||
    authorRaw === null ||
    authorRaw === undefined ||
    typeof authorRaw !== "object" ||
    Array.isArray(authorRaw)
  ) {
    return undefined;
  }
  const author = authorRaw as Record<string, JsonValue>;
  const authorId = author["id"];
  const authorName = author["displayName"];
  if (typeof authorId !== "string" || typeof authorName !== "string") return undefined;
  const request = record["request"];
  return {
    kind: "room",
    roomId,
    roomName,
    threadRootId,
    messageId,
    runId,
    author: { id: authorId, displayName: authorName },
    byOwner,
    ...(typeof request === "string" ? { request } : {}),
  };
}

/** 输入框「上翻上一条」用的最近一条人手打的消息：跳过所有带 notice 的代发消息与讨论发进来的消息。 */
export function lastManualUserText(messages: readonly ConversationMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message !== undefined && message.role === "user" && message.notice === undefined && message.source === undefined) {
      return message.text;
    }
  }
  return null;
}
