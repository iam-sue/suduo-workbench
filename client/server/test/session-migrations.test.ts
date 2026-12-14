import { describe, expect, it } from "vitest";
import type { JsonValue } from "@suduo/client-contracts";
import { EventLedger } from "../src/application/event-ledger.js";
import { SessionListService } from "../src/application/session-list-service.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { loadM1Migrations, runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { ApprovalRepository } from "../src/infrastructure/db/repositories/approval-repository.js";
import { EventRepository } from "../src/infrastructure/db/repositories/event-repository.js";
import { ProjectRepository } from "../src/infrastructure/db/repositories/project-repository.js";
import { SessionListRepository } from "../src/infrastructure/db/repositories/session-list-repository.js";
import { SessionRepository } from "../src/infrastructure/db/repositories/session-repository.js";
import { SessionThreadRepository } from "../src/infrastructure/db/repositories/session-thread-repository.js";
import { ProjectSessionRefRepository } from "../src/infrastructure/db/repositories/project-session-ref-repository.js";
import { ExternalSessionRefRepository } from "../src/infrastructure/db/repositories/external-session-ref-repository.js";
import { WorkspaceMappingRepository } from "../src/infrastructure/db/repositories/workspace-mapping-repository.js";

function upgradeFrom(version: number) {
  const database = openBetterSqlite3Database(":memory:");
  runMigrations(
    database,
    loadM1Migrations().filter((migration) => migration.version <= version),
    () => 1,
  );
  const project = new ProjectRepository(database).create({ name: "legacy", rootPath: "/tmp/legacy", rootPathKey: "/tmp/legacy" });
  // 旧版本库没有新列：直接用 SQL 插入旧形状的会话行。
  database
    .prepare(
      [
        "INSERT INTO sessions (id, project_id, title, state, created_at, updated_at, last_activity_at, version)",
        "VALUES ('legacy-session', @projectId, 'legacy', 'active', 1, 1, 1, 1)",
      ].join(" "),
    )
    .run({ projectId: project.id });
  return { database, projectId: project.id };
}

describe("018 目录关联按服务器区分、会话记住所属项目", () => {
  it("v17 本机库升级：普通会话按当时的关联补记所属项目，需求 / 房间任务 / 没关联的会话不补；关联保留、服务器待认领、目录可再关联", () => {
    const { database, projectId } = upgradeFrom(17);
    try {
      const projects = new ProjectRepository(database);
      const unmapped = projects.create({ name: "未关联", rootPath: "/tmp/unmapped", rootPathKey: "/tmp/unmapped" });
      const sessions = new SessionRepository(database);
      sessions.create({ id: "plain-mapped", projectId, title: "普通", state: "active", now: 5 });
      sessions.create({ id: "requirement-mapped", projectId, title: "需求", state: "active" });
      sessions.create({ id: "room-mapped", projectId, title: "房间任务", state: "active", kind: "room_task" });
      sessions.create({ id: "plain-unmapped", projectId: unmapped.id, title: "没关联", state: "active" });
      database
        .prepare(
          [
            "INSERT INTO v2_project_workspace_mappings",
            "(remote_project_id, local_project_id, created_at, updated_at, last_validated_at)",
            "VALUES ('proj-a', @projectId, 1, 2, 3)",
          ].join(" "),
        )
        .run({ projectId });
      database
        .prepare(
          [
            "INSERT INTO v2_requirement_session_refs",
            "(session_id, remote_project_id, remote_requirement_id, requirement_version, created_at)",
            "VALUES ('requirement-mapped', 'proj-other', 'req-1', 1, 1)",
          ].join(" "),
        )
        .run();
      database
        .prepare(
          [
            "INSERT INTO room_task_sessions",
            "(agent_id, room_id, thread_root_id, session_id, remote_project_id, room_name, created_at)",
            "VALUES ('agent-1', 'room-1', 'root-1', 'room-mapped', 'proj-a', '默认房间', 1)",
          ].join(" "),
        )
        .run();

      expect(runMigrations(database, undefined, () => 2).appliedVersions).toEqual([18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41]);

      const refs = new ProjectSessionRefRepository(database);
      expect(refs.getBySessionId("plain-mapped")).toEqual({ sessionId: "plain-mapped", remoteProjectId: "proj-a", createdAt: 5 });
      expect(refs.getBySessionId("legacy-session")?.remoteProjectId).toBe("proj-a");
      expect(refs.getBySessionId("requirement-mapped")).toBeNull();
      expect(refs.getBySessionId("room-mapped")).toBeNull();
      expect(refs.getBySessionId("plain-unmapped")).toBeNull();

      const mappings = new WorkspaceMappingRepository(database);
      expect(mappings.getByRemoteProjectId("proj-a")).toEqual({
        remoteProjectId: "proj-a",
        localProjectId: projectId,
        serverOrigin: null,
        createdAt: 1,
        updatedAt: 2,
        lastValidatedAt: 3,
      });
      // 启动时把存量记为当前服务器；只认领一次。
      expect(mappings.list("https://a.example")).toEqual([]);
      expect(mappings.adoptUnscoped("https://a.example")).toBe(1);
      expect(mappings.adoptUnscoped("https://b.example")).toBe(0);
      expect(mappings.list("https://a.example").map((mapping) => mapping.remoteProjectId)).toEqual(["proj-a"]);
      expect(mappings.list("https://b.example")).toEqual([]);
      // 一个目录可以再关联给另一个项目（唯一约束已去掉）。
      mappings.save({ remoteProjectId: "proj-b", localProjectId: projectId, serverOrigin: "https://a.example" });
      expect(
        mappings.listByLocalProjectId("https://a.example", projectId).map((mapping) => mapping.remoteProjectId).sort(),
      ).toEqual(["proj-a", "proj-b"]);
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(runMigrations(database, undefined, () => 3).appliedVersions).toEqual([]);
    } finally {
      database.close();
    }
  });
});

describe("017 会话语言迁移", () => {
  it("v16 本机库升级后存量会话的语言为 zh-CN（它们都是中文说明建的）", () => {
    const { database } = upgradeFrom(16);
    try {
      expect(runMigrations(database, undefined, () => 2).appliedVersions).toEqual([17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41]);
      expect(new SessionRepository(database).getById("legacy-session")?.locale).toBe("zh-CN");
    } finally {
      database.close();
    }
  });
});

describe("013 会话级模型与推理强度迁移", () => {
  it("v12 本机库升级后存量会话两列为 NULL（跟随全局默认）", () => {
    const { database } = upgradeFrom(12);
    try {
      const result = runMigrations(database, undefined, () => 2);
      expect(result.appliedVersions).toContain(13);
      const session = new SessionRepository(database).getById("legacy-session");
      expect(session).toMatchObject({ model: null, reasoningEffort: null, title: "legacy" });
      // 重复执行是 no-op。
      expect(runMigrations(database, undefined, () => 3).appliedVersions).toEqual([]);
    } finally {
      database.close();
    }
  });

  it("库层只约束长度，档位格式在应用层校验", () => {
    const { database } = upgradeFrom(12);
    try {
      runMigrations(database, undefined, () => 2);
      const write = (model: string | null, effort: string | null) =>
        database
          .prepare("UPDATE sessions SET model = @model, reasoning_effort = @effort WHERE id = 'legacy-session'")
          .run({ model, effort });
      expect(() => write("x".repeat(129), null)).toThrow();
      expect(() => write("", null)).toThrow();
      expect(() => write(null, "")).toThrow();
      expect(() => write("gpt-b", "future-effort")).not.toThrow();
      // 格式合法的新档位（例如 Codex 以后增档）原样读出；格式不合法的读出为 null，不让脏值漏进 DTO。
      expect(new SessionRepository(database).getById("legacy-session")).toMatchObject({ model: "gpt-b", reasoningEffort: "future-effort" });
      write("gpt-b", "Bad Value");
      expect(new SessionRepository(database).getById("legacy-session")).toMatchObject({ reasoningEffort: null });
    } finally {
      database.close();
    }
  });
});

describe("SessionRepository.update 后写生效", () => {
  it("expectedVersion 为 null 时不比对版本；传版本时保持旧的比对语义", () => {
    const database = openBetterSqlite3Database(":memory:");
    try {
      runMigrations(database);
      const project = new ProjectRepository(database).create({ name: "p", rootPath: "/tmp/p", rootPathKey: "/tmp/p" });
      const sessions = new SessionRepository(database);
      const created = sessions.create({ projectId: project.id, title: "s", state: "active" });

      expect(sessions.update(created.id, null, { model: "gpt-b", reasoningEffort: "high" })).toBe(true);
      expect(sessions.update(created.id, null, { reasoningEffort: "low" })).toBe(true);
      const afterLww = sessions.getById(created.id)!;
      expect(afterLww).toMatchObject({ model: "gpt-b", reasoningEffort: "low", version: created.version + 2 });

      expect(sessions.update(created.id, created.version, { title: "stale" })).toBe(false);
      expect(sessions.update(created.id, afterLww.version, { model: null })).toBe(true);
      expect(sessions.getById(created.id)).toMatchObject({ model: null, reasoningEffort: "low", title: "s" });
      expect(sessions.update("missing", null, { model: "gpt-b" })).toBe(false);

      // 已删除是终态：后写生效也不能把并发删除的会话写回来。
      const current = sessions.getById(created.id)!;
      expect(sessions.updateState(created.id, current.version, "deleted")).toBe(true);
      expect(sessions.update(created.id, null, { state: "active" })).toBe(false);
      expect(sessions.getById(created.id)?.state).toBe("deleted");
    } finally {
      database.close();
    }
  });
});

describe("014 会话列表元数据迁移", () => {
  it("存量会话的预览从账本一次性推导，需求快照为 NULL，排序索引就位", () => {
    const { database, projectId } = upgradeFrom(13);
    try {
      const events = new EventRepository(database);
      const sessions = new SessionRepository(database);
      let ordinal = 0;
      // 旧版本没有入账维护：直接写事件表模拟存量账本。
      const append = (sessionId: string, type: string, payload: JsonValue) => {
        ordinal += 1;
        events.append({
          sessionId,
          source: "runtime:codex-local",
          type,
          payload,
          threadRef: null,
          turnRef: null,
          ts: ordinal,
          dedupeKey: "legacy:" + String(ordinal),
        });
      };
      const other = sessions.create({ id: "legacy-user-only", projectId, title: "u", state: "active" });
      const silent = sessions.create({ id: "legacy-silent", projectId, title: "s", state: "active" });
      append("legacy-session", "message.submitted", { content: [{ type: "text", text: "问题" }, { type: "local-image", attachmentId: "a.png" }] });
      append("legacy-session", "message.delta", { text: "答", itemId: "m" });
      append("legacy-session", "item.completed", { item: { type: "agentMessage", id: "m", text: "答案\n\n" + "长".repeat(700) } });
      append("legacy-session", "item.completed", { item: { type: "reasoning", id: "r", summary: [] } });
      // 异形旧数据：content 里混入非对象元素，迁移不能因此失败。
      append(other.id, "message.submitted", { content: ["裸字符串", { type: "text", text: "  最后一句  " }] });
      append(silent.id, "message.submitted", { content: [{ type: "skill", name: "x", path: "/x" }] });
      // 与运行时规则一致：非字符串正文、只有全角空格的消息都不算「一句话」。
      const odd = sessions.create({ id: "legacy-odd", projectId, title: "o", state: "active" });
      append(odd.id, "message.submitted", { content: [{ type: "text", text: "真正的最后一句" }, { type: "text", text: 42 }] });
      append(odd.id, "item.completed", { item: { type: "agentMessage", id: "m2", text: ["数组正文"] } });
      append(odd.id, "message.submitted", { content: [{ type: "text", text: "\u3000\u3000 \u00a0" }] });
      database
        .prepare(
          [
            "INSERT INTO v2_requirement_session_refs",
            "(session_id, remote_project_id, remote_requirement_id, requirement_version, material_path, manifest_sha256, created_at)",
            "VALUES ('legacy-session', @remoteProjectId, @remoteRequirementId, 1, '/tmp/m', @sha, 1)",
          ].join(" "),
        )
        .run({
          remoteProjectId: "11111111-1111-4111-8111-111111111111",
          remoteRequirementId: "22222222-2222-4222-8222-222222222222",
          sha: "a".repeat(64),
        });

      expect(runMigrations(database, undefined, () => 2).appliedVersions).toEqual([14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41]);

      const row = (id: string) =>
        database
          .prepare("SELECT last_message_role, last_message_text, last_message_seq FROM sessions WHERE id = @id")
          .get<{ last_message_role: string | null; last_message_text: string | null; last_message_seq: number | null }>({ id });
      const legacy = row("legacy-session")!;
      expect(legacy.last_message_role).toBe("assistant");
      expect(legacy.last_message_seq).toBe(3);
      // 库里只留原文前 600 字，超出补 … 作截断标记。
      expect(Array.from(legacy.last_message_text!)).toHaveLength(601);
      expect(legacy.last_message_text!.endsWith("…")).toBe(true);
      expect(row(other.id)).toMatchObject({ last_message_role: "user", last_message_text: "  最后一句  ", last_message_seq: 5 });
      expect(row(silent.id)).toEqual({ last_message_role: null, last_message_text: null, last_message_seq: null });
      expect(row(odd.id)).toEqual({ last_message_role: "user", last_message_text: "真正的最后一句", last_message_seq: 7 });

      // 读取时统一折叠空白并截到 120 字。
      const list = new SessionListService({
        list: new SessionListRepository(database),
        threads: new SessionThreadRepository(database),
        events,
        approvals: new ApprovalRepository(database),
      }).list({}, "zh-CN");
      const byId = new Map(list.items.map((item) => [item.id, item]));
      expect(byId.get("legacy-session")?.preview?.role).toBe("assistant");
      expect(byId.get("legacy-session")?.preview?.text.startsWith("答案 长长")).toBe(true);
      expect(Array.from(byId.get("legacy-session")!.preview!.text)).toHaveLength(121);
      expect(byId.get(other.id)?.preview).toEqual({ role: "user", text: "最后一句" });
      expect(byId.get(silent.id)?.preview).toBeNull();
      expect(byId.get("legacy-session")?.requirement).toEqual({
        remoteRequirementId: "22222222-2222-4222-8222-222222222222",
        number: null,
        title: null,
      });

      const index = database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_sessions_list_recent'")
        .get<{ name: string }>();
      expect(index?.name).toBe("idx_sessions_list_recent");

      // 迁移后新入账的事件按序号继续推进预览。
      new EventLedger(database, events, new ApprovalRepository(database), { publish: () => undefined }).append({
        sessionId: silent.id,
        sessionThreadId: null,
        event: {
          source: "suduo:api",
          type: "message.submitted",
          payload: { content: [{ type: "text", text: "新消息" }] },
          threadRef: null,
          turnRef: null,
          ts: 99,
          dedupeKey: "after-migration",
        },
      });
      expect(row(silent.id)).toMatchObject({ last_message_role: "user", last_message_text: "新消息" });
    } finally {
      database.close();
    }
  });
});

describe("028 外部条目（需求看板接入 Lark X4）", () => {
  it("v27 本机库升级：共享草稿重建后旧行原样保留；需求与外部条目恰好一个；新表与新列就位", () => {
    const { database } = upgradeFrom(27);
    try {
      database
        .prepare(
          [
            "INSERT INTO shared_drafts (id, kind, session_id, review_id, remote_requirement_id, agent_id, title, content_json, status, published_item_id, user_edited, created_at, updated_at)",
            "VALUES ('draft-1', 'handoff', 'legacy-session', NULL, 'req-1', 'codex', '交接', '{\"summary\":\"s\"}', 'published', 'item-1', 1, 10, 20)",
          ].join(" "),
        )
        .run();
      expect(runMigrations(database, undefined, () => 2).appliedVersions).toEqual([28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41]);
      const draft = database.prepare("SELECT * FROM shared_drafts WHERE id = 'draft-1'").get<Record<string, unknown>>();
      expect(draft).toMatchObject({
        id: "draft-1",
        kind: "handoff",
        session_id: "legacy-session",
        remote_requirement_id: "req-1",
        external_item_id: null,
        agent_id: "codex",
        title: "交接",
        status: "published",
        published_item_id: "item-1",
        user_edited: 1,
        created_at: 10,
        updated_at: 20,
      });
      // 挂外部条目的草稿：需求列为空、外部条目非空；两个都给或都不给是错的。
      const insert = (id: string, requirement: string | null, external: string | null) =>
        database
          .prepare(
            "INSERT INTO shared_drafts (id, kind, session_id, remote_requirement_id, external_item_id, title, content_json, status, created_at, updated_at) VALUES (@id, 'handoff', NULL, @requirement, @external, 't', '{}', 'draft', 1, 1)",
          )
          .run({ id, requirement, external });
      insert("draft-external", null, "item-ext-1");
      expect(() => insert("draft-both", "req-1", "item-ext-1")).toThrow();
      expect(() => insert("draft-none", null, null)).toThrow();
      const indexes = database.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'shared_drafts'").all<{ name: string }>().map((row) => row.name);
      expect(indexes).toEqual(expect.arrayContaining(["shared_drafts_session_idx", "shared_drafts_review_idx"]));

      const columns = (table: string) => database.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>().map((row) => row.name);
      expect(columns("room_task_sessions")).toContain("external_item_id");
      expect(columns("trial_groups")).toContain("external_item_id");
      expect(columns("v2_external_session_refs")).toEqual([
        "session_id",
        "remote_project_id",
        "external_item_id",
        "external_item_number",
        "title_snapshot",
        "site",
        "base_token",
        "table_id",
        "record_id",
        "created_at",
      ]);
      const external = new ExternalSessionRefRepository(database);
      external.create({
        sessionId: "legacy-session",
        remoteProjectId: "proj-1",
        externalItemId: "item-1",
        externalItemNumber: 12,
        titleSnapshot: " 注册流程简化 ",
        site: "lark",
        baseToken: "bascn1",
        tableId: "tbl1",
        recordId: "rec1",
        now: 5,
      });
      expect(external.getBySessionId("legacy-session")).toEqual({
        sessionId: "legacy-session",
        remoteProjectId: "proj-1",
        externalItemId: "item-1",
        externalItemNumber: 12,
        titleSnapshot: "注册流程简化",
        site: "lark",
        baseToken: "bascn1",
        tableId: "tbl1",
        recordId: "rec1",
        createdAt: 5,
      });
      expect(external.listByExternalItemId("item-1").map((ref) => ref.sessionId)).toEqual(["legacy-session"]);
    } finally {
      database.close();
    }
  });
});

describe("033–035 与 036–038 先后合并（两条分支各自发出去的本机库）", () => {
  it("已经跑过 036–038、没有 033–035 的本机库：升级时补上 033–035，原有数据与列都在", () => {
    const database = openBetterSqlite3Database(":memory:");
    try {
      const all = loadM1Migrations();
      runMigrations(database, all.filter((migration) => migration.version <= 32 || migration.version >= 36), () => 1);
      const project = new ProjectRepository(database).create({ name: "legacy", rootPath: "/tmp/legacy", rootPathKey: "/tmp/legacy" });
      database
        .prepare(
          "INSERT INTO sessions (id, project_id, title, state, created_at, updated_at, last_activity_at, version, work_mode, worker_agents_json) VALUES ('lead-session', @projectId, 'lead', 'active', 1, 1, 1, 1, 'lead', '[\"codex\"]')",
        )
        .run({ projectId: project.id });
      expect(runMigrations(database, all, () => 2).appliedVersions).toEqual([33, 34, 35]);
      expect(runMigrations(database, all, () => 3).appliedVersions).toEqual([]);
      const session = database.prepare("SELECT work_mode, worker_agents_json, opening_summary FROM sessions WHERE id = 'lead-session'").get<Record<string, unknown>>();
      expect(session).toEqual({ work_mode: "lead", worker_agents_json: '["codex"]', opening_summary: null });
      const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>().map((row) => row.name);
      expect(tables).toEqual(expect.arrayContaining(["project_memories", "project_memory_revisions", "project_memory_settings", "project_knowledge_settings", "delegation_records", "agent_profiles"]));
    } finally {
      database.close();
    }
  });
});

describe("039_room_session_shares 迁移（讨论与会话互通 S1b）", () => {
  it("从 038 升级到 039：建 room_session_shares 与 room_session_threads，外键级联删除与唯一键生效", () => {
    const database = openBetterSqlite3Database(":memory:");
    try {
      const all = loadM1Migrations();
      runMigrations(database, all.filter((migration) => migration.version <= 38), () => 1);
      const project = new ProjectRepository(database).create({ name: "p", rootPath: "/tmp/p", rootPathKey: "/tmp/p" });
      database
        .prepare(
          "INSERT INTO sessions (id, project_id, title, state, created_at, updated_at, last_activity_at, version) VALUES ('s-1', @projectId, 'main', 'active', 1, 1, 1, 1)",
        )
        .run({ projectId: project.id });
      const result = runMigrations(database, all.filter((migration) => migration.version <= 39), () => 2);
      expect(result.appliedVersions).toEqual([39]);
      expect(result.currentVersion).toBe(39);

      database
        .prepare(
          "INSERT INTO room_session_shares (id, session_id, room_id, remote_share_id, server_origin, listed, created_at, closed_at) VALUES ('k-1', 's-1', 'r-1', 'rs-1', 'https://cloud.test', 1, 10, NULL)",
        )
        .run();
      // 同一 (session_id, room_id, server_origin) 违反唯一键。
      expect(() =>
        database
          .prepare(
            "INSERT INTO room_session_shares (id, session_id, room_id, remote_share_id, server_origin, listed, created_at, closed_at) VALUES ('k-2', 's-1', 'r-1', 'rs-2', 'https://cloud.test', 1, 11, NULL)",
          )
          .run(),
      ).toThrow();

      database
        .prepare(
          "INSERT INTO room_session_threads (session_id, room_id, thread_root_id, last_seen_seq) VALUES ('s-1', 'r-1', 'm-1', 5)",
        )
        .run();

      // 会话删除时外键级联删掉两张表的记录。
      database.prepare("DELETE FROM sessions WHERE id = 's-1'").run();
      expect(database.prepare("SELECT COUNT(*) AS c FROM room_session_shares").get<{ c: number }>()?.c).toBe(0);
      expect(database.prepare("SELECT COUNT(*) AS c FROM room_session_threads").get<{ c: number }>()?.c).toBe(0);
    } finally {
      database.close();
    }
  });
});

describe("040_session_reads 迁移（进行中看板与会话完成提醒）", () => {
  it("从 039 升级到 040：建 session_reads，结果与手动未读的取值受约束", () => {
    const database = openBetterSqlite3Database(":memory:");
    try {
      const all = loadM1Migrations();
      runMigrations(database, all.filter((migration) => migration.version <= 39), () => 1);
      const result = runMigrations(database, all.filter((migration) => migration.version <= 40), () => 2);
      expect(result.appliedVersions).toEqual([40]);
      expect(result.currentVersion).toBe(40);

      database
        .prepare("INSERT INTO session_reads (session_id, finished_at, finish_outcome, finish_seq, seen_at, unread_forced, updated_at) VALUES ('s-1', 10, 'failed', 3, NULL, 0, 10)")
        .run();
      expect(() =>
        database.prepare("INSERT INTO session_reads (session_id, finish_outcome, updated_at) VALUES ('s-2', 'approval', 1)").run(),
      ).toThrow();
      expect(() =>
        database.prepare("INSERT INTO session_reads (session_id, unread_forced, updated_at) VALUES ('s-3', 2, 1)").run(),
      ).toThrow();
    } finally {
      database.close();
    }
  });
});

describe("041_session_mark_active 迁移（进行中看板状态手动管理）", () => {
  it("从 040 升级到 041：会话与需求组的 blocked 改成 active，备注与时间保留，新约束拒收 blocked", () => {
    const database = openBetterSqlite3Database(":memory:");
    try {
      const all = loadM1Migrations();
      runMigrations(database, all.filter((migration) => migration.version <= 40), () => 1);
      const insert = database.prepare(
        "INSERT INTO session_list_marks (kind, target_id, mark, marked_at, note, note_updated_at, done_cleared_at, updated_at) VALUES (@kind, @targetId, @mark, @markedAt, @note, @noteUpdatedAt, @doneClearedAt, @updatedAt)",
      );
      insert.run({ kind: "session", targetId: "s-blocked", mark: "blocked", markedAt: 100, note: "等接口", noteUpdatedAt: 110, doneClearedAt: null, updatedAt: 120 });
      insert.run({ kind: "requirement", targetId: "req-blocked", mark: "blocked", markedAt: 200, note: "需求备注", noteUpdatedAt: 210, doneClearedAt: null, updatedAt: 220 });
      insert.run({ kind: "external_item", targetId: "ext-blocked", mark: "blocked", markedAt: 300, note: null, noteUpdatedAt: null, doneClearedAt: null, updatedAt: 320 });
      insert.run({ kind: "session", targetId: "s-parked", mark: "parked", markedAt: 400, note: null, noteUpdatedAt: null, doneClearedAt: null, updatedAt: 420 });
      insert.run({ kind: "session", targetId: "s-done", mark: "done", markedAt: 500, note: null, noteUpdatedAt: null, doneClearedAt: null, updatedAt: 520 });
      insert.run({ kind: "session", targetId: "s-note-only", mark: null, markedAt: null, note: "纯备注", noteUpdatedAt: 610, doneClearedAt: 600, updatedAt: 620 });

      const result = runMigrations(database, all, () => 2);
      expect(result.appliedVersions).toEqual([41]);
      expect(result.currentVersion).toBe(41);
      expect(runMigrations(database, all, () => 3).appliedVersions).toEqual([]);

      const rows = database
        .prepare("SELECT kind, target_id, mark, marked_at, note, note_updated_at, done_cleared_at, updated_at FROM session_list_marks ORDER BY updated_at ASC")
        .all<Record<string, unknown>>();
      expect(rows).toEqual([
        { kind: "session", target_id: "s-blocked", mark: "active", marked_at: 100, note: "等接口", note_updated_at: 110, done_cleared_at: null, updated_at: 120 },
        { kind: "requirement", target_id: "req-blocked", mark: "active", marked_at: 200, note: "需求备注", note_updated_at: 210, done_cleared_at: null, updated_at: 220 },
        { kind: "external_item", target_id: "ext-blocked", mark: "active", marked_at: 300, note: null, note_updated_at: null, done_cleared_at: null, updated_at: 320 },
        { kind: "session", target_id: "s-parked", mark: "parked", marked_at: 400, note: null, note_updated_at: null, done_cleared_at: null, updated_at: 420 },
        { kind: "session", target_id: "s-done", mark: "done", marked_at: 500, note: null, note_updated_at: null, done_cleared_at: null, updated_at: 520 },
        { kind: "session", target_id: "s-note-only", mark: null, marked_at: null, note: "纯备注", note_updated_at: 610, done_cleared_at: 600, updated_at: 620 },
      ]);

      // 新约束：拒收 blocked，允许 active / parked / done / NULL。
      expect(() =>
        database
          .prepare("INSERT INTO session_list_marks (kind, target_id, mark, updated_at) VALUES ('session', 's-bad', 'blocked', 1)")
          .run(),
      ).toThrow();
      expect(() =>
        database
          .prepare("INSERT INTO session_list_marks (kind, target_id, mark, updated_at) VALUES ('session', 's-ok', 'active', 1)")
          .run(),
      ).not.toThrow();
    } finally {
      database.close();
    }
  });
});
