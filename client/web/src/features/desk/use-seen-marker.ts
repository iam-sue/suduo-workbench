import { QueryClientContext } from "@tanstack/react-query";
import type { ListDeskResponse } from "@suduo/client-contracts";
import { useCallback, useContext, useEffect, useRef, useSyncExternalStore } from "react";
import { api } from "../../api/client.js";
import { deskKeys } from "./DeskProvider.js";

/**
 * 在前台打开着的会话算「看过」（进行中看板与会话完成提醒 B4）：窗口可见且有焦点、看板里这个会话是没看时，记为看过。
 * 同一次结束只自动记一次——人在这个会话里手动标回「没看」（结束时刻没变）不会被马上改回去。
 * 委派 / 评审子会话不在看板上，结束记在上级上，这里什么也不做。
 */
export function useSeenMarker(sessionId: string): void {
  // 不强求外层有查询缓存（单独渲染会话页的测试里没有）：没有就什么也不做。看板数据由外壳上的 DeskProvider 维护，这里只读。
  const queryClient = useContext(QueryClientContext);
  const subscribe = useCallback(
    (listener: () => void) => queryClient?.getQueryCache().subscribe(listener) ?? (() => undefined),
    [queryClient],
  );
  const readState = useSyncExternalStore(
    subscribe,
    () => readKey(queryClient?.getQueryData<ListDeskResponse>(deskKeys.all), sessionId),
    () => "",
  );
  const unread = readState.startsWith("1");
  const finishedAt = readState.slice(2);
  const handled = useRef<string | null>(null);

  useEffect(() => {
    if (queryClient === undefined) return;
    const key = `${sessionId}:${finishedAt}`;
    // 开着时看到过「已读」：这次结束算看过了。之后人手动标回「没看」（结束时刻没变）不自动改回去；有新的一轮结束才再记。
    if (!unread) {
      handled.current = key;
      return;
    }
    const mark = () => {
      if (handled.current === key) return;
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      handled.current = key;
      // 先在本地改掉，流里的更新随后到。
      queryClient.setQueryData<ListDeskResponse>(deskKeys.all, (previous) =>
        previous === undefined
          ? previous
          : {
              items: previous.items.map((candidate) =>
                candidate.session.id === sessionId && candidate.session.readState !== undefined
                  ? {
                      ...candidate,
                      state: candidate.state === "unread" ? "active" : candidate.state,
                      session: { ...candidate.session, readState: { ...candidate.session.readState, unread: false } },
                    }
                  : candidate,
              ),
            },
      );
      void api.markSessionSeen(sessionId).catch(() => {
        handled.current = null;
      });
    };
    mark();
    window.addEventListener("focus", mark);
    document.addEventListener("visibilitychange", mark);
    return () => {
      window.removeEventListener("focus", mark);
      document.removeEventListener("visibilitychange", mark);
    };
  }, [sessionId, unread, finishedAt, queryClient]);
}

/** 看板里这个会话的「没看 + 结束时刻」压成一个字符串（useSyncExternalStore 要稳定的快照）。 */
function readKey(data: ListDeskResponse | undefined, sessionId: string): string {
  const state = data?.items.find((candidate) => candidate.session.id === sessionId)?.session.readState;
  return state === undefined ? "" : `${state.unread ? "1" : "0"}:${String(state.finishedAt)}`;
}
