import type { DelegationDto, EventEnvelope, JsonValue, ReviewDto, SessionFinishOutcome } from "@suduo/client-contracts";
import type { EventRepository } from "../../infrastructure/db/repositories/event-repository.js";
import type { SessionMarkRepository } from "../../infrastructure/db/repositories/session-mark-repository.js";
import type { SessionReadRepository } from "../../infrastructure/db/repositories/session-read-repository.js";
import type { SessionRepository } from "../../infrastructure/db/repositories/session-repository.js";
import { reduceSessionRunStatuses } from "../session-run-status-reducer.js";
import type { DeskHub } from "./desk-hub.js";

/** 看板关心的事件：回合起止、后台任务、等你确认的出现与消失。 */
const WATCHED = new Set([
  "turn.started",
  "turn.completed",
  "turn.interrupted",
  "turn.start-failed",
  "background.tasks-updated",
  "approval.requested",
  "approval.resolved",
  "approval.orphaned",
  "approval.delivery-failed",
]);

export interface SessionReadTrackerDependencies {
  reads: Pick<SessionReadRepository, "deskRootOf" | "foldedTree" | "recordFinished">;
  events: Pick<EventRepository, "listRunStatusEventsForSessions">;
  sessions: Pick<SessionRepository, "getById">;
  marks: Pick<SessionMarkRepository, "clearSessionMarkIfBefore">;
  hub: Pick<DeskHub, "publish">;
}

/**
 * 一轮结束时记未读、发提醒（进行中看板与会话完成提醒 R1、R5），以及会话有新变动时清掉看板根会话的手动标记
 * （进行中看板状态手动管理 §4 / §10）。挂在 EventBroker.subscribeAll 上：
 * 三类 Agent 与 SuDuo 自己合成的回合、审批、委派、评审事件都只经过账本提交后的这一处。
 *
 * - 结束算在看板会话（顺着委派 / 评审往上找到的会话）上，而且要等整棵树都停下：
 *   主理在等执行方时不提醒，执行方全部交回、主理也收尾了才提醒一次。
 * - 看板会话自己失败的那一轮马上算（不等子会话）。
 * - 用户自己停止的（turn.interrupted、或 turn.completed 带 interrupted）不算结束（D6），也不清标记。
 * - 等你确认不写表（「需要我」由 AttentionService 管），只清标记、发一次提醒。
 */
export class SessionReadTracker {
  constructor(private readonly deps: SessionReadTrackerDependencies) {}

  onEvent(event: EventEnvelope<string, JsonValue>): void {
    if (event.type === "delegation.updated") {
      const dto = event.payload as unknown as Partial<DelegationDto> | null;
      if (dto === null || typeof dto !== "object") return;
      if (dto.status !== "completed" || (dto.verdict !== null && dto.verdict !== undefined)) return;
      const parentSessionId = typeof dto.parentSessionId === "string" ? dto.parentSessionId : event.sessionId;
      const parent = this.deps.sessions.getById(parentSessionId);
      if (parent === null || parent.kind === "room_task") return;
      const root = this.deps.reads.deskRootOf(parentSessionId);
      this.deps.marks.clearSessionMarkIfBefore(root, occurredAt(dto.finishedAt, dto.updatedAt, event.ts));
      this.deps.hub.publish({ type: "changed", sessionId: root });
      return;
    }
    if (event.type === "review.updated") {
      const dto = event.payload as unknown as Partial<ReviewDto> | null;
      if (dto === null || typeof dto !== "object") return;
      const findingsCount = Array.isArray(dto.findings) ? dto.findings.length : 0;
      const appliedCount = Array.isArray(dto.appliedFindingIds) ? dto.appliedFindingIds.length : 0;
      if (dto.status !== "submitted" || findingsCount === 0 || appliedCount > 0) return;
      const targetSessionId = typeof dto.targetSessionId === "string" ? dto.targetSessionId : event.sessionId;
      const target = this.deps.sessions.getById(targetSessionId);
      if (target === null || target.kind === "room_task") return;
      const root = this.deps.reads.deskRootOf(targetSessionId);
      this.deps.marks.clearSessionMarkIfBefore(root, occurredAt(dto.finishedAt, dto.updatedAt, event.ts));
      this.deps.hub.publish({ type: "changed", sessionId: root });
      return;
    }
    if (!WATCHED.has(event.type)) return;
    const session = this.deps.sessions.getById(event.sessionId);
    if (session === null || session.kind === "room_task") return;
    const root = this.deps.reads.deskRootOf(event.sessionId);
    if (event.type === "turn.started") {
      this.deps.marks.clearSessionMarkIfBefore(root, event.ts);
    } else if (event.type === "turn.completed" || event.type === "turn.start-failed") {
      const status = event.type === "turn.start-failed" ? "failed" : turnStatusOf(event.payload);
      if (status !== "interrupted") {
        const failed = status === "failed";
        if (failed) this.deps.marks.clearSessionMarkIfBefore(root, event.ts);
        if (failed && event.sessionId === root) {
          this.finish(root, "failed", event);
        } else if (this.treeIdle(root)) {
          // 子会话失败也按看板会话「完成」算：失败的是哪一个，卡片上的子会话摘要里看。
          this.finish(root, "completed", event);
        }
      }
    } else if (event.type === "approval.requested") {
      this.deps.marks.clearSessionMarkIfBefore(root, event.ts);
      this.deps.hub.publish({ type: "changed", sessionId: root });
      this.deps.hub.publish({ type: "alert", sessionId: root, sourceSessionId: event.sessionId, kind: "approval", key: `approval:${String(event.seq)}`, at: event.ts });
      return;
    }
    this.deps.hub.publish({ type: "changed", sessionId: root });
  }

  private finish(root: string, outcome: SessionFinishOutcome, event: EventEnvelope<string, JsonValue>): void {
    this.deps.marks.clearSessionMarkIfBefore(root, event.ts);
    this.deps.reads.recordFinished(root, outcome, event.seq, event.ts);
    // 先推单项再推提醒：路由在推提醒前会先把攒着的单项发出去，前端收到提醒时看板数据已是新的。
    this.deps.hub.publish({ type: "changed", sessionId: root });
    this.deps.hub.publish({ type: "alert", sessionId: root, sourceSessionId: event.sessionId, kind: outcome, key: `finish:${String(event.seq)}`, at: event.ts });
  }

  /** 整棵树（看板会话 + 委派 / 评审子会话）都没有在跑的回合、也没有在跑的后台任务。 */
  private treeIdle(root: string): boolean {
    const ids = this.deps.reads.foldedTree(root);
    const statuses = reduceSessionRunStatuses(ids, this.deps.events.listRunStatusEventsForSessions(ids));
    for (const status of statuses.values()) {
      if (status.running || status.backgroundTaskCount > 0) return false;
    }
    return true;
  }
}

function occurredAt(finishedAt: unknown, updatedAt: unknown, fallback: number): number {
  if (typeof finishedAt === "number" && Number.isFinite(finishedAt)) return finishedAt;
  if (typeof updatedAt === "number" && Number.isFinite(updatedAt)) return updatedAt;
  return fallback;
}

function turnStatusOf(payload: JsonValue): string | null {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const turn = payload["turn"];
  if (turn === null || turn === undefined || typeof turn !== "object" || Array.isArray(turn)) return null;
  const status = turn["status"];
  return typeof status === "string" ? status : null;
}
