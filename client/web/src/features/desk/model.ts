import type { DeskItemDto, DeskState } from "@suduo/client-contracts";

/**
 * 「进行中」看板的分列与排序（进行中看板状态手动管理 §3）：纯函数，直接按服务端下发的 item.state 分组。
 * - 上方四列：需要我（needs_me）、在跑（running）、完成没看（unread）、推进中（active）；
 * - 下方折叠区：搁置（parked）、已结束（done）。
 */
export const DESK_COLUMNS = ["needs_me", "running", "unread", "active"] as const;
export type DeskColumn = (typeof DESK_COLUMNS)[number];

export const DESK_FOLDED_GROUPS = ["parked", "done"] as const;
export type DeskFoldedGroup = (typeof DESK_FOLDED_GROUPS)[number];

export function lastActivityOf(item: DeskItemDto): number {
  return item.session.lastActivityAt ?? item.session.createdAt;
}

export type DeskColumns = Record<DeskState, DeskItemDto[]>;

export function groupDesk(items: readonly DeskItemDto[]): DeskColumns {
  const groups: DeskColumns = { needs_me: [], running: [], unread: [], active: [], parked: [], done: [] };
  for (const item of items) {
    groups[item.state].push(item);
  }
  // 需要我：等得最久的在前；在跑：开始得早的在前；完成没看 / 推进中 / 搁置 / 已结束：最近的在前。
  groups.needs_me.sort((a, b) => (a.needs[0]?.createdAt ?? 0) - (b.needs[0]?.createdAt ?? 0) || byId(a, b));
  groups.running.sort((a, b) => (a.treeRunningSince ?? Infinity) - (b.treeRunningSince ?? Infinity) || byId(a, b));
  groups.unread.sort((a, b) => finishedOf(b) - finishedOf(a) || byId(a, b));
  groups.active.sort((a, b) => lastActivityOf(b) - lastActivityOf(a) || byId(a, b));
  groups.parked.sort((a, b) => lastActivityOf(b) - lastActivityOf(a) || byId(a, b));
  groups.done.sort((a, b) => lastActivityOf(b) - lastActivityOf(a) || byId(a, b));
  return groups;
}

function finishedOf(item: DeskItemDto): number {
  return item.session.readState?.finishedAt ?? lastActivityOf(item);
}

function byId(a: DeskItemDto, b: DeskItemDto): number {
  return a.session.id < b.session.id ? -1 : a.session.id > b.session.id ? 1 : 0;
}

/** 侧栏「进行中」的数字：需要我 + 完成没看。 */
export function deskBadgeCount(columns: Pick<DeskColumns, "needs_me" | "unread">): number {
  return columns.needs_me.length + columns.unread.length;
}

/** 只看某个远程项目时的过滤。 */
export function filterByProject(items: readonly DeskItemDto[], remoteProjectId: string | null): DeskItemDto[] {
  return remoteProjectId === null ? [...items] : items.filter((item) => item.session.project.remoteProjectId === remoteProjectId);
}

/** 流里来的单项更新 / 移除合进现有列表（按会话 id）。 */
export function applyDeskItem(items: readonly DeskItemDto[], next: DeskItemDto): DeskItemDto[] {
  const index = items.findIndex((item) => item.session.id === next.session.id);
  if (index === -1) return [...items, next];
  const copy = [...items];
  copy[index] = next;
  return copy;
}

export function removeDeskItem(items: readonly DeskItemDto[], sessionId: string): DeskItemDto[] {
  return items.filter((item) => item.session.id !== sessionId);
}
