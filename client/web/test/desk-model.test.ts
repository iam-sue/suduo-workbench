import type { AttentionItemDto, DeskItemDto, DeskState } from "@suduo/client-contracts";
import { describe, expect, it } from "vitest";
import {
  appBadgeCount,
  applyDeskItem,
  canManuallyMarkUnread,
  DESK_COLUMNS,
  DESK_FOLDED_GROUPS,
  deskBadgeCount,
  filterByProject,
  groupDesk,
  nonSessionAttentionCount,
  removeDeskItem,
} from "../src/features/desk/model.js";

/** 「进行中」看板的分列与排序（进行中看板状态手动管理 §3、§6）。 */

const NOW = new Date(2026, 11, 6, 15, 0, 0).getTime();
const HOUR = 3_600_000;

function item(
  id: string,
  state: DeskState,
  options: {
    needs?: number[];
    running?: number | null;
    unread?: boolean;
    finishedAt?: number | null;
    lastActivityAt?: number;
    mark?: "done" | "parked" | "active" | null;
    stateSource?: "manual" | "system";
    remoteProjectId?: string | null;
  } = {},
): DeskItemDto {
  return {
    session: {
      id,
      title: id,
      createdAt: NOW - 48 * HOUR,
      lastActivityAt: options.lastActivityAt ?? NOW - HOUR,
      project: { id: "p", name: "P", rootPath: "/", state: "active", remoteProjectId: options.remoteProjectId ?? "rp1" },
      readState: { unread: options.unread ?? state === "unread", finishedAt: options.finishedAt ?? null, outcome: null },
    } as DeskItemDto["session"],
    treeRunning: options.running !== undefined && options.running !== null,
    treeRunningSince: options.running ?? null,
    needs: (options.needs ?? []).map((createdAt, index) => ({ id: `${id}-${String(index)}`, kind: "approval", summary: "", createdAt, sessionId: id })),
    mark: { mark: options.mark ?? null, noteFirstLine: null, noteHasMore: false },
    state,
    stateSource: options.stateSource ?? "system",
  };
}

describe("看板分列", () => {
  it("四列与折叠组定义正确，且完全按 item.state 分组（不看旧的 needs / running / unread 推断）", () => {
    expect(DESK_COLUMNS).toEqual(["needs_me", "running", "unread", "active"]);
    expect(DESK_FOLDED_GROUPS).toEqual(["parked", "done"]);

    const grouped = groupDesk([
      // 即使带着 needs 与 running，手动改成了 parked 也进 parked，不算进角标。
      item("manual-parked", "parked", { needs: [1], running: 1, unread: true, mark: "parked", stateSource: "manual" }),
      item("manual-done", "done", { needs: [2], mark: "done", stateSource: "manual" }),
      item("active-old", "active", { lastActivityAt: NOW - 72 * HOUR }),
      item("need-1", "needs_me", { needs: [10] }),
      item("run-1", "running", { running: 100 }),
      item("unread-1", "unread", { unread: true, finishedAt: NOW - HOUR }),
    ]);

    expect(grouped.needs_me.map((entry) => entry.session.id)).toEqual(["need-1"]);
    expect(grouped.running.map((entry) => entry.session.id)).toEqual(["run-1"]);
    expect(grouped.unread.map((entry) => entry.session.id)).toEqual(["unread-1"]);
    expect(grouped.active.map((entry) => entry.session.id)).toEqual(["active-old"]);
    expect(grouped.parked.map((entry) => entry.session.id)).toEqual(["manual-parked"]);
    expect(grouped.done.map((entry) => entry.session.id)).toEqual(["manual-done"]);
    expect(deskBadgeCount(grouped)).toBe(2);
  });

  it("排序：需要我等得久的在前；在跑开始早的在前；完成没看 / 推进中 / 搁置 / 已结束最近的在前", () => {
    const grouped = groupDesk([
      item("n2", "needs_me", { needs: [20] }),
      item("n1", "needs_me", { needs: [10] }),
      item("r2", "running", { running: 200 }),
      item("r1", "running", { running: 100 }),
      item("u1", "unread", { finishedAt: NOW - 3 * HOUR }),
      item("u2", "unread", { finishedAt: NOW - HOUR }),
      item("a1", "active", { lastActivityAt: NOW - 3 * HOUR }),
      item("a2", "active", { lastActivityAt: NOW - HOUR }),
      item("p1", "parked", { lastActivityAt: NOW - 5 * HOUR }),
      item("p2", "parked", { lastActivityAt: NOW - 2 * HOUR }),
      item("d1", "done", { lastActivityAt: NOW - 6 * HOUR }),
      item("d2", "done", { lastActivityAt: NOW - 1 * HOUR }),
    ]);

    expect(grouped.needs_me.map((entry) => entry.session.id)).toEqual(["n1", "n2"]);
    expect(grouped.running.map((entry) => entry.session.id)).toEqual(["r1", "r2"]);
    expect(grouped.unread.map((entry) => entry.session.id)).toEqual(["u2", "u1"]);
    expect(grouped.active.map((entry) => entry.session.id)).toEqual(["a2", "a1"]);
    expect(grouped.parked.map((entry) => entry.session.id)).toEqual(["p2", "p1"]);
    expect(grouped.done.map((entry) => entry.session.id)).toEqual(["d2", "d1"]);
    expect(deskBadgeCount(grouped)).toBe(4);
  });

  it("按项目过滤、单项更新与移除", () => {
    const items = [item("a", "active"), item("b", "active", { remoteProjectId: "rp2" })];
    expect(filterByProject(items, "rp2").map((entry) => entry.session.id)).toEqual(["b"]);
    expect(filterByProject(items, null)).toHaveLength(2);
    const updated = applyDeskItem(items, item("a", "unread", { unread: true }));
    expect(updated[0]!.state).toBe("unread");
    expect(applyDeskItem(items, item("c", "parked"))).toHaveLength(3);
    expect(removeDeskItem(items, "a").map((entry) => entry.session.id)).toEqual(["b"]);
  });

  it("D：角标算法 = 看板 needs_me + unread + 非会话的需要我项（手动改走的卡片不被 attention 重复或残留计入）", () => {
    const grouped = groupDesk([
      item("need-1", "needs_me", { needs: [10] }),
      item("unread-1", "unread", { unread: true }),
      // 手动搁置的卡片：即使 attention 里仍挂着它的 failed_turn / delegation_verdict，也不计入角标。
      item("parked-1", "parked", { needs: [20], mark: "parked", stateSource: "manual" }),
    ]);
    const attentionItems: AttentionItemDto[] = [
      { id: "ap:1", kind: "approval", title: "t", summary: "s", url: "/sessions/need-1", createdAt: 10, sessionId: "need-1", directAction: "approve" },
      { id: "ft:1", kind: "failed_turn", title: "t", summary: "s", url: "/sessions/parked-1", createdAt: 20, sessionId: "parked-1", directAction: null },
      { id: "dv:1", kind: "delegation_verdict", title: "t", summary: "s", url: "/sessions/parked-1", createdAt: 21, sessionId: "parked-1", directAction: null },
      { id: "rv:1", kind: "review", title: "t", summary: "s", url: "/sessions/parked-1", createdAt: 22, sessionId: "parked-1", directAction: null },
      // 非会话类：room_mention、change_proposal、以及 sessionId 为空的项都要计入。
      { id: "rm:1", kind: "room_mention", title: "t", summary: "s", url: "/rooms/r1", createdAt: 30, roomId: "r1", directAction: null },
      { id: "cp:1", kind: "change_proposal", title: "t", summary: "s", url: "/proposals/p1", createdAt: 31, sessionId: "need-1", directAction: null },
      { id: "orphan:1", kind: "approval", title: "t", summary: "s", url: "/sessions", createdAt: 32, directAction: null },
    ];
    expect(nonSessionAttentionCount(attentionItems)).toBe(3);
    expect(appBadgeCount(grouped, attentionItems)).toBe(1 + 1 + 3);
    expect(appBadgeCount(undefined, attentionItems)).toBe(attentionItems.length);
    expect(appBadgeCount(grouped, undefined)).toBe(2);
  });

  it("E：needs_me / running 不允许手动设成 unread，其余允许", () => {
    expect(canManuallyMarkUnread("needs_me")).toBe(false);
    expect(canManuallyMarkUnread("running")).toBe(false);
    expect(canManuallyMarkUnread("unread")).toBe(true);
    expect(canManuallyMarkUnread("active")).toBe(true);
    expect(canManuallyMarkUnread("parked")).toBe(true);
    expect(canManuallyMarkUnread("done")).toBe(true);
  });
});
