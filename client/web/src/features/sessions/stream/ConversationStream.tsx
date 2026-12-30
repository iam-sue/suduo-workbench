import type { DelegationDto, ReviewDto, SessionRoundSummaryDto } from "@suduo/client-contracts";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDownIcon, InfoIcon, QuoteIcon, Share2Icon, TriangleAlertIcon } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  SelectionToolbar,
  type SelectionSnapshot,
  type SelectionToolbarAction,
  type SelectionToolbarResolution,
} from "../../../components/SelectionToolbar.js";
import type { TimelineEntry, TimelineNotice } from "../../../event-projection/timeline.js";
import type { StreamScrollActivity } from "../../../session/history-loader.js";
import { useCarried, useCarrySource, useT } from "../../../i18n/provider.js";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { useLayoutTier } from "../../../ui/layout-tier.js";
import { buildTimelineRoundIndex, resolveSessionMessageSelection } from "../room-share-card.js";
import { useAbsorbAfterCommit, useMomentumShift } from "./momentum-shift.js";
import { TurnView, type TurnViewActions } from "./TurnView.js";
import { StreamUserEntry, type NoticeCardTarget, type NoticeStreamContext } from "./NoticeMessage.js";
import { DelegationCard, QueuedRow } from "./DelegationCard.js";
import { ReviewCard } from "./ReviewCard.js";
import { SharedDraftCard } from "./SharedDraftCard.js";

/**
 * 会话消息流（需求 §4.5）：按时间线渲染，内容最宽 760px 居中。
 * - 贴底跟随：在底部时新内容自动滚入；往上翻时不打扰，出现「有新内容」；
 * - 长会话（条目多于阈值）用虚拟列表，只渲染可见附近的条目；短会话整段渲染，避免测量抖动；
 * - 更早的记录在后台从新到旧补上来（需求「会话打开加载优化」）：往上翻着时，前面多出内容不挪动正在看的那一条。
 */
const VIRTUALIZE_AFTER = 80;
const NEAR_BOTTOM_PX = 96;

/** 虚拟列表每一行底下留的间距（行上的 pb-6），整段渲染时是条目之间的 gap-6：同一个数。 */
const ROW_GAP_PX = 24;

const estimateEntrySize = (entry: TimelineEntry | undefined): number => (entry?.kind === "turn" ? 240 : 72);

/** 离底部这么近就算已经到底（取整误差、回弹）。 */
const AT_BOTTOM_EPSILON_PX = 2;

/**
 * 滚动后还要不要跟着底部走。离底部不远就跟；但手指正往上拖时马上放开——否则离底部几十像素内
 * 有新内容进来，会把人拽回底部。放开后要往下滚、或真正回到底部才重新跟。导出供测试。
 */
export function nextAtBottom(input: { following: boolean; distance: number; moved: number; touching: boolean }): boolean {
  if (input.distance >= NEAR_BOTTOM_PX) return false;
  if (input.distance <= AT_BOTTOM_EPSILON_PX) return true;
  if (input.touching && input.moved < 0) return false;
  return input.following || input.moved > 0;
}

export interface ReadingAnchor {
  id: string;
  /** 这一条的顶边离滚动区顶边多远（压着顶边的是负数）。 */
  offset: number;
  /** 列表容器在滚动内容里的起点（上内边距 + 「正在加载更早的记录」那一行）。 */
  listTop: number;
  /**
   * 整段渲染时各条目现在的高度：切到虚拟列表时当它们的初始尺寸。已经显示过的条目一上来就是真实高度，
   * 位置不用等量完再挪，可滚动的范围也够落到原位。
   */
  heights: Map<string, number>;
}

/** 整段渲染时找「正在看的那一条」：视口里最靠上的那一条（多半压着顶边）。导出供测试。 */
export function findReadingAnchor(scroll: HTMLElement, list: HTMLElement | null, timeline: readonly TimelineEntry[]): ReadingAnchor | null {
  if (list === null) return null;
  const view = scroll.getBoundingClientRect();
  const heights = new Map<string, number>();
  let anchor: { id: string; offset: number } | null = null;
  for (let index = 0; index < list.children.length; index += 1) {
    const entry = timeline[index];
    const child = list.children[index];
    if (entry === undefined || child === undefined) break;
    const rect = child.getBoundingClientRect();
    heights.set(entry.id, rect.height);
    if (anchor === null && rect.bottom > view.top && rect.top < view.bottom) {
      anchor = { id: entry.id, offset: rect.top - view.top };
    }
  }
  if (anchor === null) return null;
  return { ...anchor, listTop: list.getBoundingClientRect().top - view.top + scroll.scrollTop, heights };
}

export function ConversationStream({
  timeline,
  historyLoading,
  historyFailed = false,
  onRetryHistory,
  scrollActivity,
  turnSlots,
  rounds = null,
  now,
  actions,
  empty,
  scrollCarryKey = null,
  leadAgentName = null,
  delegatedFromAgent = null,
}: {
  timeline: TimelineEntry[];
  historyLoading: boolean;
  /** 更早的记录重试几次仍没取回来：顶部给一行说明和「重试」。 */
  historyFailed?: boolean;
  onRetryHistory?: () => void;
  /** 滚动动静记在这里：补历史的一方据此等滚动停下再往前面加内容（session/history-loader.ts）。 */
  scrollActivity?: { current: StreamScrollActivity };
  turnSlots?: ReadonlyMap<string, ReactNode>;
  /** 服务端回合摘要（含 turnId）：把时间线上的回合对上服务端回合序号；缺失时按时间线先后退回。 */
  rounds?: readonly SessionRoundSummaryDto[] | null;
  now: number;
  actions: TurnViewActions;
  empty: ReactNode;
  /**
   * 切换语言时带过重建的滚动位置用的 key（i18n/carry.ts）。会话页与房间里的执行过程可能同时挂着，
   * 由调用方给出区分对象的 key（会话 id / 执行 id）；不给就不带。
   */
  scrollCarryKey?: string | null;
  /** 当前会话所属 Agent 显示名（验收提醒事件行用）。 */
  leadAgentName?: string | null;
  /** 委派子会话的发起方 Agent 名（「来自 <发起方>」气泡头用）。 */
  delegatedFromAgent?: string | null;
}) {
  const t = useT();
  const phone = useLayoutTier() === "phone";
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const plainListRef = useRef<HTMLDivElement>(null);
  const momentum = useMomentumShift(scrollRef);
  // 整段渲染、人往上翻着时正在看的那一条：补进更早的条目让列表切到虚拟列表的那一次，靠它留在原位。
  const readingAnchor = useRef<ReadingAnchor | null>(null);
  // 读到一半往上翻着时切换语言（别的标签页改的）：重建后回到原来的位置，不跳到底部（i18n/carry.ts）。
  const carriedScroll = useCarried<{ atBottom: boolean; top: number }>(scrollCarryKey);
  const atBottom = useRef(carriedScroll?.atBottom ?? true);
  useCarrySource(scrollCarryKey, () => ({ atBottom: atBottom.current, top: (scrollRef.current?.scrollTop ?? 0) + momentum.shift.current }));
  useLayoutEffect(() => {
    if (carriedScroll === undefined || carriedScroll.atBottom || scrollRef.current === null) return;
    scrollRef.current.scrollTop = carriedScroll.top;
    // 只在挂载时回到原位；之后照常由滚动决定贴不贴底。
  }, []);
  const [showPill, setShowPill] = useState(false);
  const [scrolledUp, setScrolledUp] = useState(false);
  const virtual = timeline.length > VIRTUALIZE_AFTER;

  /** 虚拟列表里一行的初始尺寸：整段渲染时显示过的用那时的真实高度，其余按类型估。 */
  const initialEntrySize = (entry: TimelineEntry | undefined): number => {
    const known = entry === undefined ? undefined : readingAnchor.current?.heights.get(entry.id);
    return known === undefined ? estimateEntrySize(entry) : known + ROW_GAP_PX;
  };

  const virtualizer = useVirtualizer<HTMLDivElement, Element>({
    ...momentum.options,
    count: virtual ? timeline.length : 0,
    // 整段渲染期间不启用：切到虚拟列表时库从 initialOffset 起步，而不是拿着整段渲染时的滚动位置
    // （那个数对不上估算出来的高度，库会把它当成「在底部」一路跟到底）。
    enabled: virtual,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => initialEntrySize(timeline[index]),
    getItemKey: (index) => timeline[index]?.id ?? index,
    overscan: 6,
    // 前面补进更早的条目时，按「正在看的那一条」定住滚动位置（库内置；iOS 惯性滚动中会延后调整）。
    anchorTo: "end",
    // 切到虚拟列表时的起点：在底部就留在原处（随后照常贴底）；往上翻着就落在正在看的那一条上——
    // 它前面的条目按估算高度排，之后量出真实高度时库会自己补偿。
    initialOffset: () => {
      const element = scrollRef.current;
      // 挂载的第一次渲染还没有滚动区：带着原位置重建的（切换语言）从原位置起步，否则从头。
      if (element === null) return carriedScroll !== undefined && !carriedScroll.atBottom ? carriedScroll.top : 0;
      const reading = readingAnchor.current;
      if (atBottom.current || reading === null) return element.scrollTop;
      const index = timeline.findIndex((entry) => entry.id === reading.id);
      if (index < 0) return element.scrollTop;
      let start = 0;
      for (let before = 0; before < index; before += 1) start += initialEntrySize(timeline[before]);
      return Math.max(0, reading.listTop + start - reading.offset);
    },
  });

  useAbsorbAfterCommit(virtualizer, momentum);
  const measureRow = useCallback(
    (node: Element | null) => {
      momentum.measuring.current = true;
      try {
        virtualizer.measureElement(node);
      } finally {
        momentum.measuring.current = false;
      }
    },
    [virtualizer, momentum.measuring],
  );

  // 滚动区上一次量到的可见高度（见 onScroll：变矮的那一截不算人往上翻了）。
  const viewHeight = useRef(0);
  const lastTop = useRef(0);

  const stickToBottom = useCallback(() => {
    const element = scrollRef.current;
    if (element === null) return;
    element.scrollTop = element.scrollHeight;
  }, []);

  // 内容变化（新条目、流式文字变长、步骤展开）时，在底部就继续贴底。
  useLayoutEffect(() => {
    const content = contentRef.current;
    if (content === null || typeof ResizeObserver === "undefined") return undefined;
    // 只负责贴底；「有新内容」只看时间线本身有没有变化（自己展开步骤不算）。
    const observer = new ResizeObserver(() => {
      if (atBottom.current) stickToBottom();
      const element = scrollRef.current;
      if (element !== null) viewHeight.current = element.clientHeight;
    });
    observer.observe(content);
    // 滚动区自己变矮（输入框上方冒出提示条、手机弹出键盘）时内容高度没变，同样要贴回底部：
    // 先显示最新内容之后，这些提示往往比内容晚出现，不补这一下最后几行会被挡住。
    const scrollElement = scrollRef.current;
    if (scrollElement !== null) observer.observe(scrollElement);
    return () => observer.disconnect();
  }, [stickToBottom]);

  // 人往上翻着时，上面的内容变了（前面补进更早的条目、顶上那行「正在加载更早的记录…」出现或消失），
  // 正在看的那一条留在原地。三种情况放在同一处算：分开各补各的话，最后一页与那行提示消失落在同一次提交时会补两遍。
  // - 整段渲染：对着「正在看的那一条」现在的位置摆回去，上面怎么变的都算在内，下面新长出来的不算。
  // - 刚切到虚拟列表：库已经按 initialOffset 落位，但那一条后面的条目还是估算高度时可滚动范围可能暂时不够，
  //   位置会被夹住。对着真实位置再摆几帧（时间线再变、或人自己动了滚轮 / 手指就作废，交回给 anchorTo）。
  // - 已经是虚拟列表：条目的增减由库的 anchorTo 处理；列表上方那行提示的高度变化库不知道，这里补。
  const previousVirtual = useRef(virtual);
  const settleFrame = useRef(0);
  const statusRowRef = useRef<HTMLParagraphElement>(null);
  const statusRowSpace = useRef(0);
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element === null) return;
    const wasVirtual = previousVirtual.current;
    previousVirtual.current = virtual;
    const statusRow = statusRowRef.current;
    const space =
      statusRow === null ? 0 : statusRow.offsetHeight + (Number.parseFloat(window.getComputedStyle(statusRow).marginBottom) || 0);
    const statusDelta = space - statusRowSpace.current;
    statusRowSpace.current = space;
    window.cancelAnimationFrame(settleFrame.current);
    if (virtual && !wasVirtual) {
      // 列表整个换了一批节点：被手指按着的那一行不在了，抬手的事件到不了这里。真在滑的话滚动事件照样会来。
      if (scrollActivity !== undefined) scrollActivity.current.touching = false;
    }
    if (atBottom.current) return;
    const reading = readingAnchor.current;
    const index = reading === null ? -1 : timeline.findIndex((entry) => entry.id === reading.id);
    const driftOf = (row: Element | null | undefined): number =>
      row === null || row === undefined || reading === null
        ? 0
        : row.getBoundingClientRect().top - element.getBoundingClientRect().top - reading.offset;
    if (!virtual) {
      if (wasVirtual || index < 0) return;
      const drift = driftOf(plainListRef.current?.children[index]);
      if (Math.abs(drift) >= 1) element.scrollTop += drift;
      return;
    }
    if (!wasVirtual) {
      if (index < 0) return;
      let frames = 0;
      const settle = () => {
        if (atBottom.current) return;
        const drift = driftOf(element.querySelector<HTMLElement>(`[data-index="${String(index)}"]`));
        if (Math.abs(drift) >= 1) element.scrollTop += drift;
        frames += 1;
        if (frames < 4) settleFrame.current = window.requestAnimationFrame(settle);
      };
      settle();
      return;
    }
    momentum.compensate(statusDelta);
  }, [timeline, virtual, historyLoading, historyFailed]);
  useEffect(() => () => window.cancelAnimationFrame(settleFrame.current), []);

  useLayoutEffect(() => {
    if (atBottom.current) {
      if (virtual && timeline.length > 0) virtualizer.scrollToIndex(timeline.length - 1, { align: "end" });
      stickToBottom();
    }
  }, [timeline, virtual, virtualizer, stickToBottom]);

  // 「有新内容」只看内容指纹（条目数、最后一条的块数与文字量），不看数组引用：重渲染不等于有新内容。
  const fingerprint = timelineFingerprint(timeline);
  const seenFingerprint = useRef(fingerprint);
  useEffect(() => {
    if (seenFingerprint.current === fingerprint) return;
    seenFingerprint.current = fingerprint;
    setShowPill(!atBottom.current);
  }, [fingerprint]);

  const onScroll = () => {
    const element = scrollRef.current;
    if (element === null) return;
    // 滚动区刚变矮、上面的观察者还没轮到贴回底部时（同一帧里滚动事件先到），少掉的那一截不算「人往上翻了」。
    const shrunk = Math.max(0, viewHeight.current - element.clientHeight);
    atBottom.current = nextAtBottom({
      following: atBottom.current,
      distance: element.scrollHeight - element.scrollTop - element.clientHeight - shrunk,
      moved: element.scrollTop - lastTop.current,
      touching: momentum.touching.current,
    });
    lastTop.current = element.scrollTop;
    // 虚拟列表里不用记（库自己按条目定位）；留着上一次的值，它那一条的初始尺寸还要用。
    if (!virtual) readingAnchor.current = atBottom.current ? null : findReadingAnchor(element, plainListRef.current, timeline);
    if (scrollActivity !== undefined) {
      scrollActivity.current.lastScrollAt = Date.now();
      scrollActivity.current.atBottom = atBottom.current;
    }
    if (atBottom.current) {
      setShowPill(false);
      setScrolledUp(false);
    } else if (phone) {
      setScrolledUp(true);
    }
  };

  const setTouching = (touching: boolean) => {
    if (scrollActivity === undefined) return;
    scrollActivity.current.touching = touching;
    if (touching) scrollActivity.current.lastTouchAt = Date.now();
  };
  // 挂载时从头记：上一个会话留下的「手指还按着」不能带过来；「在不在底部」报一次（切换语言重建后可能是带着原位置回来的）。
  useEffect(() => {
    if (scrollActivity !== undefined) scrollActivity.current = { touching: false, lastTouchAt: 0, lastScrollAt: 0, atBottom: atBottom.current };
  }, [scrollActivity]);

  // 这个会话现在有没有回合在跑：委派卡据此分「发起 Agent 正在验收」与「它没下结论就结束了」（主理与执行 4.16）。
  const leadRunning = timeline.some((entry) => entry.kind === "turn" && entry.turn.status === "running");

  const delegations = useMemo(() => {
    const map = new Map<string, DelegationDto>();
    for (const entry of timeline) {
      if (entry.kind === "delegation") map.set(entry.delegation.id, entry.delegation);
    }
    return map;
  }, [timeline]);

  const reviews = useMemo(() => {
    const map = new Map<string, ReviewDto>();
    for (const entry of timeline) {
      if (entry.kind === "review") map.set(entry.review.id, entry.review);
    }
    return map;
  }, [timeline]);

  const flashTimers = useRef<Map<HTMLElement, number>>(new Map());
  useEffect(() => {
    const timers = flashTimers.current;
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
    };
  }, []);

  const flashCard = useCallback((element: HTMLElement) => {
    element.scrollIntoView?.({ behavior: "smooth", block: "center" });
    const previous = flashTimers.current.get(element);
    if (previous !== undefined) window.clearTimeout(previous);
    element.dataset["flash"] = "false";
    void element.offsetWidth;
    element.dataset["flash"] = "true";
    const timer = window.setTimeout(() => {
      element.dataset["flash"] = "false";
      flashTimers.current.delete(element);
    }, 2_000);
    flashTimers.current.set(element, timer);
  }, []);

  const jumpToCard = useCallback(
    (target: NoticeCardTarget): boolean => {
      const targetIndex = timeline.findIndex(
        (entry) =>
          (target.kind === "delegation" && entry.kind === "delegation" && entry.delegation.id === target.id) ||
          (target.kind === "review" && entry.kind === "review" && entry.review.id === target.id),
      );
      if (targetIndex === -1) return false;
      atBottom.current = false;
      momentum.commit();
      if (virtual) virtualizer.scrollToIndex(targetIndex, { align: "center" });
      const attr = target.kind === "delegation" ? "data-delegation-id" : "data-review-id";
      const findElement = (): HTMLElement | null => {
        const root = scrollRef.current ?? document;
        for (const candidate of root.querySelectorAll<HTMLElement>(`[${attr}]`)) {
          if (candidate.getAttribute(attr) === target.id) return candidate;
        }
        return null;
      };
      const immediate = findElement();
      if (immediate !== null) {
        flashCard(immediate);
        return true;
      }
      // 虚拟列表刚滚过去时等节点挂载后再高亮。
      let tries = 0;
      const retry = () => {
        const found = findElement();
        if (found !== null) {
          flashCard(found);
          return;
        }
        if (tries++ < 6) window.requestAnimationFrame(retry);
      };
      window.requestAnimationFrame(retry);
      return true;
    },
    [timeline, virtual, virtualizer, flashCard, momentum.commit],
  );

  const noticeContext = useMemo<NoticeStreamContext>(
    () => ({
      delegations,
      reviews,
      leadAgentName,
      delegatedFromAgent,
      onJumpToCard: jumpToCard,
    }),
    [delegations, reviews, leadAgentName, delegatedFromAgent, jumpToCard],
  );

  const roundIndexes = useMemo(() => buildTimelineRoundIndex(timeline, rounds), [timeline, rounds]);
  const selectionEnabled = actions.onShareExcerpt !== undefined || actions.onQuoteToInput !== undefined;
  const resolveSelection = useCallback(
    (selection: SelectionSnapshot): SelectionToolbarResolution | null => {
      if (!selectionEnabled || contentRef.current === null) return null;
      const hit = resolveSessionMessageSelection(selection.range, contentRef.current);
      if (hit === null) return null;
      if (hit.kind === "multiple") return { notice: t.sessions.roomShareCard.selection.singleMessageOnly };
      const list: SelectionToolbarAction[] = [];
      if (actions.onShareExcerpt !== undefined) {
        list.push({
          id: "share-to-room",
          label: t.sessions.roomShareCard.selection.shareToRoom,
          icon: <Share2Icon className="size-3.5" aria-hidden="true" />,
          onSelect: (snapshot) =>
            actions.onShareExcerpt?.({ roundIndex: hit.roundIndex, role: hit.role, text: snapshot.text }),
        });
      }
      if (actions.onQuoteToInput !== undefined) {
        list.push({
          id: "quote-to-input",
          label: t.sessions.roomShareCard.selection.quoteToInput,
          icon: <QuoteIcon className="size-3.5" aria-hidden="true" />,
          onSelect: (snapshot) => actions.onQuoteToInput?.(snapshot.text, hit.roundIndex),
        });
      }
      return list.length === 0 ? null : { actions: list };
    },
    [actions, selectionEnabled, t],
  );

  const renderEntry = (entry: TimelineEntry) => {
    switch (entry.kind) {
      case "user":
        return (
          <StreamUserEntry
            message={entry.message}
            actions={actions}
            noticeContext={noticeContext}
            roundIndex={roundIndexes.byUserMessageId.get(entry.message.id)}
          />
        );
      case "turn": {
        const turnRoundIndex = roundIndexes.byTurnEntryId.get(entry.turn.id);
        return (
          <TurnView
            turn={entry.turn}
            slot={entry.turn.turnId === null ? undefined : turnSlots?.get(entry.turn.turnId)}
            now={now}
            actions={actions}
            noticeContext={noticeContext}
            {...(turnRoundIndex === undefined ? {} : { roundIndex: turnRoundIndex })}
            userRoundIndex={roundIndexes.byUserMessageId}
          />
        );
      }
      case "notice":
        return <NoticeRow notice={entry.notice} />;
      case "delegation":
        return <DelegationCard delegation={entry.delegation} leadRunning={leadRunning} />;
      case "review":
        return <ReviewCard review={entry.review} />;
      case "sharedDraft":
        return <SharedDraftCard draft={entry.draft} />;
      case "queued":
        return entry.state === "waiting" ? <QueuedRow itemId={entry.itemId} /> : null;
    }
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {selectionEnabled ? (
        <SelectionToolbar
          containerRef={contentRef}
          ariaLabel={t.sessions.roomShareCard.selection.toolbarLabel}
          resolve={resolveSelection}
        />
      ) : null}
      <div
        ref={scrollRef}
        onScroll={onScroll}
        onTouchStart={() => {
          setTouching(true);
          window.cancelAnimationFrame(settleFrame.current);
        }}
        onTouchMove={() => setTouching(true)}
        onTouchEnd={() => setTouching(false)}
        onTouchCancel={() => setTouching(false)}
        onWheel={() => window.cancelAnimationFrame(settleFrame.current)}
        className="min-h-0 flex-1 overflow-y-auto [overflow-anchor:none]"
        data-testid="conversation-stream"
      >
        <div ref={contentRef} className="mx-auto w-full max-w-[808px] px-6 pt-6 pb-4 max-md:px-3 max-md:pt-3 max-md:pb-3">
          {historyLoading ? (
            <p ref={statusRowRef} className="m-0 mb-4 flex items-center justify-center gap-2 text-caption text-subtle-foreground" role="status">
              <Spinner size="sm" />
              {/* 还什么都没显示时是在取第一屏，不是「更早的」。 */}
              {timeline.length === 0 ? t.conversation.stream.loading : t.conversation.stream.loadingHistory}
            </p>
          ) : historyFailed ? (
            <p
              ref={statusRowRef}
              className="m-0 mb-4 flex items-center justify-center gap-2 text-caption text-subtle-foreground"
              role="status"
              data-testid="stream-history-failed"
            >
              {t.conversation.stream.historyFailed}
              {onRetryHistory === undefined ? null : (
                <button
                  type="button"
                  className="rounded-xs font-medium text-primary-text underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:inline-flex max-md:min-h-10 max-md:items-center max-md:px-2"
                  data-testid="stream-history-retry"
                  onClick={onRetryHistory}
                >
                  {t.conversation.stream.historyRetry}
                </button>
              )}
            </p>
          ) : null}
          {timeline.length === 0 && !historyLoading ? empty : null}
          {virtual ? (
            <div className="relative w-full" style={{ height: Math.max(0, virtualizer.getTotalSize() - momentum.shift.current) }}>
              {virtualizer.getVirtualItems().map((item) => {
                const entry = timeline[item.index];
                if (entry === undefined) return null;
                return (
                  <div
                    key={item.key}
                    data-index={item.index}
                    ref={measureRow}
                    className="absolute top-0 left-0 w-full pb-6"
                    style={{ transform: `translateY(${item.start - momentum.shift.current}px)` }}
                  >
                    {renderEntry(entry)}
                  </div>
                );
              })}
            </div>
          ) : (
            <div ref={plainListRef} className="flex flex-col gap-6">
              {timeline.map((entry) => (
                <div key={entry.id}>{renderEntry(entry)}</div>
              ))}
            </div>
          )}
        </div>
      </div>
      {phone ? (
        scrolledUp || showPill ? (
          <button
            type="button"
            data-testid="scroll-to-latest"
            className="absolute right-3 bottom-3 inline-flex min-h-10 items-center gap-1.5 rounded-full border border-border bg-popover px-3.5 text-small font-medium text-foreground shadow-2 outline-none active:bg-popover-hover focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => {
              atBottom.current = true;
              momentum.commit();
              if (virtual && timeline.length > 0) virtualizer.scrollToIndex(timeline.length - 1, { align: "end" });
              stickToBottom();
              setShowPill(false);
              setScrolledUp(false);
            }}
          >
            <ArrowDownIcon className="size-4" aria-hidden="true" />
            {t.conversation.mobile.stream.backToLatest}
          </button>
        ) : null
      ) : showPill ? (
        <button
          type="button"
          className="absolute bottom-3 left-1/2 inline-flex h-7 -translate-x-1/2 items-center gap-1.5 rounded-full border border-border bg-popover px-3 text-caption font-medium text-foreground shadow-2 outline-none hover:bg-popover-hover focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => {
            atBottom.current = true;
            momentum.commit();
            if (virtual && timeline.length > 0) virtualizer.scrollToIndex(timeline.length - 1, { align: "end" });
            stickToBottom();
            setShowPill(false);
          }}
        >
          <ArrowDownIcon className="size-3.5" aria-hidden="true" />
          {t.conversation.stream.newContent}
        </button>
      ) : null}
    </div>
  );
}

function NoticeRow({ notice }: { notice: TimelineNotice }) {
  const Icon = notice.level === "info" ? InfoIcon : TriangleAlertIcon;
  return (
    <p
      className={cn(
        "m-0 flex items-start gap-2 rounded-md px-3 py-2 text-small",
        notice.level === "error" ? "bg-danger-soft text-foreground" : notice.level === "important" ? "bg-warning-soft text-foreground" : "text-muted-foreground",
      )}
      role={notice.level === "error" ? "alert" : "status"}
      data-testid="stream-notice"
      data-level={notice.level}
    >
      <Icon
        className={cn("mt-0.5 size-3.5 shrink-0", notice.level === "error" ? "text-danger" : notice.level === "important" ? "text-warning" : "text-subtle-foreground")}
        aria-hidden="true"
      />
      <span className="min-w-0 break-words">{notice.text}</span>
    </p>
  );
}

function timelineFingerprint(timeline: readonly TimelineEntry[]): string {
  const last = timeline.at(-1);
  if (last === undefined) return "0";
  // 委派卡片的状态会变，最后一项是它时把状态算进去（滚到底部的判断跟着变化）。
  if (last.kind === "delegation") return `${timeline.length}:${last.id}:${last.delegation.status}:${last.delegation.updatedAt}`;
  if (last.kind === "review") return `${timeline.length}:${last.id}:${last.review.status}:${last.review.updatedAt}`;
  if (last.kind === "sharedDraft") return `${timeline.length}:${last.id}:${last.draft.status}:${String(last.draft.updatedAt)}`;
  if (last.kind !== "turn") return `${timeline.length}:${last.id}`;
  let size = 0;
  for (const block of last.turn.blocks) {
    size += block.kind === "text" ? block.text.length : block.kind === "steps" ? block.steps.length * 1000 + block.steps.reduce((sum, step) => sum + step.output.length, 0) : 1;
  }
  return `${timeline.length}:${last.id}:${last.turn.blocks.length}:${size}:${last.turn.status}:${last.turn.error?.message ?? ""}`;
}
