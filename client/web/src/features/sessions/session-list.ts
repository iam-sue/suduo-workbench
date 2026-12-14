import type {
  SessionDelegationSummaryDto,
  SessionKind,
  SessionListExternalItemDto,
  SessionListItemDto,
  SessionMarkDto,
  SessionPinDto,
} from "@suduo/client-contracts";
import { formatExternalItemNumber, formatRequirementNumber } from "@suduo/cloud-contracts";
import { infiniteQueryOptions, queryOptions, type InfiniteData } from "@tanstack/react-query";
import { isToday, isYesterday } from "date-fns";
import { api } from "../../api/client.js";
import { currentLocale } from "../../i18n/locale.js";
import { messagesFor, type Messages } from "../../i18n/messages/index.js";
import { sessionUiStatus, type SessionLiveRunState, type SessionUiStatus } from "../../ui/session-status.js";
import {
  applyStoredOrder,
  GROUPS_CONTAINER,
  groupContainer,
  PINNED_CONTAINER,
  sessionItemKey,
  type ListOrder,
} from "./session-order.js";

/**
 * 会话列表（需求 §4.5）：会话页与侧栏只看当前项目（用户 2026-10-01 改口径），我的工作仍跨本机所有项目；
 * 按最后活动时间倒序。
 * 筛选：全部 / 运行中 / 需要我（等你确认或上一轮失败）/ 已结束 / 房间任务（「全部」不含已结束的，会话列表已结束分栏 R2）。
 * 来源（会话列表按来源分组与置顶）：全部 / 普通会话 / Lark 看板 / SuDuo 看板；普通会话一组、每条需求一组，置顶在最上面。
 * 「普通会话」切换项与房间任务按今天 / 昨天 / 更早分组（「普通会话」拖过之后不分段，会话列表拖动排序 R6）。
 * 顺序（会话列表拖动排序）：置顶区、组这一层、每个组里各自独立，没拖过按默认顺序，拖过按人排的顺序（session-order.ts）。
 * 房间任务（共享到讨论里的 Codex 在本机执行的隐藏会话）由服务端按 kind 单独列出，普通筛选里没有它们。
 */
/**
 * 状态筛选；`ended` = 标了已结束的（会话列表已结束分栏）；`left-projects` = 所属项目已不在我的项目列表里的会话
 * （被移出或退出，项目成员与角色 4.6），跨项目列出。
 */
export type SessionFilter = "all" | "running" | "needs-me" | "ended" | "room-tasks" | "left-projects";

/** 地址里 filter 参数认的值（「全部」不写）。 */
export function sessionFilterParam(value: unknown): Exclude<SessionFilter, "all"> | undefined {
  return value === "running" || value === "needs-me" || value === "ended" || value === "room-tasks" || value === "left-projects" ? value : undefined;
}

export const sessionKeys = {
  all: ["sessions"] as const,
  /** remoteProjectId 缺省 = 跨本机所有项目。 */
  list: (state: "active" | "archived", kind: SessionKind = "normal", remoteProjectId?: string) =>
    [
      "sessions",
      "list",
      state,
      ...(kind === "normal" ? [] : [kind]),
      ...(remoteProjectId === undefined ? [] : ["project", remoteProjectId]),
    ] as readonly string[],
  /** 会话关联的 SuDuo 上下文（所属项目、需求）。 */
  context: (sessionId: string) => ["sessions", "context", sessionId] as const,
};

const PAGE_SIZE = 50;

export function sessionListQuery(
  state: "active" | "archived" = "active",
  kind: SessionKind = "normal",
  remoteProjectId?: string,
) {
  return infiniteQueryOptions({
    queryKey: sessionKeys.list(state, kind, remoteProjectId),
    queryFn: ({ pageParam, signal }) =>
      api.listAllSessions(
        {
          state,
          ...(kind === "normal" ? {} : { kind }),
          ...(remoteProjectId === undefined ? {} : { remoteProjectId }),
          limit: PAGE_SIZE,
          ...(pageParam === undefined ? {} : { cursor: pageParam }),
        },
        { signal },
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    // 运行态会变：可见时每 10 秒刷新一次（选中会话另有实时通道）。
    refetchInterval: 10_000,
    refetchIntervalInBackground: false,
    staleTime: 5_000,
  });
}

export type SessionListData = InfiniteData<Awaited<ReturnType<typeof api.listAllSessions>>, unknown>;

/** 一次取全时每页的条数（本机服务允许的上限）与最多取几页。 */
const ALL_PAGE_SIZE = 200;
const ALL_MAX_PAGES = 50;

/**
 * 这个项目在本机的全部会话（逐页取完；X7 复核 L4）：要数全的地方用它——卡片上的「会话进行中」、换表 / 断开前告知「会保留 M 个会话」。
 * 只看第一页会漏掉排在后面的。数据与分页查询同形（只有一页），列表缓存的原地修改、整组失效照样适用。
 */
export function allSessionsQuery(state: "active" | "archived", remoteProjectId?: string) {
  return queryOptions({
    queryKey: [...sessionKeys.list(state, "normal", remoteProjectId), "all-pages"] as readonly string[],
    queryFn: async ({ signal }): Promise<SessionListData> => {
      const items: SessionListItemDto[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < ALL_MAX_PAGES; page += 1) {
        const response = await api.listAllSessions(
          { state, ...(remoteProjectId === undefined ? {} : { remoteProjectId }), limit: ALL_PAGE_SIZE, ...(cursor === undefined ? {} : { cursor }) },
          { signal },
        );
        items.push(...response.items);
        cursor = response.nextCursor ?? undefined;
        if (cursor === undefined) break;
      }
      // 超过上限没取完时留着下一页的位置（nextCursor 不为空），数数的地方据此不写数字。
      return { pages: [{ items, nextCursor: cursor ?? null }], pageParams: [undefined] };
    },
    refetchInterval: 10_000,
    refetchIntervalInBackground: false,
    staleTime: 5_000,
  });
}

/**
 * 在一份会话列表缓存里原地改一条；不是会话列表的缓存（["sessions"] 前缀下还有会话上下文等不分页的，
 * 如 ["sessions","context",id]）原样返回 undefined，调用方跳过。
 */
export function patchSessionListData(data: unknown, id: string, patch: Partial<SessionListItemDto>): SessionListData | undefined {
  if (data === undefined || data === null || !Array.isArray((data as Partial<SessionListData>).pages)) return undefined;
  const list = data as SessionListData;
  return {
    ...list,
    pages: list.pages.map((page) => ({ ...page, items: page.items.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)) })),
  };
}

export function flattenSessions(data: SessionListData | undefined): SessionListItemDto[] {
  if (data === undefined) return [];
  const seen = new Set<string>();
  const items: SessionListItemDto[] = [];
  for (const page of data.pages) {
    for (const item of page.items) {
      // 翻页期间会话变活跃会移到最前：以先出现的为准，不重复显示。
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
  }
  return items;
}

/** 行状态：选中会话优先用实时通道的值，其余用列表里的运行态摘要。 */
export function rowStatus(item: SessionListItemDto, live: SessionLiveRunState | null): SessionUiStatus {
  if (live !== null && live.sessionId === item.id) {
    return sessionUiStatus(item, live.running, live.pendingApprovals, { lastTurnOutcome: live.lastTurnOutcome });
  }
  return sessionUiStatus(item, 0, 0, item.runStatus);
}

export function matchesFilter(status: SessionUiStatus, filter: SessionFilter): boolean {
  // 房间任务：列表本身就是服务端按 kind 取的，不再按状态筛；已结束按标记分，不按状态。
  if (filter === "room-tasks" || filter === "left-projects" || filter === "ended") return true;
  if (filter === "running") return status === "running" || status === "approval";
  if (filter === "needs-me") return status === "approval" || status === "error";
  return true;
}

/** 搜索：标题、需求编号（REQ-12 / 12）、需求标题、项目名、最后一句；有备注时也搜备注（会话列表标记与备注卡片 R8）。 */
export function matchesSearch(item: SessionListItemDto, keyword: string, note: string | null = null): boolean {
  const query = keyword.trim().toLowerCase();
  if (query === "") return true;
  const number = item.requirement?.number ?? null;
  // 从 Lark 行开的会话（X4）：也按短代号（LK-12）与这一行的标题找。
  const external = item.externalItem ?? null;
  const haystack = [
    item.title,
    item.roomTask?.roomName ?? "",
    item.requirement?.title ?? "",
    number === null ? "" : `${formatRequirementNumber(number)} ${number}`,
    external === null ? "" : `${external.number === null ? "" : formatExternalItemNumber("lark", external.number)} ${external.title ?? ""}`,
    item.project.name,
    item.preview?.text ?? "",
    note ?? "",
  ]
    .join("\n")
    .toLowerCase();
  return haystack.includes(query);
}

export interface SessionGroup {
  label: string;
  items: SessionListItemDto[];
}

export function lastActivity(item: SessionListItemDto): number {
  return item.lastActivityAt ?? item.updatedAt ?? item.createdAt;
}

/**
 * 收拢结果（主理会话成员栏 R1）：委派 / 评审子会话从可见列表里拿掉，挂到最上层的可见祖先下；
 * ancestorOf 记录每个被收起的子会话对应的可见祖先，供打开子会话时高亮祖先行（R5.4）。
 */
export interface FoldedSessions {
  visible: SessionListItemDto[];
  folded: Map<string, SessionListItemDto[]>;
  ancestorOf: Map<string, string>;
}

function isFoldableRelation(relation: SessionListItemDto["relation"]): boolean {
  return relation === "delegate" || relation === "review";
}

/**
 * 会话列表收拢（主理会话成员栏 R1）：
 * - relation 为 "delegate" 或 "review"，并且顺着 parentSessionId 往上能在 items 里找到祖先的会话，
 *   从显示里拿掉，挂到最上层的可见祖先下面（孙辈委派 / 评审一并收到最上层）。
 * - 祖先不在 items 里的照旧显示（R1.2）；"continue" 不收（R1.3），由 nestByParent 照旧处理。
 */
export function foldDelegated(items: readonly SessionListItemDto[]): FoldedSessions {
  const byId = new Map(items.map((item) => [item.id, item]));
  const visible: SessionListItemDto[] = [];
  const folded = new Map<string, SessionListItemDto[]>();
  const ancestorOf = new Map<string, string>();

  const findAncestor = (item: SessionListItemDto): SessionListItemDto | null => {
    if (!isFoldableRelation(item.relation)) return null;
    const seen = new Set([item.id]);
    let current = item;
    let ancestor: SessionListItemDto | null = null;
    while (current.parentSessionId != null) {
      const parent = byId.get(current.parentSessionId);
      if (parent === undefined) break;
      // 环（不该出现）兜底：不收拢，避免把会话弄丢。
      if (seen.has(parent.id)) return null;
      seen.add(parent.id);
      ancestor = parent;
      // 父会话本身不是要收拢的类型（普通会话或「接着做」），它就是最上层的可见祖先。
      if (!isFoldableRelation(parent.relation)) break;
      current = parent;
    }
    return ancestor;
  };

  for (const item of items) {
    const ancestor = findAncestor(item);
    if (ancestor === null) {
      visible.push(item);
      continue;
    }
    ancestorOf.set(item.id, ancestor.id);
    const list = folded.get(ancestor.id);
    if (list === undefined) folded.set(ancestor.id, [item]);
    else list.push(item);
  }

  return { visible, folded, ancestorOf };
}

/**
 * 列表以外列会话的地方（我的工作、需求 / Lark 行详情、命令搜索）只留最上层的行（成员栏二期 R7.5）：
 * 委派 / 评审子会话的上级也在这一批里时去掉；上级不在时照旧列出，不会丢。委派不能再往下派，只看直接上级就够。
 */
export function withoutFoldedChildren<T>(
  items: readonly T[],
  sessionOf: (item: T) => Pick<SessionListItemDto, "id" | "parentSessionId" | "relation">,
): T[] {
  const ids = new Set(items.map((item) => sessionOf(item).id));
  return items.filter((item) => {
    const session = sessionOf(item);
    return !(isFoldableRelation(session.relation) && session.parentSessionId != null && ids.has(session.parentSessionId));
  });
}

/** 状态筛选含被收起的子会话：祖先自己命中，或者任一被收起的子会话命中，祖先行就出现。 */
export function matchesStatusWithFolded(
  item: SessionListItemDto,
  folded: ReadonlyMap<string, readonly SessionListItemDto[]> | undefined,
  statusMatches: (entry: SessionListItemDto) => boolean,
): boolean {
  if (statusMatches(item)) return true;
  const children = folded?.get(item.id);
  return children !== undefined && children.some(statusMatches);
}

/**
 * 搜索被收起的子会话（主理会话成员栏 R3）：关键字不为空时返回第一条标题或预览命中的子会话；
 * 不看共同的项目名、需求名，避免搜组标题或项目名时误占提示。没搜或都没命中返回 null。
 */
export function findMatchedFoldedChild(
  item: SessionListItemDto,
  folded: ReadonlyMap<string, readonly SessionListItemDto[]> | undefined,
  keyword: string,
): SessionListItemDto | null {
  const query = keyword.trim().toLowerCase();
  if (query === "") return null;
  const children = folded?.get(item.id);
  if (children === undefined) return null;
  for (const child of children) {
    const haystack = `${child.title}\n${child.preview?.text ?? ""}`.toLowerCase();
    if (haystack.includes(query)) return child;
  }
  return null;
}

/** 会话是否属于指定来源切换项（「全部」包含所有来源）。 */
export function matchesSource(item: Pick<SessionListItemDto, "requirement" | "externalItem">, source: SessionSource): boolean {
  return source === "all" || sourceOfGroup(sourceGroupOf(item).kind) === source;
}

/** 会话是否属于指定分栏（active = 未结束，ended = 已结束，both = 全部）。 */
export function matchesView(item: Pick<SessionListItemDto, "id" | "requirement" | "externalItem">, view: SessionListView, marks: SessionMarks | undefined): boolean {
  if (view === "both") return true;
  return (view === "ended") === (endedAtOf(item, marks) !== null);
}

/**
 * 先按当前来源筛，在里面做委派 / 评审收拢，再按分栏筛最上层的行（主理会话成员栏 R1.2、成员栏二期 R7.1）：
 * - 上级不在当前来源里时，子会话照旧单独显示，不会凭空消失；
 * - 收起的子会话跟着它的上级进出分栏：上级标了已结束，子会话一起去「已结束」，不会单独回到「全部」。
 */
export function foldEligibleSessions(
  items: readonly SessionListItemDto[],
  options: { source?: SessionSource; view?: SessionListView; marks?: SessionMarks } = {},
): FoldedSessions {
  const source = options.source ?? "all";
  const view = options.view ?? "both";
  const all = foldDelegated(items.filter((item) => matchesSource(item, source)));
  if (view === "both") return all;
  const visible = all.visible.filter((item) => matchesView(item, view, options.marks));
  const kept = new Set(visible.map((item) => item.id));
  return {
    visible,
    folded: new Map([...all.folded].filter(([ancestorId]) => kept.has(ancestorId))),
    ancestorOf: new Map([...all.ancestorOf].filter(([, ancestorId]) => kept.has(ancestorId))),
  };
}

/** 列表行成员徽标的参与 Agent 顺序（R2）：发起会话自己的 Agent 在前，然后是 delegationSummary.agentIds 里不同的。 */
export function memberAgentIds(item: Pick<SessionListItemDto, "agentId" | "delegationSummary">): string[] {
  const summary = item.delegationSummary;
  if (summary === undefined) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  const push = (id: string | undefined) => {
    if (id === undefined || id === "" || seen.has(id)) return;
    seen.add(id);
    result.push(id);
  };
  push(item.agentId);
  for (const id of summary.agentIds) push(id);
  return result;
}

/** 列表行成员徽标的摘要文字（R2）：「执行中 N · 待验收 N」，为 0 的项不写，两项都为 0 返回空串。 */
export function formatDelegationSummary(summary: SessionDelegationSummaryDto, t: Messages = messagesFor(currentLocale())): string {
  const parts: string[] = [];
  if (summary.running > 0) parts.push(t.sessions.delegation.running(summary.running));
  if (summary.awaiting > 0) parts.push(t.sessions.delegation.awaiting(summary.awaiting));
  return parts.join(t.sessions.delegation.separator);
}

export function groupByDay(
  items: readonly SessionListItemDto[],
  t: Messages = messagesFor(currentLocale()),
  options?: { source?: SessionSource; view?: SessionListView; marks?: SessionMarks },
): SessionGroup[] {
  const { visible } = foldEligibleSessions(items, options);
  const today: SessionListItemDto[] = [];
  const yesterday: SessionListItemDto[] = [];
  const earlier: SessionListItemDto[] = [];
  for (const item of visible) {
    const at = new Date(lastActivity(item));
    if (isToday(at)) today.push(item);
    else if (isYesterday(at)) yesterday.push(item);
    else earlier.push(item);
  }
  return [
    { label: t.common.time.today, items: today },
    { label: t.common.time.yesterday, items: yesterday },
    { label: t.conversation.list.earlier, items: earlier },
  ].filter((group) => group.items.length > 0);
}

/**
 * 会话树（多 Agent 协作 S7，需求 4.9）：同一组里，接着做 / 委派出来的会话紧跟在父会话后面（缩进一级）；
 * 父会话不在这一组里的照常排，行上另写「接续自」。顺序以外不改变分组。
 */
export function nestByParent(items: readonly SessionListItemDto[]): Array<{ item: SessionListItemDto; nested: boolean }> {
  const ids = new Set(items.map((item) => item.id));
  const children = new Map<string, SessionListItemDto[]>();
  for (const item of items) {
    const parent = item.parentSessionId ?? null;
    if (parent !== null && parent !== item.id && ids.has(parent)) {
      children.set(parent, [...(children.get(parent) ?? []), item]);
    }
  }
  const placed = new Set<string>();
  const result: Array<{ item: SessionListItemDto; nested: boolean }> = [];
  const place = (item: SessionListItemDto, nested: boolean) => {
    if (placed.has(item.id)) return;
    placed.add(item.id);
    result.push({ item, nested });
    for (const child of children.get(item.id) ?? []) place(child, true);
  };
  for (const item of items) {
    const parent = item.parentSessionId ?? null;
    if (parent !== null && parent !== item.id && ids.has(parent)) continue;
    place(item, false);
  }
  // 环（不该出现）等兜底：没放进去的按原顺序补上。
  for (const item of items) place(item, false);
  return result;
}

/**
 * 侧栏「会话」旁的数字：需要你处理的会话数（等你确认或上一轮失败）；被收起的子会话归到可见祖先上只算一次。
 * 侧栏只取列表第一页：子会话在这一页、上级排在后面的页时，子会话按上级算（成员栏二期），
 * 同一个上级的几个子会话只算一次，和会话页收拢后的数一致。上级已归档或删除、子会话单独显示的（少见）
 * 这里也按上级算一次，不另区分。
 */
export function attentionCount(items: readonly SessionListItemDto[], live: SessionLiveRunState | null): number {
  const { visible, folded } = foldDelegated(items);
  const counted = new Set<string>();
  for (const item of visible) {
    if (!matchesStatusWithFolded(item, folded, (entry) => matchesFilter(rowStatus(entry, live), "needs-me"))) continue;
    counted.add(isFoldableRelation(item.relation) && item.parentSessionId != null ? item.parentSessionId : item.id);
  }
  return counted.size;
}

/** 等你确认的数量（行上「等你确认（n 项）」）：选中会话用实时通道的值。 */
export function pendingApprovalCount(item: SessionListItemDto, live: SessionLiveRunState | null): number {
  if (live !== null && live.sessionId === item.id) return live.pendingApprovals;
  return item.runStatus.pendingApprovals;
}

// ── 按来源分组与置顶（会话列表按来源分组与置顶） ─────────────────────────────

/**
 * 来源切换（R1）：全部 / 普通会话 / Lark 看板 / SuDuo 看板。写在地址的 source 参数里，「全部」不写；
 * 不再跟着需求页的看板（改写 Lark 看板需求 R14 的会话列表部分）。
 */
export type SessionSource = "all" | "general" | "lark" | "suduo";

/** 地址里 source 参数认的值（「全部」不写）。 */
export function sessionSourceParam(value: unknown): Exclude<SessionSource, "all"> | undefined {
  return value === "general" || value === "lark" || value === "suduo" ? value : undefined;
}

/** 会话归哪一组（R2）：挂 Lark 行 → 这一行；挂 SuDuo 需求 → 这条需求；都没有 → 普通会话。 */
export type SourceGroupKind = "general" | "requirement" | "external_item";

export function sourceGroupOf(item: Pick<SessionListItemDto, "requirement" | "externalItem">): { kind: SourceGroupKind; targetId: string | null } {
  if (item.externalItem != null) return { kind: "external_item", targetId: item.externalItem.externalItemId };
  if (item.requirement != null) return { kind: "requirement", targetId: item.requirement.remoteRequirementId };
  return { kind: "general", targetId: null };
}

/** 组的键：折叠记忆按它记；需求组与置顶的键一致（`requirement:<id>` / `external_item:<id>`）。 */
export function sourceGroupKey(kind: SourceGroupKind, targetId: string | null): string {
  return kind === "general" || targetId === null ? "general" : `${kind}:${targetId}`;
}

export function pinKey(pin: Pick<SessionPinDto, "kind" | "targetId">): string {
  return `${pin.kind}:${pin.targetId}`;
}

/** 这一行置顶的是什么（R8）：普通会话是它自己，需求会话是整条需求（SuDuo 需求 / Lark 行）。 */
export function pinTargetOf(item: Pick<SessionListItemDto, "id" | "requirement" | "externalItem">): Pick<SessionPinDto, "kind" | "targetId"> {
  const group = sourceGroupOf(item);
  return group.kind === "general" || group.targetId === null ? { kind: "session", targetId: item.id } : { kind: group.kind, targetId: group.targetId };
}

export interface SourceGroup {
  key: string;
  kind: SourceGroupKind;
  /** 需求或 Lark 行的 id；普通会话为 null。 */
  targetId: string | null;
  /** 组里最近一个记了编号 / 标题的会话的快照（R2，需求 4.3）；都没有为 null。 */
  number: number | null;
  title: string | null;
  /** Lark 行（开会话、打开行详情要带上它所在的表）；SuDuo 需求与普通会话为 null。 */
  externalItem: SessionListExternalItemDto | null;
  /**
   * 这一组在这一栏里要显示的会话：「全部」里没拖过按最近活动倒序、拖过按人排的顺序（会话列表拖动排序 R3）；
   * 「已结束」里按结束时间，后结束的在上（会话列表已结束分栏 R4）。
   */
  items: SessionListItemDto[];
  /** 组里的全部会话（不分栏、不筛选）：组卡片的计数用。 */
  members: SessionListItemDto[];
  /** 组内最近活动（组这一层的默认顺序，R4）。 */
  lastActivity: number;
}

export type PinnedEntry =
  | { type: "session"; key: string; item: SessionListItemDto; pinnedAt: number }
  | { type: "group"; key: string; group: SourceGroup; pinnedAt: number };

export interface SourceListModel {
  /** 置顶区：普通会话（单个）与需求组；默认后置顶的在前（R4、R8），拖过按人排的顺序。「已结束」里没有置顶区（会话列表已结束分栏 R4）。 */
  pinned: PinnedEntry[];
  /** 其余的组；默认按组内最近活动倒序，拖过按人排的顺序；「已结束」里按组里最近一次结束，后结束的在上。 */
  groups: SourceGroup[];
  /** 搜索命中被收起的子会话时：祖先 id → 第一条命中的子会话（主理会话成员栏 R3）。 */
  searchHits: Map<string, SessionListItemDto>;
}

/**
 * 分栏（会话列表已结束分栏 R2）：active =「全部」，不含已结束的；ended =「已结束」，只含已结束的；
 * both =「运行中」「需要我」，两边都含（已结束的放在原来的组里）。
 */
export type SessionListView = "active" | "ended" | "both";

/** 筛选对应的分栏。 */
export function sessionListViewOf(filter: SessionFilter): SessionListView {
  return filter === "ended" ? "ended" : filter === "all" ? "active" : "both";
}

/**
 * 会话结束的时间（会话列表已结束分栏 R3）：会话自己标了已结束、或所在需求组整组标了，取后标的那个时间；没结束为 null。
 * 标记的值仍是 done（会话列表标记与备注卡片的「已完成」改名「已结束」，R1）。
 */
export function endedAtOf(item: Pick<SessionListItemDto, "id" | "requirement" | "externalItem">, marks: SessionMarks | undefined): number | null {
  const own = marks?.get(sessionItemKey(item.id));
  const { kind, targetId } = sourceGroupOf(item);
  const group = kind === "general" ? undefined : marks?.get(sourceGroupKey(kind, targetId));
  const times = [own, group].flatMap((entry) => (entry?.mark === "done" ? [entry.markedAt ?? 0] : []));
  return times.length === 0 ? null : Math.max(...times);
}

/** 组属于哪个来源切换项。 */
export function sourceOfGroup(kind: SourceGroupKind): Exclude<SessionSource, "all"> {
  return kind === "external_item" ? "lark" : kind === "requirement" ? "suduo" : "general";
}

/** 组头显示的编号（REQ-12 / LK-3）；没有编号为 null。 */
export function sourceGroupNumber(group: Pick<SourceGroup, "kind" | "number">): string | null {
  if (group.number === null) return null;
  if (group.kind === "requirement") return formatRequirementNumber(group.number);
  if (group.kind === "external_item") return formatExternalItemNumber("lark", group.number);
  return null;
}

function groupMatchesSearch(group: SourceGroup, keyword: string, note: string | null): boolean {
  const query = keyword.trim().toLowerCase();
  if (query === "" || group.kind === "general") return false;
  const number = group.number === null ? "" : `${sourceGroupNumber(group) ?? ""} ${String(group.number)}`;
  return `${number}\n${group.title ?? ""}\n${note ?? ""}`.toLowerCase().includes(query);
}

/**
 * 列表按来源分组（R2–R5、R8）。items 按最近活动倒序（服务端的顺序）。
 * - 来源切换只留对应来源的组；普通会话只在「全部」「普通会话」里（R3）。
 * - 会话按状态筛选与搜索过滤；搜到组的编号或标题时整组显示（只受状态筛选）。没有可显示会话的组不出现。
 * - 置顶的普通会话移出「普通会话」组、置顶的需求整组进置顶区；置顶区默认后置顶的在前，其余组默认按组内最近活动倒序。
 * - order（会话列表拖动排序）：置顶区、组这一层、每个组里各自套用记下的顺序，新出现的排最上面；
 *   组里先套顺序、显示时再把子会话挂到父会话下面（nestByParent），子会话跟着父会话走。
 * - view（会话列表已结束分栏）：「全部」不含已结束的会话（会话自己标了、或所在需求组整组标了），「已结束」只含它们、
 *   没有置顶区、按结束时间后结束的在上；已结束的在记下的顺序里的位置不动（写回时由 keepHidden 放回），取消后回到原位。
 * - marks（会话列表标记与备注卡片）：搜索也搜会话与组的备注（R8）。
 */
export function buildSourceList(
  items: readonly SessionListItemDto[],
  options: {
    source: SessionSource;
    pins: readonly SessionPinDto[];
    /** 状态筛选（运行中 / 需要我）。 */
    statusMatches(item: SessionListItemDto): boolean;
    keyword: string;
    /** 老会话没记编号或标题时按需求 id 补来的（需求 4.9）；组名、搜索都用它。 */
    fallbacks?: ReadonlyMap<string, { number: number | null; title: string | null }>;
    /** 记下的顺序（会话列表拖动排序）；缺省都按默认顺序。 */
    order?: ListOrder;
    /** 标记与备注（会话列表标记与备注卡片），键同置顶；缺省都没有。 */
    marks?: SessionMarks;
    /** 分栏（会话列表已结束分栏）；缺省 both（不按是否结束分）。 */
    view?: SessionListView;
    /** 已在当前来源与分栏集合上算好的收拢结果；缺省时内部按 source + view + marks 先筛再收拢。 */
    folded?: FoldedSessions;
  },
): SourceListModel {
  const marks = options.marks;
  const view = options.view ?? "both";
  const { visible: eligibleVisible, folded } =
    options.folded ?? foldEligibleSessions(items, { source: options.source, view, ...(marks === undefined ? {} : { marks }) });
  // 组卡片计数与编号 / 标题快照看同一来源下不分栏的全部会话（避免因部分会话已结束丢掉组计数或快照）。
  const sourceMembers =
    view === "both" ? eligibleVisible : foldDelegated(items.filter((item) => matchesSource(item, options.source))).visible;
  const membersByGroup = new Map<string, SessionListItemDto[]>();
  const metaByGroup = new Map<string, { number: number | null; title: string | null; externalItem: SessionListExternalItemDto | null }>();
  const recordMeta = (key: string, item: SessionListItemDto) => {
    let meta = metaByGroup.get(key);
    if (meta === undefined) {
      meta = { number: null, title: null, externalItem: null };
      metaByGroup.set(key, meta);
    }
    // 编号、标题取组里最近一个记了的会话（老会话可能没有快照）。
    const snapshot = item.externalItem ?? item.requirement;
    if (meta.number === null && snapshot?.number != null) meta.number = snapshot.number;
    if (meta.title === null && snapshot?.title != null && snapshot.title !== "") meta.title = snapshot.title;
    if (meta.externalItem === null && item.externalItem != null) meta.externalItem = item.externalItem;
  };
  for (const item of sourceMembers) {
    const { kind, targetId } = sourceGroupOf(item);
    const key = sourceGroupKey(kind, targetId);
    const list = membersByGroup.get(key);
    if (list === undefined) membersByGroup.set(key, [item]);
    else list.push(item);
    recordMeta(key, item);
  }

  const groups = new Map<string, SourceGroup>();
  for (const item of eligibleVisible) {
    const { kind, targetId } = sourceGroupOf(item);
    const key = sourceGroupKey(kind, targetId);
    let group = groups.get(key);
    if (group === undefined) {
      group = { key, kind, targetId, number: null, title: null, externalItem: null, items: [], members: [], lastActivity: 0 };
      groups.set(key, group);
    }
    group.items.push(item);
    recordMeta(key, item);
  }

  for (const group of groups.values()) {
    const meta = metaByGroup.get(group.key);
    if (meta !== undefined) {
      group.number = meta.number;
      group.title = meta.title;
      group.externalItem = meta.externalItem;
    }
    group.members = membersByGroup.get(group.key) ?? group.items;
    group.items = orderGroupSessions(group.items, options.order?.get(groupContainer(group.key)), items);
    const fallback = group.targetId === null ? undefined : options.fallbacks?.get(group.targetId);
    if (fallback === undefined) continue;
    if (group.number === null) group.number = fallback.number;
    if (group.title === null && fallback.title !== null && fallback.title !== "") group.title = fallback.title;
  }

  const pinnedAt = new Map(options.pins.map((pin) => [pinKey(pin), pin.pinnedAt]));
  const noteOf = (key: string) => marks?.get(key)?.note ?? null;
  const endedAt = new Map<string, number>();
  if (view === "ended") {
    for (const item of eligibleVisible) {
      const at = endedAtOf(item, marks);
      if (at !== null) endedAt.set(item.id, at);
    }
  }
  const pinned: PinnedEntry[] = [];
  const result: SourceGroup[] = [];
  const searchHits = new Map<string, SessionListItemDto>();
  for (const group of groups.values()) {
    const wholeGroup = groupMatchesSearch(group, options.keyword, noteOf(group.key));
    const visible: SessionListItemDto[] = [];
    for (const item of group.items) {
      if (!matchesStatusWithFolded(item, folded, options.statusMatches)) continue;
      // 「整组显示」与「子任务命中提示」分开算：命中组标题时照常检查被收起的子会话标题与预览（R3）。
      const hitChild = findMatchedFoldedChild(item, folded, options.keyword);
      const included = wholeGroup || hitChild !== null || matchesSearch(item, options.keyword, noteOf(sessionItemKey(item.id)));
      if (!included) continue;
      if (hitChild !== null) searchHits.set(item.id, hitChild);
      visible.push(item);
    }
    if (view === "ended") {
      // 「已结束」（R4）：后结束的在上，同一时间结束的（整组一起）按最近活动；没有置顶区、不套记下的顺序。
      visible.sort((a, b) => (endedAt.get(b.id) ?? 0) - (endedAt.get(a.id) ?? 0) || lastActivity(b) - lastActivity(a) || a.id.localeCompare(b.id));
      if (visible.length > 0) result.push({ ...group, items: visible, lastActivity: Math.max(...visible.map(lastActivity)) });
      continue;
    }
    if (group.kind === "general") {
      const rest: SessionListItemDto[] = [];
      for (const item of visible) {
        const at = pinnedAt.get(`session:${item.id}`);
        if (at === undefined) rest.push(item);
        else pinned.push({ type: "session", key: `session:${item.id}`, item, pinnedAt: at });
      }
      if (rest.length > 0) result.push({ ...group, items: rest, lastActivity: Math.max(...rest.map(lastActivity)) });
      continue;
    }
    if (visible.length === 0) continue;
    const shown: SourceGroup = { ...group, items: visible, lastActivity: Math.max(...visible.map(lastActivity)) };
    const at = pinnedAt.get(group.key);
    if (at === undefined) result.push(shown);
    else pinned.push({ type: "group", key: group.key, group: shown, pinnedAt: at });
  }
  if (view === "ended") {
    const latestEnd = (group: SourceGroup) => Math.max(...group.items.map((item) => endedAt.get(item.id) ?? 0));
    return { pinned: [], groups: result.sort((a, b) => latestEnd(b) - latestEnd(a) || b.lastActivity - a.lastActivity || a.key.localeCompare(b.key)), searchHits };
  }
  // 先排出默认顺序（没拖过时就是它；拖过之后新出现的几项之间也按它），再套用记下的顺序。
  pinned.sort((a, b) => b.pinnedAt - a.pinnedAt || a.key.localeCompare(b.key));
  result.sort((a, b) => b.lastActivity - a.lastActivity || a.key.localeCompare(b.key));
  return {
    pinned: applyStoredOrder(pinned, (entry) => entry.key, options.order?.get(PINNED_CONTAINER)),
    groups: applyStoredOrder(result, (group) => group.key, options.order?.get(GROUPS_CONTAINER)),
    searchHits,
  };
}

/**
 * 组里人排的顺序（会话列表拖动排序 R3、R4）：只记顶层行；没记的子会话排在它记过的上级会话的位置
 * （显示时挂在父会话下面；筛选时父会话没命中、只剩它，也落在父会话原来的位置，不跳到最上面）；
 * 上级都没记的才算新出现的、排最上面。
 */
export function orderGroupSessions(
  items: readonly SessionListItemDto[],
  stored: readonly string[] | undefined,
  allItems: readonly SessionListItemDto[] = items,
): SessionListItemDto[] {
  if (stored === undefined || stored.length === 0) return [...items];
  const recorded = new Set(stored);
  const byId = new Map(allItems.map((item) => [item.id, item]));
  const groupKeyOf = (item: SessionListItemDto) => {
    const group = sourceGroupOf(item);
    return sourceGroupKey(group.kind, group.targetId);
  };
  const anchorOf = (item: SessionListItemDto): string => {
    const itemGroupKey = groupKeyOf(item);
    let current = item;
    const seen = new Set([item.id]);
    for (;;) {
      const key = sessionItemKey(current.id);
      if (recorded.has(key)) return key;
      const parent = current.parentSessionId == null ? undefined : byId.get(current.parentSessionId);
      if (parent === undefined || groupKeyOf(parent) !== itemGroupKey || seen.has(parent.id)) return key;
      seen.add(parent.id);
      current = parent;
    }
  };
  return applyStoredOrder(items, anchorOf, stored);
}

/** 组里能单独挪的行（顶层行）的键，按显示顺序；缩进的子会话跟着父会话，不在里面。 */
export function topLevelSessionKeys(items: readonly SessionListItemDto[]): string[] {
  return nestByParent(items)
    .filter((entry) => !entry.nested)
    .map((entry) => sessionItemKey(entry.item.id));
}

/** 模型里的所有组（置顶的组在前）。 */
export function allGroupsOf(model: SourceListModel): SourceGroup[] {
  return [...model.pinned.flatMap((entry) => (entry.type === "group" ? [entry.group] : [])), ...model.groups];
}

/**
 * 一处在这个模型里的项（按显示顺序）：置顶区是置顶的键，组这一层是组键，组里是顶层行。
 * 写入时要的是这一处的完整顺序（含筛掉、折叠、5 条之后、别的来源的项）：传不带筛选的模型
 * （来源「全部」、不按状态筛、没有关键字）；菜单里的「上移 / 下移」传正在显示的模型，取看得见的相邻项。
 */
export function containerKeys(model: SourceListModel, container: string): string[] {
  if (container === PINNED_CONTAINER) return model.pinned.map((entry) => entry.key);
  if (container === GROUPS_CONTAINER) return model.groups.map((group) => group.key);
  const group = allGroupsOf(model).find((entry) => groupContainer(entry.key) === container);
  return group === undefined ? [] : topLevelSessionKeys(group.items);
}

/** 所有会话都没记编号或标题的 SuDuo 需求（本机迁移 014 之前开的老会话，需求 4.9）：页面替它们查一次需求详情补名。 */
export function requirementsMissingSnapshot(items: readonly SessionListItemDto[]): string[] {
  const seen = new Map<string, { number: boolean; title: boolean }>();
  for (const item of items) {
    const requirement = item.requirement;
    if (requirement == null || item.externalItem != null) continue;
    const known = seen.get(requirement.remoteRequirementId) ?? { number: false, title: false };
    seen.set(requirement.remoteRequirementId, {
      number: known.number || requirement.number !== null,
      title: known.title || (requirement.title ?? "") !== "",
    });
  }
  return [...seen].filter(([, known]) => !known.number || !known.title).map(([id]) => id);
}

/** 折叠时组头的汇总状态（R7）：等你确认 > 失败 > 运行中；都没有为 null。 */
export function groupAttention(statuses: readonly SessionUiStatus[]): Extract<SessionUiStatus, "approval" | "error" | "running"> | null {
  if (statuses.includes("approval")) return "approval";
  if (statuses.includes("error")) return "error";
  if (statuses.includes("running")) return "running";
  return null;
}

/** 组展开时先显示几条（R5）。 */
export const GROUP_PREVIEW_LIMIT = 5;

// ── 标记与备注（会话列表标记与备注卡片） ──────────────────────────────────────

/** 标记查表：键同置顶（`session:<id>` / `requirement:<id>` / `external_item:<id>`；需求组的键就是组键）。 */
export type SessionMarks = ReadonlyMap<string, SessionMarkDto>;

export function toSessionMarks(items: readonly SessionMarkDto[] | undefined): SessionMarks {
  return new Map((items ?? []).map((entry) => [pinKey(entry), entry]));
}

/** 有标记或备注（R7：带这些的停在名字上才自动弹卡片）。 */
export function hasMarkContent(mark: SessionMarkDto | undefined): mark is SessionMarkDto {
  return mark !== undefined && (mark.mark !== null || mark.note !== null);
}

/** 组里的会话按状态与标记的计数（组卡片，4.5）：只给不为 0 的。 */
export interface GroupMarkCounts {
  total: number;
  running: number;
  approval: number;
  error: number;
  active: number;
  parked: number;
  done: number;
}

export function groupMarkCounts(
  sessions: readonly SessionListItemDto[],
  statusOf: (item: SessionListItemDto) => SessionUiStatus,
  marks: SessionMarks | undefined,
): GroupMarkCounts {
  const counts: GroupMarkCounts = { total: sessions.length, running: 0, approval: 0, error: 0, active: 0, parked: 0, done: 0 };
  for (const item of sessions) {
    const status = statusOf(item);
    if (status === "running" || status === "approval" || status === "error") counts[status] += 1;
    const mark = marks?.get(sessionItemKey(item.id))?.mark ?? null;
    if (mark !== null) counts[mark] += 1;
  }
  return counts;
}

/**
 * 批量结束的候选（会话列表已结束分栏 4.3、R6）：「普通会话」组里最后活动在 days 天前、没有标记、没置顶、
 * 不在运行 / 等你确认 / 上一轮失败的会话。卡住 / 搁置记着原因、置顶是你特意放上面的、需要处理的还没完，都不动。
 * 还有委派在执行或待验收的会话也不动（成员栏二期 R7.4）：主理自己很久没动，活还在它的执行方手里。
 */
export function staleGeneralSessions(
  items: readonly SessionListItemDto[],
  options: { days: number; now: number; marks: SessionMarks | undefined; pins: readonly SessionPinDto[]; statusOf(item: SessionListItemDto): SessionUiStatus },
): SessionListItemDto[] {
  const pinned = new Set(options.pins.map(pinKey));
  const before = options.now - options.days * 24 * 60 * 60 * 1000;
  return items.filter((item) => {
    if (sourceGroupOf(item).kind !== "general" || lastActivity(item) > before) return false;
    const key = sessionItemKey(item.id);
    if (pinned.has(key) || (options.marks?.get(key)?.mark ?? null) !== null) return false;
    const delegations = item.delegationSummary;
    if (delegations !== undefined && (delegations.running > 0 || delegations.awaiting > 0)) return false;
    const status = options.statusOf(item);
    return status !== "running" && status !== "approval" && status !== "error";
  });
}

/** 「已结束」被自动取消多久之内提示（4.7）：之后不再提示（多半是很早之前、别的窗口里的事）。 */
export const DONE_CLEARED_NOTICE_WINDOW = 60_000;

/** 要提示「已取消已完成标记」的（4.7）：刚被自动取消、还没提示过的；键里带取消时间，同一次只提示一回。 */
export function freshDoneClears(items: readonly SessionMarkDto[], announced: ReadonlySet<string>, now: number): Array<{ key: string; mark: SessionMarkDto }> {
  return items.flatMap((mark) => {
    if (mark.doneClearedAt === null || mark.mark !== null || now - mark.doneClearedAt > DONE_CLEARED_NOTICE_WINDOW) return [];
    const key = `${pinKey(mark)}@${String(mark.doneClearedAt)}`;
    return announced.has(key) ? [] : [{ key, mark }];
  });
}

export const sessionMarkKeys = {
  /**
   * 不放在 ["sessions"] 前缀下：会话页按前缀回滚列表缓存时不该连标记一起回滚。
   * 自己改的先改缓存；发消息、开新会话时本机服务会自动取消「已完成」，所以照列表一样轮询。
   */
  list: ["session-marks"] as const,
};

export function sessionMarksQuery() {
  return queryOptions({
    queryKey: sessionMarkKeys.list,
    queryFn: ({ signal }) => api.listSessionMarks({ signal }),
    refetchInterval: 10_000,
    refetchIntervalInBackground: false,
    staleTime: 5_000,
  });
}

export const sessionPinKeys = {
  /**
   * 不放在 ["sessions"] 前缀下：会话页改名失败时按前缀回滚列表缓存，不该连置顶一起回滚。
   * 置顶只在置顶 / 取消、会话归档 / 删除（本机服务顺带取消）时变，这些地方自己刷新它。
   */
  list: ["session-pins"] as const,
};

export function sessionPinsQuery() {
  return queryOptions({
    queryKey: sessionPinKeys.list,
    queryFn: ({ signal }) => api.listSessionPins({ signal }),
    staleTime: 30_000,
  });
}

// ── 组的折叠（R6）：按项目与组记在浏览器里，丢了无害 ──────────────────────────

/** 每个项目最多记多少个折叠的组（组没了的键不清理，靠上限兜住）。 */
const COLLAPSED_MAX = 500;

/** collapsed：「全部」等里折叠了的组（默认展开）；endedCollapsed：「已结束」里折叠了的组（分开记，会话列表已结束分栏 4.1）。 */
export type RememberedFoldKind = "collapsed" | "endedCollapsed";

function collapsedStorageKey(projectId: string, kind: RememberedFoldKind): string {
  return `suduo.sessions.${kind}.${projectId}`;
}

export function readCollapsedGroups(projectId: string, kind: RememberedFoldKind = "collapsed"): string[] {
  try {
    const raw = window.localStorage.getItem(collapsedStorageKey(projectId, kind));
    const parsed: unknown = raw === null ? [] : JSON.parse(raw);
    // 最近折叠的在最后：超出上限时留最近的。
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string").slice(-COLLAPSED_MAX) : [];
  } catch {
    return [];
  }
}

export function writeCollapsedGroups(projectId: string, keys: readonly string[], kind: RememberedFoldKind = "collapsed"): void {
  try {
    if (keys.length === 0) window.localStorage.removeItem(collapsedStorageKey(projectId, kind));
    else window.localStorage.setItem(collapsedStorageKey(projectId, kind), JSON.stringify(keys.slice(-COLLAPSED_MAX)));
  } catch {
    // 记不住折叠不影响使用。
  }
}
