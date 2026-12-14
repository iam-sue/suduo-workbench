import type {
  AttentionItemKind,
  DeskItemDto,
  DeskNeedDto,
  DeskState,
  Locale,
  SessionMarkDto,
  SessionMarkValue,
} from "@suduo/client-contracts";
import type { EventRepository } from "../../infrastructure/db/repositories/event-repository.js";
import type { SessionListRepository } from "../../infrastructure/db/repositories/session-list-repository.js";
import type { SessionMarkRepository } from "../../infrastructure/db/repositories/session-mark-repository.js";
import type { SessionReadRepository } from "../../infrastructure/db/repositories/session-read-repository.js";
import type { AttentionService } from "../attention/attention-service.js";
import type { SessionListService } from "../session-list-service.js";
import { reduceSessionRunStatuses } from "../session-run-status-reducer.js";
import type { DeskRequirementStatus, DeskRequirementStatusSource } from "./requirement-status-cache.js";

const DAY_MS = 24 * 60 * 60_000;
/** 在「推进中」放了这么久没有任何动静自动归入「搁置」。 */
const AUTO_PARK_MS = 7 * DAY_MS;
/** 候选与折叠区窗口：30 天内有动静或被改过的。 */
const CANDIDATE_WINDOW_MS = 30 * DAY_MS;
/** 折叠区最多展示多少张卡片。 */
const FOLDED_LIMIT = 100;
/** 候选最多取多少个会话（含子会话），确保 7 天内推进中与 30 天内折叠项都能取到。 */
const CANDIDATE_LIMIT = 1000;
/** 归到会话卡片上的「需要我」种类（讨论里 @ 我、改动提案不属于某个会话）。 */
const SESSION_NEED_KINDS: ReadonlySet<AttentionItemKind> = new Set(["approval", "failed_turn", "delegation_verdict", "review"]);

export interface DeskServiceDependencies {
  list: Pick<SessionListRepository, "listDeskCandidates" | "listActiveByIds">;
  sessionList: Pick<SessionListService, "buildItems">;
  events: Pick<EventRepository, "listRunStatusEventsForSessions">;
  reads: Pick<SessionReadRepository, "unreadIds" | "deskRootOf" | "foldedTree">;
  attention: Pick<AttentionService, "list">;
  marks: Pick<SessionMarkRepository, "list" | "setSessionMark">;
  requirementStatus?: DeskRequirementStatusSource;
  now?: () => number;
}

/**
 * 「进行中」看板的数据（进行中看板状态手动管理 §10）：看板会话 = 委派 / 评审子会话收进上级。
 * 由本机服务按规则算好每张卡片的 state 与 stateSource（manual / system）；需求完成触发时落地为 done 标记。
 */
export class DeskService {
  constructor(private readonly deps: DeskServiceDependencies) {}

  list(locale: Locale): DeskItemDto[] {
    const now = (this.deps.now ?? Date.now)();
    const needs = this.sessionNeeds(locale);
    const marks = this.sessionMarksMap();
    const markedIds: string[] = [];
    for (const [id, record] of marks) {
      if (record.mark !== null) markedIds.push(id);
    }
    const candidates = this.deps.list.listDeskCandidates({
      since: now - CANDIDATE_WINDOW_MS,
      ids: [...new Set([...this.deps.reads.unreadIds(), ...needs.map((need) => need.sessionId), ...markedIds])],
      limit: CANDIDATE_LIMIT,
    });
    const roots = new Set<string>();
    for (const entry of candidates) {
      const relation = entry.session.relation;
      roots.add(relation === "delegate" || relation === "review" ? this.deps.reads.deskRootOf(entry.session.id) : entry.session.id);
    }
    const built = this.build([...roots], needs, locale, now, marks);
    const board: DeskItemDto[] = [];
    const folded: Array<{ item: DeskItemDto; touchAt: number }> = [];
    const cutoff = now - CANDIDATE_WINDOW_MS;
    for (const item of built) {
      if (item.state === "parked" || item.state === "done") {
        const lastActivityAt = item.session.lastActivityAt ?? item.session.createdAt;
        const markedAt = marks.get(item.session.id)?.markedAt ?? null;
        const touchAt = markedAt === null ? lastActivityAt : Math.max(lastActivityAt, markedAt);
        if (touchAt >= cutoff) folded.push({ item, touchAt });
      } else {
        board.push(item);
      }
    }
    folded.sort((a, b) => b.touchAt - a.touchAt || (a.item.session.id < b.item.session.id ? -1 : a.item.session.id > b.item.session.id ? 1 : 0));
    return [...board, ...folded.slice(0, FOLDED_LIMIT).map((entry) => entry.item)];
  }

  /** 某个会话所在的看板会话的最新一项；看板会话已归档、删除（或是房间任务会话）时为 null。 */
  item(sessionId: string, locale: Locale): DeskItemDto | null {
    const now = (this.deps.now ?? Date.now)();
    const root = this.deps.reads.deskRootOf(sessionId);
    return this.build([root], this.sessionNeeds(locale), locale, now, this.sessionMarksMap())[0] ?? null;
  }

  private sessionMarksMap(): Map<string, SessionMarkDto> {
    const marks = new Map<string, SessionMarkDto>();
    for (const mark of this.deps.marks.list()) {
      if (mark.kind === "session") marks.set(mark.targetId, mark);
    }
    return marks;
  }

  private build(
    roots: readonly string[],
    needs: readonly DeskNeedDto[],
    locale: Locale,
    now: number,
    marks: Map<string, SessionMarkDto>,
  ): DeskItemDto[] {
    const entries = this.deps.list.listActiveByIds(roots);
    if (entries.length === 0) return [];
    const trees = new Map(entries.map((entry) => [entry.session.id, this.deps.reads.foldedTree(entry.session.id)] as const));
    const rootOf = new Map<string, string>();
    for (const [root, ids] of trees) for (const id of ids) rootOf.set(id, root);
    const allIds = [...rootOf.keys()];
    const runStatuses = reduceSessionRunStatuses(allIds, this.deps.events.listRunStatusEventsForSessions(allIds));
    const needsByRoot = new Map<string, DeskNeedDto[]>();
    for (const need of needs) {
      const root = rootOf.get(need.sessionId);
      if (root === undefined) continue;
      const list = needsByRoot.get(root) ?? [];
      list.push(need);
      needsByRoot.set(root, list);
    }
    const requirementIds: string[] = [];
    for (const entry of entries) {
      if (entry.requirement !== null) requirementIds.push(entry.requirement.remoteRequirementId);
    }
    const requirementStatuses =
      requirementIds.length > 0 && this.deps.requirementStatus !== undefined
        ? this.deps.requirementStatus.get(requirementIds)
        : new Map<string, DeskRequirementStatus>();
    const items = this.deps.sessionList.buildItems(entries, locale, runStatuses);
    return items.map((session): DeskItemDto => {
      let treeRunning = false;
      let treeRunningSince: number | null = null;
      for (const id of trees.get(session.id) ?? [session.id]) {
        const status = runStatuses.get(id);
        if (status === undefined || (!status.running && status.backgroundTaskCount === 0)) continue;
        treeRunning = true;
        if (status.runningSince !== null && (treeRunningSince === null || status.runningSince < treeRunningSince)) {
          treeRunningSince = status.runningSince;
        }
      }
      let markRecord = marks.get(session.id);
      const lastActivityAt = session.lastActivityAt ?? session.createdAt;
      const itemNeeds = (needsByRoot.get(session.id) ?? []).sort((a, b) => a.createdAt - b.createdAt);
      const requirement = session.requirement === null ? undefined : requirementStatuses.get(session.requirement.remoteRequirementId);
      const requirementBaseline = markRecord?.mark != null ? (markRecord.markedAt ?? 0) : lastActivityAt;
      let landedDoneByRequirement = false;
      if (
        markRecord?.mark !== "done" &&
        requirement?.status === "completed" &&
        requirement.updatedAt > requirementBaseline
      ) {
        markRecord = this.deps.marks.setSessionMark(session.id, "done", now);
        marks.set(session.id, markRecord);
        landedDoneByRequirement = true;
      }
      const note = markRecord?.note ?? null;
      const lines = note === null ? [] : note.split("\n").map((line) => line.trim()).filter((line) => line !== "");
      const { state, stateSource } = landedDoneByRequirement
        ? { state: "done" as const, stateSource: "system" as const }
        : computeDeskState({
            mark: markRecord?.mark ?? null,
            markedAt: markRecord?.markedAt ?? null,
            needsCount: itemNeeds.length,
            treeRunning,
            unread: session.readState?.unread === true,
            lastActivityAt,
            now,
          });
      return {
        session,
        treeRunning,
        treeRunningSince,
        needs: itemNeeds,
        mark: {
          mark: markRecord?.mark ?? null,
          noteFirstLine: lines[0] ?? null,
          noteHasMore: lines.length > 1,
        },
        state,
        stateSource,
      };
    });
  }

  private sessionNeeds(locale: Locale): DeskNeedDto[] {
    const result: DeskNeedDto[] = [];
    for (const item of this.deps.attention.list(locale).items) {
      if (item.sessionId === undefined || !SESSION_NEED_KINDS.has(item.kind)) continue;
      result.push({ id: item.id, kind: item.kind, summary: item.summary, createdAt: item.createdAt, sessionId: item.sessionId });
    }
    return result;
  }
}

function computeDeskState(input: {
  mark: SessionMarkValue | null;
  markedAt: number | null;
  needsCount: number;
  treeRunning: boolean;
  unread: boolean;
  lastActivityAt: number;
  now: number;
}): { state: DeskState; stateSource: "manual" | "system" } {
  const { mark, markedAt, needsCount, treeRunning, unread, lastActivityAt, now } = input;
  if (mark !== null) {
    // 手动标的「推进中」也一样：放了 7 天没有任何动静就归到搁置（§4 时间这一条来源）。
    if (mark === "active" && Math.max(lastActivityAt, markedAt ?? 0) < now - AUTO_PARK_MS) {
      return { state: "parked", stateSource: "system" };
    }
    return { state: mark, stateSource: "manual" };
  }
  if (needsCount > 0) return { state: "needs_me", stateSource: "system" };
  if (treeRunning) return { state: "running", stateSource: "system" };
  if (unread) return { state: "unread", stateSource: "system" };
  const latestTouch = markedAt === null ? lastActivityAt : Math.max(lastActivityAt, markedAt);
  if (latestTouch < now - AUTO_PARK_MS) {
    return { state: "parked", stateSource: "system" };
  }
  return { state: "active", stateSource: "system" };
}
