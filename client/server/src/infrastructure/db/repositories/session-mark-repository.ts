import type {
  SessionMarkDto,
  SessionMarkKind,
  SessionMarkValue,
  UpdateSessionMarkRequest,
  UpdateSessionMarkResponse,
} from "@suduo/client-contracts";
import type { DatabasePort } from "../database-port.js";

interface MarkRow {
  kind: SessionMarkKind;
  target_id: string;
  mark: SessionMarkValue | null;
  marked_at: number | null;
  note: string | null;
  note_updated_at: number | null;
  done_cleared_at: number | null;
}

const COLUMNS = "kind, target_id, mark, marked_at, note, note_updated_at, done_cleared_at";

/**
 * 你在界面上又在这里干活了（会话列表标记与备注卡片 4.7）：本机接口收到发消息、在需求下开新会话后告诉它，
 * 它把「已完成」自动取消。只由界面走的本机接口调用——Agent 自己委派、接着跑、讨论里的任务不经过这些接口，不改标记。
 */
export interface SessionMarkActivity {
  /** 你在这个会话里发了消息：这个会话与它所在需求组的「已完成」取消。 */
  afterUserMessage(sessionId: string): void;
  /** 你开的新会话（或新会话跟着的那个会话，同一条需求）：它所在需求组的「已完成」取消，会话自己的不动。 */
  afterUserStartedSession(sessionId: string): void;
  /** 你在这条需求（SuDuo 需求 / Lark 行）下开了新会话：这条需求的「已完成」取消（并行试做按目标给）。 */
  afterUserStartedIn(kind: "requirement" | "external_item", targetId: string): void;
}

/**
 * 接口层在动作做成之后调用：取消失败只记日志，不让已经做成的发消息、开会话报错（标记是个人偏好，人随时可以再改）。
 * 没接标记（旧的测试装配）时什么也不做。
 */
export function afterUserActivity(activity: SessionMarkActivity | undefined, run: (activity: SessionMarkActivity) => void): void {
  if (activity === undefined) return;
  try {
    run(activity);
  } catch (error) {
    console.warn(JSON.stringify({ event: "session_marks.clear_done_failed", message: error instanceof Error ? error.message : String(error) }));
  }
}

/**
 * 会话列表的标记与备注（迁移 032）：个人偏好，以最后一次保存为准、不比对版本、不拒绝（ADR-0004，R11）；
 * 备注被别处改过时照样保存，返回被盖掉的那一版让界面告知、可恢复。
 */
export class SessionMarkRepository implements SessionMarkActivity {
  constructor(private readonly database: DatabasePort) {}

  /** 全部，最近改的在前。 */
  list(): SessionMarkDto[] {
    return this.database
      .prepare(`SELECT ${COLUMNS} FROM session_list_marks ORDER BY updated_at DESC, kind ASC, target_id ASC`)
      .all<MarkRow>()
      .map(toDto);
  }

  get(kind: SessionMarkKind, targetId: string): SessionMarkDto | null {
    const row = this.database
      .prepare(`SELECT ${COLUMNS} FROM session_list_marks WHERE kind = @kind AND target_id = @targetId`)
      .get<MarkRow>({ kind, targetId });
    return row === undefined ? null : toDto(row);
  }

  /**
   * 改标记 / 备注：不传的字段不改。标记换了才更新标记时间；备注内容变了才更新备注时间（只有空白 = 删掉）。
   * 人改了标记就清掉「刚被自动取消」的记号（不再提示）。标记与备注都没了删掉这一条。
   */
  update(kind: SessionMarkKind, targetId: string, change: UpdateSessionMarkRequest, now = Date.now()): UpdateSessionMarkResponse {
    return this.database.transaction((): UpdateSessionMarkResponse => {
      const current = this.get(kind, targetId);
      const mark = change.mark === undefined ? (current?.mark ?? null) : change.mark;
      const markedAt = mark === null ? null : mark === current?.mark ? current.markedAt : now;
      const note = change.note === undefined ? (current?.note ?? null) : normalizeNote(change.note);
      const noteChanged = note !== (current?.note ?? null);
      const noteUpdatedAt = note === null ? null : noteChanged ? now : (current?.noteUpdatedAt ?? now);
      const doneClearedAt = change.mark === undefined ? (current?.doneClearedAt ?? null) : null;
      // 你开始编辑之后别处改过备注（时间对不上），而这次把它换掉了：照样保存，把那一版带回去（R11）。
      const overwrittenNote =
        change.note !== undefined && change.noteBasis !== undefined && noteChanged && current?.note != null && current.noteUpdatedAt !== change.noteBasis
          ? { note: current.note, updatedAt: current.noteUpdatedAt ?? now }
          : null;
      if (mark === null && note === null && doneClearedAt === null) {
        this.database.prepare("DELETE FROM session_list_marks WHERE kind = @kind AND target_id = @targetId").run({ kind, targetId });
        return { item: null, overwrittenNote };
      }
      this.database
        .prepare(
          [
            "INSERT INTO session_list_marks (kind, target_id, mark, marked_at, note, note_updated_at, done_cleared_at, updated_at)",
            "VALUES (@kind, @targetId, @mark, @markedAt, @note, @noteUpdatedAt, @doneClearedAt, @now)",
            "ON CONFLICT (kind, target_id) DO UPDATE SET mark = excluded.mark, marked_at = excluded.marked_at, note = excluded.note,",
            "note_updated_at = excluded.note_updated_at, done_cleared_at = excluded.done_cleared_at, updated_at = excluded.updated_at",
          ].join(" "),
        )
        .run({ kind, targetId, mark, markedAt, note, noteUpdatedAt, doneClearedAt, now });
      return { item: { kind, targetId, mark, markedAt, note, noteUpdatedAt, doneClearedAt }, overwrittenNote };
    })();
  }

  /**
   * 看板设会话标记（进行中看板状态手动管理 §5 / 评审修复 A、F）：
   * 即使 mark 值与当前相同也总是刷新 marked_at = now，备注不动、done_cleared_at 置空。
   */
  setSessionMark(sessionId: string, mark: SessionMarkValue, now = Date.now()): SessionMarkDto {
    return this.database.transaction((): SessionMarkDto => {
      const current = this.get("session", sessionId);
      const note = current?.note ?? null;
      const noteUpdatedAt = current?.noteUpdatedAt ?? null;
      this.database
        .prepare(
          [
            "INSERT INTO session_list_marks (kind, target_id, mark, marked_at, note, note_updated_at, done_cleared_at, updated_at)",
            "VALUES ('session', @sessionId, @mark, @now, @note, @noteUpdatedAt, NULL, @now)",
            "ON CONFLICT (kind, target_id) DO UPDATE SET mark = excluded.mark, marked_at = excluded.marked_at,",
            "done_cleared_at = NULL, updated_at = excluded.updated_at",
          ].join(" "),
        )
        .run({ sessionId, mark, note, noteUpdatedAt, now });
      return { kind: "session", targetId: sessionId, mark, markedAt: now, note, noteUpdatedAt, doneClearedAt: null };
    })();
  }

  /**
   * 看板会话有新变动时清掉会话自己的标记（进行中看板状态手动管理 §4 / §10）：
   * mark、marked_at 置 NULL，备注不动；行里没别的内容时按仓库现有做法删行。
   */
  clearSessionMark(sessionId: string, now = Date.now()): void {
    this.database.transaction(() => {
      const current = this.get("session", sessionId);
      if (current === null || current.mark === null) return;
      this.clearSessionMarkRow(sessionId, current, now);
    })();
  }

  /**
   * 仅当会话已有标记且 marked_at < at 时清掉标记（评审修复 B）：
   * 防止旧的委派 / 评审 / 回合事件重发时误清之后手动打上的标记；没标记什么都不做。
   */
  clearSessionMarkIfBefore(sessionId: string, at: number, now = Date.now()): void {
    this.database.transaction(() => {
      const current = this.get("session", sessionId);
      if (current === null || current.mark === null) return;
      if (current.markedAt !== null && current.markedAt >= at) return;
      this.clearSessionMarkRow(sessionId, current, now);
    })();
  }

  private clearSessionMarkRow(sessionId: string, current: SessionMarkDto, now: number): void {
    if (current.note === null && current.doneClearedAt === null) {
      this.database
        .prepare("DELETE FROM session_list_marks WHERE kind = 'session' AND target_id = @sessionId")
        .run({ sessionId });
      return;
    }
    this.database
      .prepare(
        "UPDATE session_list_marks SET mark = NULL, marked_at = NULL, updated_at = @now WHERE kind = 'session' AND target_id = @sessionId",
      )
      .run({ sessionId, now });
  }

  /** 会话删除后（R12）：它自己的标记与备注一起删。需求组的留着（以后在这条需求下再开会话还看得到）。 */
  removeForSession(sessionId: string): void {
    this.database.prepare("DELETE FROM session_list_marks WHERE kind = 'session' AND target_id = @sessionId").run({ sessionId });
  }

  /** 发消息后：会话自己的任何标记都清掉（不写 done_cleared_at）；所在需求组仍只取消「已结束」并记下时间。 */
  afterUserMessage(sessionId: string): void {
    this.clearSessionMark(sessionId);
    this.clearDoneForGroups(sessionId);
  }

  afterUserStartedSession(sessionId: string): void {
    this.clearDoneForGroups(sessionId);
  }

  afterUserStartedIn(kind: "requirement" | "external_item", targetId: string, now = Date.now()): void {
    this.database
      .prepare(
        "UPDATE session_list_marks SET mark = NULL, marked_at = NULL, done_cleared_at = @now, updated_at = @now " +
          "WHERE mark = 'done' AND kind = @kind AND target_id = @targetId",
      )
      .run({ kind, targetId, now });
  }

  /**
   * 自动取消需求组（SuDuo 需求 / Lark 行）的「已结束」（4.7）：推进中 / 搁置不动（只改 mark = 'done' 的）；
   * 记下取消的时间，界面提示一次、可撤销。返回取消了几条。
   */
  private clearDoneForGroups(sessionId: string, now = Date.now()): number {
    return this.database
      .prepare(
        [
          "UPDATE session_list_marks SET mark = NULL, marked_at = NULL, done_cleared_at = @now, updated_at = @now",
          "WHERE mark = 'done' AND (",
          "  (kind = 'requirement' AND target_id IN (SELECT remote_requirement_id FROM v2_requirement_session_refs WHERE session_id = @sessionId))",
          "  OR (kind = 'external_item' AND target_id IN (SELECT external_item_id FROM v2_external_session_refs WHERE session_id = @sessionId)))",
        ].join(" "),
      )
      .run({ sessionId, now }).changes;
  }
}

/** 只有空白（或 null）= 没有备注；其余原样（保留换行与开头的缩进），只去掉末尾的空白。 */
function normalizeNote(note: string | null): string | null {
  if (note === null || note.trim() === "") return null;
  return note.trimEnd();
}

function toDto(row: MarkRow): SessionMarkDto {
  return {
    kind: row.kind,
    targetId: row.target_id,
    mark: row.mark,
    markedAt: row.marked_at,
    note: row.note,
    noteUpdatedAt: row.note_updated_at,
    doneClearedAt: row.done_cleared_at,
  };
}
