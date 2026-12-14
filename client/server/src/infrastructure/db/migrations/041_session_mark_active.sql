-- 「进行中」卡片状态可以手动改：去掉 blocked（卡住），改成 active（推进中）。
-- 会话与需求组都改，备注与时间原样保留；SQLite 改不了列约束，按重建表的方式把 CHECK 约束改成 active / parked / done。
CREATE TABLE session_list_marks_041 (
  kind TEXT NOT NULL CHECK (kind IN ('session', 'requirement', 'external_item')),
  target_id TEXT NOT NULL CHECK (length(target_id) > 0),
  mark TEXT CHECK (mark IS NULL OR mark IN ('active', 'parked', 'done')),
  marked_at INTEGER,
  note TEXT,
  note_updated_at INTEGER,
  done_cleared_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (kind, target_id)
);

INSERT INTO session_list_marks_041 (
  kind, target_id, mark, marked_at, note, note_updated_at, done_cleared_at, updated_at
)
SELECT
  kind,
  target_id,
  CASE WHEN mark = 'blocked' THEN 'active' ELSE mark END,
  marked_at,
  note,
  note_updated_at,
  done_cleared_at,
  updated_at
FROM session_list_marks;

DROP TABLE session_list_marks;

ALTER TABLE session_list_marks_041 RENAME TO session_list_marks;
