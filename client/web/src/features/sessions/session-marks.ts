import type {
  ListSessionMarksResponse,
  SessionListItemDto,
  SessionMarkDto,
  SessionMarkKind,
  SessionMarkValue,
  UpdateSessionMarkRequest,
  UpdateSessionMarkResponse,
} from "@suduo/client-contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { api } from "../../api/client.js";
import { reportFailure } from "../../feedback/report.js";
import { useT } from "../../i18n/provider.js";
import { showMessage } from "../../ui/message.js";
import { freshDoneClears, pinKey, sessionMarkKeys, sessionMarksQuery, toSessionMarks } from "./session-list.js";

export { sessionMarkKeys };

/**
 * 已经提示过的「已完成被自动取消」（会话列表标记与备注卡片 4.7）：同一次只提示一回，换页面、整页刷新回来也不重复（复核 L1）。
 * 记在浏览器里，只留最近的一些（键里带取消时间，过了提示窗口的用不着）。
 */
const ANNOUNCED_KEY = "suduo.sessions.doneClearsAnnounced";
const ANNOUNCED_MAX = 200;
const announcedDoneClears = new Set<string>(readAnnounced());

function readAnnounced(): string[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(ANNOUNCED_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

function rememberAnnounced(key: string): void {
  announcedDoneClears.add(key);
  try {
    window.localStorage.setItem(ANNOUNCED_KEY, JSON.stringify([...announcedDoneClears].slice(-ANNOUNCED_MAX)));
  } catch {
    // 记不住只是可能多提示一次。
  }
}

/**
 * 会话页用的标记与备注（会话列表标记与备注卡片）：从本机服务取（照列表一样轮询）；改的时候先改界面，失败只撤这一条并提示。
 * 以最后一次保存为准，不比对版本（ADR-0004，R11；备注被别处改过时由接口带回那一版，卡片里告知）。
 * - 标成已完成：提示「已把 … 标为已完成」，可撤销（回到原来的标记，4.5）。
 * - 本机服务因为你又在里面干活自动取消了已完成：提示一次，可撤销（4.7）。nameOf 给提示里的名字；当前列表里没有它（别的项目的）返回 null，不提示。
 * - 同一条连着改几次：只认最后一次的结果（复核 L4），前面的回来不改界面、失败也不回滚。
 * - 一批普通会话标为已结束（会话列表已结束分栏 4.3）：逐条写，没写上的只撤那几条并告知，其余照样生效；可撤销整批。
 */
export function useSessionMarks(nameOf: (mark: SessionMarkDto) => string | null) {
  const text = useT().conversation.page;
  const queryClient = useQueryClient();
  const query = useQuery(sessionMarksQuery());
  const marks = useMemo(() => toSessionMarks(query.data?.items), [query.data]);
  const sequence = useRef(new Map<string, number>());

  const update = async (kind: SessionMarkKind, targetId: string, change: UpdateSessionMarkRequest, name: string): Promise<UpdateSessionMarkResponse | null> => {
    // 先停掉路上的查询，免得它回来盖掉乐观数据。
    await queryClient.cancelQueries({ queryKey: sessionMarkKeys.list });
    const previous = queryClient.getQueryData<ListSessionMarksResponse>(sessionMarkKeys.list)?.items.find(
      (entry) => entry.kind === kind && entry.targetId === targetId,
    );
    const withEntry = (entry: SessionMarkDto | null | undefined) =>
      queryClient.setQueryData<ListSessionMarksResponse>(sessionMarkKeys.list, (current) => {
        const rest = (current?.items ?? []).filter((item) => item.kind !== kind || item.targetId !== targetId);
        return { items: entry == null ? rest : [entry, ...rest] };
      });
    const key = `${kind}:${targetId}`;
    const mine = (sequence.current.get(key) ?? 0) + 1;
    sequence.current.set(key, mine);
    const latest = () => sequence.current.get(key) === mine;
    withEntry(optimistic(previous, kind, targetId, change, Date.now()));
    try {
      const response = await api.updateSessionMark(kind, targetId, change);
      if (latest()) withEntry(response.item);
      if (change.mark === "done" && previous?.mark !== "done") {
        const before = previous?.mark ?? null;
        showMessage(text.markedDone(name), "success", {
          action: { label: text.undo, onClick: () => void update(kind, targetId, { mark: before }, name) },
        });
      }
      return response;
    } catch (cause) {
      // 后面还有改动在路上时不回滚（回滚会连后面那次一起撤掉）；最后由重读按本机服务的真值为准。
      if (latest()) withEntry(previous);
      reportFailure(cause, { surface: "action", title: change.note === undefined ? text.markFailed : text.noteFailed });
      return null;
    } finally {
      if (latest()) void queryClient.invalidateQueries({ queryKey: sessionMarkKeys.list });
    }
  };

  /**
   * 一批会话改成同一个标记（批量结束与它的撤销）：先一起改界面，再逐条写（本机服务，条数不多）；
   * 没写上的只撤那几条，返回写上了的。
   */
  const setMany = async (ids: readonly string[], mark: SessionMarkValue | null, failedTitle: (count: number) => string): Promise<string[]> => {
    await queryClient.cancelQueries({ queryKey: sessionMarkKeys.list });
    const before = new Map((queryClient.getQueryData<ListSessionMarksResponse>(sessionMarkKeys.list)?.items ?? []).map((entry) => [pinKey(entry), entry]));
    const now = Date.now();
    // 同 update：每条记一个序号，只认最后一次（这期间又单独改了的，以单独改的为准）。
    const mine = new Map<string, number>();
    for (const id of ids) {
      const next = (sequence.current.get(`session:${id}`) ?? 0) + 1;
      sequence.current.set(`session:${id}`, next);
      mine.set(id, next);
    }
    const latest = (id: string) => sequence.current.get(`session:${id}`) === mine.get(id);
    const replace = (entries: ReadonlyMap<string, SessionMarkDto | null | undefined>) =>
      queryClient.setQueryData<ListSessionMarksResponse>(sessionMarkKeys.list, (current) => {
        const rest = (current?.items ?? []).filter((item) => item.kind !== "session" || !entries.has(item.targetId));
        return { items: [...[...entries.values()].filter((entry): entry is SessionMarkDto => entry != null), ...rest] };
      });
    replace(new Map(ids.map((id) => [id, optimistic(before.get(`session:${id}`), "session", id, { mark }, now)])));
    const written: string[] = [];
    let failed = 0;
    let lastCause: unknown = null;
    for (const id of ids) {
      // 写到它之前你又单独改了它：以单独改的为准，不再写批量的（已结束分栏复核 L2）。
      if (!latest(id)) continue;
      try {
        const response = await api.updateSessionMark("session", id, { mark });
        if (latest(id)) replace(new Map([[id, response.item]]));
        written.push(id);
      } catch (cause) {
        if (latest(id)) replace(new Map([[id, before.get(`session:${id}`)]]));
        failed += 1;
        lastCause = cause;
      }
    }
    // 还有单独改的在路上：由它写完时重读，免得这会儿重读把它的乐观结果闪回去。
    if (ids.every(latest)) void queryClient.invalidateQueries({ queryKey: sessionMarkKeys.list });
    if (failed > 0) reportFailure(lastCause, { surface: "action", title: failedTitle(failed) });
    return written;
  };

  /** 把一批普通会话标为已结束（4.3）：提示「已把 n 个会话标为已结束」，撤销把写上了的都去掉标记（它们原来都没有标记）。 */
  const endMany = async (items: readonly SessionListItemDto[]) => {
    const written = await setMany(items.map((item) => item.id), "done", text.endManyFailed);
    if (written.length === 0) return;
    showMessage(text.endedMany(written.length), "success", {
      action: { label: text.undo, onClick: () => void setMany(written, null, text.undoEndManyFailed) },
    });
  };

  // 名字取提示那一刻的列表（列表比标记晚到时也用最新的）。
  const nameRef = useRef(nameOf);
  nameRef.current = nameOf;
  const updateRef = useRef(update);
  updateRef.current = update;
  useEffect(() => {
    const items = query.data?.items;
    if (items === undefined) return;
    for (const { key, mark } of freshDoneClears(items, announcedDoneClears, Date.now())) {
      rememberAnnounced(key);
      const name = nameRef.current(mark);
      if (name === null) continue;
      showMessage(text.doneCleared(name), "info", {
        action: { label: text.undo, onClick: () => void updateRef.current(mark.kind, mark.targetId, { mark: "done" }, name) },
      });
    }
  }, [query.data, text]);

  // 读到了（成功或失败）：列表据此决定什么时候展开打开的会话所在的折叠（复核 M1）。
  return { marks, update, endMany, ready: !query.isPending };
}

/** 改完之后大概的样子（等本机服务回来再换成真值）：规则同本机服务（标记换了才换时间、只有空白的备注 = 删掉）。 */
function optimistic(
  previous: SessionMarkDto | undefined,
  kind: SessionMarkKind,
  targetId: string,
  change: UpdateSessionMarkRequest,
  now: number,
): SessionMarkDto {
  const base: SessionMarkDto = previous ?? { kind, targetId, mark: null, markedAt: null, note: null, noteUpdatedAt: null, doneClearedAt: null };
  const mark = change.mark === undefined ? base.mark : change.mark;
  const note = change.note === undefined ? base.note : change.note === null || change.note.trim() === "" ? null : change.note.trimEnd();
  return {
    ...base,
    mark,
    markedAt: mark === null ? null : mark === base.mark ? base.markedAt : now,
    note,
    noteUpdatedAt: note === null ? null : note === base.note ? base.noteUpdatedAt : now,
    doneClearedAt: change.mark === undefined ? base.doneClearedAt : null,
  };
}
