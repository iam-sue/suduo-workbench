import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { RequirementsEventDto } from "@suduo/cloud-contracts";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { api } from "../../api/client.js";
import { useLocale } from "../../i18n/provider.js";
import { parseRequirementsEvent } from "../../components/requirements-v2/requirements-events.js";
import { queryKeys } from "../../app/queries.js";
import { ROOM_RESYNC_SSE_EVENT_NAME } from "@suduo/client-contracts";
import { attachRoomListeners, resyncRooms } from "../rooms/realtime.js";
import { roomKeys } from "../rooms/keys.js";
import { larkBoardKeys } from "../lark/board/queries.js";
import { projectInvitationKeys } from "../project-invitations/queries.js";
import { onInvitationsChanged as onMyInvitationsChanged } from "../project-invitations/realtime.js";
import { projectMemberKeys } from "../project-members/queries.js";
import { onInvitationsChanged, onMembersChanged } from "../project-members/realtime.js";
import { onOpsAccountsChanged } from "../ops-accounts/queries.js";
import { markRemoteChange } from "./highlight.js";
import { requirementKeys } from "./keys.js";
import { invalidateProjectLists, refreshCardCounts } from "./queries.js";
import { setRealtimeLive } from "./realtime-status.js";
import { probeLocalAuth } from "../../api/local-auth.js";
import {
  openVisibleEventSource,
  type VisibleEventSourceHandle,
} from "../../api/visible-event-source.js";

/**
 * 需求实时同步（技术设计 §6.4 / §9.2）：
 * - 外壳层只开一条 SSE；事件只带资源标识，这里据此精确失效对应查询，由 Query 重取最新数据；
 * - 断线重连成功后全量失效需求数据，补上断线期间的变化；连接出错时顺便确认登录态；
 * - 他人改动的需求在看板 / 列表上高亮约 2 秒（highlight.ts），不弹窗、不打断编辑。
 * - 房间事件走同一条连接的命名事件 `room` / `room-resync`（features/rooms/realtime.ts），不另开连接；
 *   重连成功后房间同样补拉（按房间序号增量补）。
 */
export type RealtimeState = "connecting" | "live" | "reconnecting";

const RealtimeContext = createContext<RealtimeState>("connecting");

export function useRequirementsRealtimeState(): RealtimeState {
  return useContext(RealtimeContext);
}

// ---------- 事件 → 查询失效 ----------

/** 推送触发的看板整表重读，按项目合并在这么久里（X7 复核：连续写入时每个看看板的人只重读一次，不放大 Lark 请求）。 */
export const BOARD_REFRESH_DELAY_MS = 3_000;
const boardRefreshes = new WeakMap<QueryClient, Map<string, { timer: ReturnType<typeof setTimeout>; since: number }>>();

/**
 * 有人写了这个项目的 Lark：看板先标成过期（不立即重读），合并一会儿后只重读正在显示、且这之后还没重读过的看板
 * （点「确认写入」的人自己已整组重读过的，或正在读的，不再读一遍）。
 */
function scheduleBoardRefresh(queryClient: QueryClient, projectId: string): void {
  void queryClient.invalidateQueries({ queryKey: larkBoardKeys.boards(projectId), refetchType: "none" });
  let timers = boardRefreshes.get(queryClient);
  if (timers === undefined) {
    timers = new Map();
    boardRefreshes.set(queryClient, timers);
  }
  const existing = timers.get(projectId);
  const since = existing?.since ?? Date.now();
  if (existing !== undefined) clearTimeout(existing.timer);
  const map = timers;
  const timer = setTimeout(() => {
    map.delete(projectId);
    void queryClient.refetchQueries({
      queryKey: larkBoardKeys.boards(projectId),
      type: "active",
      predicate: (query) => query.state.fetchStatus !== "fetching" && query.state.dataUpdatedAt < since,
    });
  }, BOARD_REFRESH_DELAY_MS);
  map.set(projectId, { timer, since });
}

export function invalidateForEvent(queryClient: QueryClient, event: RequirementsEventDto): void {
  const item = event.requirementId === undefined ? null : requirementKeys.item(event.requirementId);
  switch (event.type) {
    case "project.changed":
      // 改名 / 归档：只影响项目本身和概览的动态，需求列表不用重取。
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects });
      void queryClient.invalidateQueries({ queryKey: requirementKeys.overviewAudit(event.projectId) });
      return;
    case "requirement.changed":
      // 标题、状态、负责人可能变：看板 / 列表重取（排序和所在列都可能变），详情及其子资源整组重取。
      void invalidateProjectLists(queryClient, event.projectId);
      if (item !== null) void queryClient.invalidateQueries({ queryKey: item });
      if (event.requirementId !== undefined) markRemoteChange(event.requirementId);
      return;
    case "comment.created":
    case "attachment.changed":
    case "artifact.published":
      // 只影响这一条：重取它的详情和子资源，看板上那张卡的计数原地更新，不整板重拉（§6.4）。
      if (item !== null) void queryClient.invalidateQueries({ queryKey: item });
      if (event.requirementId !== undefined) void refreshCardCounts(queryClient, event.requirementId);
      // 概览的「最近动态」会显示评论、附件、产物，一起追加。
      void queryClient.invalidateQueries({ queryKey: requirementKeys.overviewAudit(event.projectId) });
      // 新评论：我的工作里的「有新评论」（指派给我的列表带新评论数）马上更新，不等 30 秒轮询。
      if (event.type === "comment.created") {
        void queryClient.invalidateQueries({ queryKey: [...requirementKeys.project(event.projectId), "assigned-to-me"] });
      }
      return;
    // AI 协作（S11）：只重取「AI 协作」区自己的那一块。
    case "shared_item.changed":
      if (event.requirementId !== undefined) void queryClient.invalidateQueries({ queryKey: requirementKeys.sharedItems(event.requirementId) });
      return;
    case "ai_activity.changed":
      if (event.requirementId !== undefined) void queryClient.invalidateQueries({ queryKey: requirementKeys.aiActivity(event.requirementId) });
      return;
    case "ai_rules.changed":
      void queryClient.invalidateQueries({ queryKey: requirementKeys.aiRules(event.projectId) });
      return;
    // 外部看板（需求看板接入 Lark X3）：接入、改对应、换表、断开 → 这个项目的看板配置、看板数据、锚点、行详情整组重取。
    case "external_board.changed":
      void queryClient.invalidateQueries({ queryKey: larkBoardKeys.project(event.projectId) });
      return;
    // 项目成员变动（项目成员与角色 4.1、4.6）：成员名单、讨论成员；当事人是我时项目列表与我的角色（见 project-members/realtime.ts）。
    case "project.members_changed":
      void onMembersChanged(queryClient, event);
      return;
    // 项目邀请有变动（项目邀请 4.1 / 4.2）：这个项目的待接受邀请与邀请链接重取（管理员视角）；
    // 当事人是我时重取「我收到的邀请」（被邀请人此时还不是成员，同样收到这一条）。
    case "project.invitations_changed":
      onInvitationsChanged(queryClient, event);
      onMyInvitationsChanged(queryClient, event);
      return;
    // 运维账号或分配有变动（团队运维账号 4.2，含移出成员时自动取消的分配）：这个项目的账号列表与使用记录重取。
    case "ops_accounts.changed":
      onOpsAccountsChanged(queryClient, event);
      return;
    // 锚点有变化：锚点列表（卡片上的 LK-n、标题快照、讨论数）；其余只重取那一个锚点变了的那一块：
    // SuDuo 动态（写入记录）、讨论（X5，新讨论本身另由房间推送写进列表）、共享对象、协作记录。
    case "external_item.changed": {
      // 写入记录：有人（会话里的写工具，或确认写入提案——它同样记一条写入记录）写了 Lark，这个项目的行详情马上重读、看板合并后重读，
      // 免得 SuDuo 动态里已经有这次写入、字段还是旧值（X7 复核 M3；本机服务收到同一帧时已丢掉自己的看板缓存）。
      // 提案的新建 / 不用了不改 Lark，不为它重读。
      const written = event.what === "activity";
      void queryClient.invalidateQueries({ queryKey: larkBoardKeys.items(event.projectId) });
      if (written) {
        void queryClient.invalidateQueries({ queryKey: larkBoardKeys.records(event.projectId) });
        scheduleBoardRefresh(queryClient, event.projectId);
      }
      const id = event.externalItemId;
      if (id === undefined) return;
      // SuDuo 动态：写入记录；讨论里的改动提案新建或有了新决定（X6）也会多一条动态。
      if (written || event.what === "proposals") void queryClient.invalidateQueries({ queryKey: larkBoardKeys.activity(id) });
      if (event.what === "rooms") void queryClient.invalidateQueries({ queryKey: roomKeys.externalItemRooms(id) });
      if (event.what === "shared_items") void queryClient.invalidateQueries({ queryKey: larkBoardKeys.sharedItems(id) });
      if (event.what === "ai_activity") void queryClient.invalidateQueries({ queryKey: larkBoardKeys.aiActivity(id) });
      return;
    }
  }
}

export function RequirementsRealtimeProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const queryClient = useQueryClient();
  // EventSource 带不了请求头，界面语言在地址上（api.requirementsEventsUrl）：语言变了就按新语言重连。
  // 语言切换时外壳本来就会整棵重建，这里不依赖这一点。
  const locale = useLocale();
  const [state, setState] = useState<RealtimeState>("connecting");
  useEffect(() => {
    setRealtimeLive(state === "live");
    return () => setRealtimeLive(false);
  }, [state]);

  useEffect(() => {
    if (!enabled || typeof EventSource === "undefined") return undefined;
    let handle: VisibleEventSourceHandle | null = null;
    let reconnectTimer: number | null = null;
    let delay = 1_000;
    let openedOnce = false;
    let needsResync = false;
    let stopped = false;

    const clearReconnectTimer = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const invalidateRequirements = () => {
      void queryClient.invalidateQueries({ queryKey: requirementKeys.all });
      void queryClient.invalidateQueries({ queryKey: larkBoardKeys.projects });
      void queryClient.invalidateQueries({ queryKey: larkBoardKeys.itemActivities });
      // 断线重连或上游 resync 后，一并刷新「我收到的邀请」以及各项目的待接受邀请与邀请链接缓存。
      void queryClient.invalidateQueries({ queryKey: projectInvitationKeys.mine });
      void queryClient.invalidateQueries({
        queryKey: projectMemberKeys.all,
        predicate: (query) =>
          query.queryKey[1] !== "user-search" &&
          (query.queryKey[2] === "invitations" || query.queryKey[2] === "invite-link"),
      });
    };

    setState("connecting");
    handle = openVisibleEventSource({
      url: () => api.requirementsEventsUrl(),
      onConnect: (next, { reconnected, isCurrent }) => {
        const active = () => !stopped && isCurrent();
        attachRoomListeners(next, queryClient, active);
        // 本机服务的上游连接断过又连上（room-resync）：需求事件不补发，浏览器这条连接却一直开着，
        // 所以这里也要把需求数据整体刷新一次，补上断线期间的变化。
        if (typeof next.addEventListener === "function") {
          next.addEventListener(ROOM_RESYNC_SSE_EVENT_NAME, () => {
            if (active()) {
              invalidateRequirements();
            }
          });
        }
        if (reconnected) {
          needsResync = true;
        }
        next.onopen = () => {
          if (!active()) return;
          delay = 1_000;
          setState("live");
          if (openedOnce || needsResync) {
            needsResync = false;
            invalidateRequirements();
            resyncRooms(queryClient);
          }
          openedOnce = true;
        };
        next.onerror = () => {
          if (!active()) return;
          handle?.disconnectCurrent();
          setState("reconnecting");
          // EventSource 拿不到状态码：问一次是不是本机口令失效了（ADR-0026）。
          void probeLocalAuth();
          // 断线可能是登录过期：刷新设置，由根路由决定是否回到登录页。
          void queryClient.invalidateQueries({ queryKey: queryKeys.settings });
          if (reconnectTimer === null) {
            const wait = delay;
            delay = Math.min(delay * 2, 10_000);
            reconnectTimer = window.setTimeout(() => {
              reconnectTimer = null;
              handle?.reconnect();
            }, wait);
          }
        };
        next.onmessage = (message: MessageEvent<string>) => {
          if (!active()) return;
          const event = parseRequirementsEvent(message.data);
          if (event !== null) invalidateForEvent(queryClient, event);
        };
      },
      onDisconnect: () => {
        clearReconnectTimer();
        needsResync = true;
        setState("reconnecting");
      },
    });

    return () => {
      stopped = true;
      clearReconnectTimer();
      handle?.close();
    };
  }, [enabled, queryClient, locale]);

  return <RealtimeContext.Provider value={state}>{children}</RealtimeContext.Provider>;
}
