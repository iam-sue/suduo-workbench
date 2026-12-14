import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { DeskItemDto, ListDeskResponse } from "@suduo/client-contracts";
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { api } from "../../api/client.js";
import { syncAppBadge } from "../../app/push.js";
import { desktopBridge } from "../../desktop/bridge.js";
import { useT } from "../../i18n/provider.js";
import { attentionQuery } from "../attention/queries.js";
import { NOTIFY_BADGE_KEY, useNotifySwitch } from "../settings/notify-preference.js";
import { appBadgeCount, applyDeskItem, groupDesk, removeDeskItem, type DeskColumns } from "./model.js";
import { handleAlert, installTitleRestore } from "./notifier.js";
import { deskStreamState, subscribeDeskFrames, subscribeDeskState, type DeskStreamState } from "./stream.js";

export const deskKeys = { all: ["desk"] as const };

/** 看板数据：实时流连着时只靠流更新；断开时每 30 秒拉一次。 */
export function deskQuery(live: boolean) {
  return queryOptions({
    queryKey: deskKeys.all,
    queryFn: () => api.desk(),
    refetchInterval: live ? false : 30_000,
    refetchIntervalInBackground: false,
    staleTime: live ? Infinity : 10_000,
  });
}

export function useDeskStreamState(): DeskStreamState {
  return useSyncExternalStore(subscribeDeskState, deskStreamState, () => "connecting");
}

/** 看板分列（所有组件共用同一份缓存）。 */
export function useDesk(): { items: DeskItemDto[] | undefined; columns: DeskColumns | undefined; live: boolean; isError: boolean; refetch(): void } {
  const live = useDeskStreamState() === "live";
  const query = useQuery(deskQuery(live));
  const items = query.data?.items;
  const columns = useMemo(() => (items === undefined ? undefined : groupDesk(items)), [items]);
  return { items, columns, live, isError: query.isError && items === undefined, refetch: () => void query.refetch() };
}

/** 会话列表的未读点跟着流变：攒一会儿再刷新列表查询，避免每一帧都请求。 */
const LIST_REFRESH_DELAY_MS = 1_000;

/**
 * 挂在应用外壳上：一条看板流（stream.ts），把帧并进看板查询、按状态发提醒、同步 App 图标角标。
 * 角标 = 看板「需要我」列 + 「完成没看」列 + 不属于会话卡片的「需要我」项数；桌面应用走外壳，浏览器走 Badging API。
 */
export function DeskProvider() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const t = useT();
  const text = useRef(t.desk);
  text.current = t.desk;
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;

  useEffect(() => installTitleRestore(), []);

  useEffect(() => {
    let listTimer: ReturnType<typeof setTimeout> | null = null;
    const refreshLists = () => {
      if (listTimer !== null) return;
      listTimer = setTimeout(() => {
        listTimer = null;
        void queryClient.invalidateQueries({ queryKey: ["sessions", "list"] });
      }, LIST_REFRESH_DELAY_MS);
    };
    const update = (change: (items: DeskItemDto[]) => DeskItemDto[]) => {
      queryClient.setQueryData<ListDeskResponse>(deskKeys.all, (previous) =>
        previous === undefined ? previous : { items: change(previous.items) },
      );
    };
    const unsubscribe = subscribeDeskFrames((frame) => {
      switch (frame.type) {
        case "desk.snapshot":
          queryClient.setQueryData<ListDeskResponse>(deskKeys.all, { items: frame.items });
          return;
        case "desk.item":
          update((items) => applyDeskItem(items, frame.item));
          refreshLists();
          return;
        case "desk.removed":
          update((items) => removeDeskItem(items, frame.sessionId));
          refreshLists();
          return;
        case "attention.changed":
          void queryClient.invalidateQueries({ queryKey: attentionQuery.queryKey });
          return;
        case "desk.alert":
          handleAlert(frame, {
            text: text.current,
            item: (sessionId) => queryClient.getQueryData<ListDeskResponse>(deskKeys.all)?.items.find((item) => item.session.id === sessionId),
            openSession: (sessionId) => void navigateRef.current({ to: "/sessions/$sessionId", params: { sessionId } }),
            openDesk: () => void navigateRef.current({ to: "/desk" }),
          });
          return;
      }
    });
    return () => {
      unsubscribe();
      if (listTimer !== null) clearTimeout(listTimer);
    };
  }, [queryClient]);

  const { columns } = useDesk();
  const attention = useQuery(attentionQuery);
  const badgeOn = useNotifySwitch(NOTIFY_BADGE_KEY);
  const hasData = columns !== undefined || attention.data !== undefined;
  const badgeCount = hasData ? appBadgeCount(columns, attention.data?.items) : undefined;
  useEffect(() => {
    if (badgeCount === undefined) return;
    const count = badgeOn ? badgeCount : 0;
    const bridge = desktopBridge();
    if (bridge?.setBadgeCount !== undefined) bridge.setBadgeCount(count);
    else syncAppBadge(count);
  }, [badgeCount, badgeOn]);

  return null;
}
