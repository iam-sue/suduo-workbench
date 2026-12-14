import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { runMigrations } from "../src/infrastructure/migration-runner.js";
import { ignoreTerminatedConnections } from "./pg-test-support.js";

const PG_CONFIG = {
  host: "127.0.0.1",
  port: 15_432,
  user: "suduo",
};
const MIGRATIONS_DIRECTORY = fileURLToPath(new URL("../migrations/", import.meta.url));
const VERSION_005 = "005_audit_project_id.sql";
const VERSION_006 = "006_requirement_number_assignee.sql";
const VERSION_007 = "007_audit_requirement_id.sql";
const VERSION_008 = "008_audit_created_at_clock_timestamp.sql";
const VERSION_009 = "009_requirement_reads.sql";
const VERSION_010 = "010_comment_created_at_clock_timestamp.sql";
const VERSION_011 = "011_rooms_and_shared_agents.sql";
const VERSION_012 = "012_i18n_structured_texts.sql";
const VERSION_013 = "013_agent_run_text_codes.sql";
const VERSION_014 = "014_requirement_priority.sql";
const VERSION_015 = "015_requirement_comment_files.sql";
const VERSION_016 = "016_agent_kinds.sql";
const VERSION_017 = "017_ai_collab.sql";
const VERSION_018 = "018_external_boards.sql";
const VERSION_019 = "019_external_item_targets.sql";
const VERSION_020 = "020_change_proposals.sql";
const VERSION_021 = "021_project_members.sql";
const VERSION_022 = "022_ops_accounts.sql";
const VERSION_023 = "023_project_playbook.sql";
const VERSION_024 = "024_session_shares.sql";
const VERSION_025 = "025_room_share_cards.sql";
const VERSION_026 = "026_project_invitations.sql";
const VERSION_027 = "027_account_security.sql";
const LATEST_VERSION = VERSION_027;
const LEGACY_MIGRATIONS = [
  "001_initial.sql",
  "002_attachments.sql",
  "003_requirement_status_in_refinement.sql",
  "004_requirement_artifact_versions.sql",
];
const ALL_MIGRATIONS = [
  ...LEGACY_MIGRATIONS,
  VERSION_005,
  VERSION_006,
  VERSION_007,
  VERSION_008,
  VERSION_009,
  VERSION_010,
  VERSION_011,
  VERSION_012,
  VERSION_013,
  VERSION_014,
  VERSION_015,
  VERSION_016,
  VERSION_017,
  VERSION_018,
  VERSION_019,
  VERSION_020,
  VERSION_021,
  VERSION_022,
  VERSION_023,
  VERSION_024,
  VERSION_025,
  VERSION_026,
  VERSION_027,
];

describe("迁移 005 审计项目归属", () => {
  it("全新库可完整应用全部迁移", async () => {
    await withTemporaryDatabase(async (pool) => {
      await expect(runMigrations(pool)).resolves.toBe(LATEST_VERSION);
      const applied = await appliedVersions(pool);
      expect(applied.map((migration) => migration.version)).toEqual(ALL_MIGRATIONS);
      await expect(pool.query(`
        SELECT 1
        FROM requirement_artifact_versions
        JOIN requirement_artifact_version_files ON false
        JOIN requirement_publish_operations ON false
      `)).resolves.toBeDefined();
    });
  });

  it("已应用 001 至 004 的库可增量应用 005 至 007，且既有 checksum 不漂移", async () => {
    const legacyDirectory = await legacyMigrationsDirectory(LEGACY_MIGRATIONS);
    try {
      await withTemporaryDatabase(async (pool) => {
        await expect(runMigrations(pool, legacyDirectory)).resolves.toBe(
          "004_requirement_artifact_versions.sql",
        );
        await expect(runMigrations(pool)).resolves.toBe(LATEST_VERSION);

        const applied = await appliedVersions(pool);
        expect(applied.map((migration) => migration.version)).toEqual(ALL_MIGRATIONS);
        for (const migration of applied) {
          expect(migration.checksum).toBe(await migrationChecksum(migration.version));
        }
      });
    } finally {
      await rm(legacyDirectory, { recursive: true, force: true });
    }
  });

  it("回填五种历史审计记录，并逐条与 join 推导的项目、需求一致", async () => {
    const legacyDirectory = await legacyMigrationsDirectory(LEGACY_MIGRATIONS);
    try {
      await withTemporaryDatabase(async (pool) => {
        await expect(runMigrations(pool, legacyDirectory)).resolves.toBe(
          "004_requirement_artifact_versions.sql",
        );
        const seeded = await seedHistoricalAudits(pool);

        await expect(runMigrations(pool)).resolves.toBe(LATEST_VERSION);

        const rows = await pool.query<{
          id: string;
          resource_type: string;
          project_id: string;
          expected_project_id: string;
        }>(
          `
            SELECT
              audit.id,
              audit.resource_type,
              audit.project_id,
              CASE audit.resource_type
                WHEN 'project' THEN audit.resource_id
                WHEN 'requirement' THEN requirement.project_id
                WHEN 'comment' THEN comment_requirement.project_id
                WHEN 'attachment' THEN attachment_requirement.project_id
                WHEN 'artifact_version' THEN artifact_requirement.project_id
              END AS expected_project_id
            FROM audit_logs AS audit
            LEFT JOIN requirements AS requirement
              ON audit.resource_type = 'requirement' AND audit.resource_id = requirement.id
            LEFT JOIN requirement_comments AS comment
              ON audit.resource_type = 'comment' AND audit.resource_id = comment.id
            LEFT JOIN requirements AS comment_requirement
              ON comment_requirement.id = comment.requirement_id
            LEFT JOIN attachments AS attachment
              ON audit.resource_type = 'attachment' AND audit.resource_id = attachment.id
            LEFT JOIN requirements AS attachment_requirement
              ON attachment_requirement.id = attachment.requirement_id
            LEFT JOIN requirement_artifact_versions AS artifact_version
              ON audit.resource_type = 'artifact_version' AND audit.resource_id = artifact_version.id
            LEFT JOIN requirements AS artifact_requirement
              ON artifact_requirement.id = artifact_version.requirement_id
            WHERE audit.id = ANY($1::uuid[])
            ORDER BY audit.resource_type ASC
          `,
          [seeded.auditIds],
        );

        expect(rows.rows).toHaveLength(5);
        expect(rows.rows.map((row) => row.resource_type)).toEqual([
          "artifact_version",
          "attachment",
          "comment",
          "project",
          "requirement",
        ]);
        for (const row of rows.rows) {
          expect(row.project_id).toBe(seeded.projectId);
          expect(row.project_id).toBe(row.expected_project_id);
        }
        await expect(pool.query(
          "SELECT to_regclass('audit_logs_project_created_cursor_idx') AS index_name",
        )).resolves.toMatchObject({
          rows: [{ index_name: "audit_logs_project_created_cursor_idx" }],
        });

        // 007：项目级审计 requirement_id 为空，其余四类回填为所属需求。
        const requirementScopes = await pool.query<{
          resource_type: string;
          requirement_id: string | null;
        }>(
          `
            SELECT resource_type, requirement_id
            FROM audit_logs
            WHERE id = ANY($1::uuid[])
            ORDER BY resource_type ASC
          `,
          [seeded.auditIds],
        );
        expect(requirementScopes.rows).toEqual([
          { resource_type: "artifact_version", requirement_id: seeded.requirementId },
          { resource_type: "attachment", requirement_id: seeded.requirementId },
          { resource_type: "comment", requirement_id: seeded.requirementId },
          { resource_type: "project", requirement_id: null },
          { resource_type: "requirement", requirement_id: seeded.requirementId },
        ]);
        await expect(pool.query(
          "SELECT to_regclass('audit_logs_requirement_created_cursor_idx') AS index_name",
        )).resolves.toMatchObject({
          rows: [{ index_name: "audit_logs_requirement_created_cursor_idx" }],
        });
      });
    } finally {
      await rm(legacyDirectory, { recursive: true, force: true });
    }
  });
});

describe("迁移 006 需求编号与负责人", () => {
  it("按项目、按 created_at, id 回填编号，并把下一个编号设为 max + 1", async () => {
    const legacyDirectory = await legacyMigrationsDirectory([...LEGACY_MIGRATIONS, VERSION_005]);
    try {
      await withTemporaryDatabase(async (pool) => {
        await expect(runMigrations(pool, legacyDirectory)).resolves.toBe(VERSION_005);
        const actorId = randomUUID();
        await pool.query(
          `
            INSERT INTO users (id, login_name, display_name, password_hash)
            VALUES ($1, 'numbering-user', 'Numbering User', 'test-password-hash')
          `,
          [actorId],
        );
        const projectA = await insertLegacyProject(pool, actorId, "项目甲");
        const projectB = await insertLegacyProject(pool, actorId, "项目乙");
        const emptyProject = await insertLegacyProject(pool, actorId, "空项目");
        // 同一时刻创建的两条按 id 升序决定先后。
        const tieLow = "00000000-0000-4000-8000-000000000001";
        const tieHigh = "ffffffff-ffff-4fff-bfff-ffffffffffff";
        const seeded = [
          { id: randomUUID(), projectId: projectA, createdAt: "2026-01-03T00:00:00.000Z" },
          { id: tieHigh, projectId: projectA, createdAt: "2026-01-01T00:00:00.000Z" },
          { id: tieLow, projectId: projectA, createdAt: "2026-01-01T00:00:00.000Z" },
          { id: randomUUID(), projectId: projectB, createdAt: "2026-01-02T00:00:00.000Z" },
        ];
        for (const requirement of seeded) {
          await pool.query(
            `
              INSERT INTO requirements (
                id, project_id, title, summary, status, created_by, updated_by, created_at, updated_at
              ) VALUES ($1, $2, '历史需求', '历史摘要', 'draft', $3, $3, $4, $4)
            `,
            [requirement.id, requirement.projectId, actorId, requirement.createdAt],
          );
        }

        await expect(runMigrations(pool)).resolves.toBe(LATEST_VERSION);

        const numbers = await pool.query<{ id: string; project_id: string; number: number }>(
          "SELECT id, project_id, number FROM requirements ORDER BY project_id, number",
        );
        const byId = new Map(numbers.rows.map((row) => [row.id, row.number]));
        expect(byId.get(tieLow)).toBe(1);
        expect(byId.get(tieHigh)).toBe(2);
        expect(byId.get(seeded[0]!.id)).toBe(3);
        expect(byId.get(seeded[3]!.id)).toBe(1);

        const counters = await pool.query<{ id: string; next_requirement_number: number }>(
          "SELECT id, next_requirement_number FROM projects",
        );
        expect(Object.fromEntries(
          counters.rows.map((row) => [row.id, row.next_requirement_number]),
        )).toEqual({ [projectA]: 4, [projectB]: 2, [emptyProject]: 1 });

        await expect(pool.query(
          `
            INSERT INTO requirements (
              id, project_id, number, title, summary, status, created_by, updated_by
            ) VALUES ($1, $2, 1, '重复编号', '', 'draft', $3, $3)
          `,
          [randomUUID(), projectA, actorId],
        )).rejects.toMatchObject({ constraint: "requirements_project_number_unique" });

        // 描述放宽为可空串；负责人列可写入已存在的用户。
        await expect(pool.query(
          `
            INSERT INTO requirements (
              id, project_id, number, title, summary, status, assignee_id, created_by, updated_by
            ) VALUES ($1, $2, 4, '空描述', '', 'draft', $3, $3, $3)
          `,
          [randomUUID(), projectA, actorId],
        )).resolves.toBeDefined();
        await expect(pool.query(
          "SELECT to_regclass('requirements_project_assignee_idx') AS index_name",
        )).resolves.toMatchObject({
          rows: [{ index_name: "requirements_project_assignee_idx" }],
        });
      });
    } finally {
      await rm(legacyDirectory, { recursive: true, force: true });
    }
  });
});

describe("迁移 014 需求优先级", () => {
  it("既有需求的优先级为 0（无），取值限 0..4，两条排序索引存在", async () => {
    const before014 = ALL_MIGRATIONS.slice(0, ALL_MIGRATIONS.indexOf(VERSION_014));
    const legacyDirectory = await legacyMigrationsDirectory(before014);
    try {
      await withTemporaryDatabase(async (pool) => {
        await expect(runMigrations(pool, legacyDirectory)).resolves.toBe(VERSION_013);
        const actorId = randomUUID();
        await pool.query(
          `
            INSERT INTO users (id, login_name, display_name, password_hash)
            VALUES ($1, 'priority-user', 'Priority User', 'test-password-hash')
          `,
          [actorId],
        );
        const projectId = await insertLegacyProject(pool, actorId, "项目");
        const requirementId = randomUUID();
        await pool.query(
          `
            INSERT INTO requirements (id, project_id, number, title, summary, status, created_by, updated_by)
            VALUES ($1, $2, 1, '历史需求', '', 'draft', $3, $3)
          `,
          [requirementId, projectId, actorId],
        );

        await expect(runMigrations(pool)).resolves.toBe(LATEST_VERSION);

        await expect(pool.query("SELECT priority FROM requirements WHERE id = $1", [requirementId]))
          .resolves.toMatchObject({ rows: [{ priority: 0 }] });
        await expect(pool.query("UPDATE requirements SET priority = 4 WHERE id = $1", [requirementId]))
          .resolves.toBeDefined();
        await expect(pool.query("UPDATE requirements SET priority = 5 WHERE id = $1", [requirementId]))
          .rejects.toMatchObject({ constraint: "requirements_priority_range" });
        for (const index of [
          "requirements_project_status_priority_cursor_idx",
          "requirements_project_priority_cursor_idx",
        ]) {
          await expect(pool.query("SELECT to_regclass($1) AS index_name", [index]))
            .resolves.toMatchObject({ rows: [{ index_name: index }] });
        }
      });
    } finally {
      await rm(legacyDirectory, { recursive: true, force: true });
    }
  });
});

describe("迁移 015 评论文件", () => {
  it("未发出的文件 comment_id 与 position 都为空，发出后两者都有；存储键唯一", async () => {
    await withTemporaryDatabase(async (pool) => {
      await expect(runMigrations(pool)).resolves.toBe(LATEST_VERSION);
      const actorId = randomUUID();
      await pool.query(
        "INSERT INTO users (id, login_name, display_name, password_hash) VALUES ($1, 'comment-file-user', 'U', 'hash')",
        [actorId],
      );
      const projectId = await insertLegacyProject(pool, actorId, "项目");
      const requirementId = randomUUID();
      await pool.query(
        "INSERT INTO requirements (id, project_id, number, title, summary, status, created_by, updated_by) VALUES ($1, $2, 1, 't', '', 'draft', $3, $3)",
        [requirementId, projectId, actorId],
      );
      const insert = (id: string, storageKey: string) =>
        pool.query(
          `INSERT INTO requirement_comment_files (id, requirement_id, file_name, content_type, size_bytes, sha256, storage_key, uploaded_by)
           VALUES ($1, $2, 'a.png', 'image/png', 1, $3, $4, $5)`,
          [id, requirementId, "0".repeat(64), storageKey, actorId],
        );
      const fileId = randomUUID();
      await insert(fileId, "objects/aa/one");
      await expect(insert(randomUUID(), "objects/aa/one")).rejects.toMatchObject({ code: "23505" });
      const commentId = randomUUID();
      await pool.query(
        "INSERT INTO requirement_comments (id, requirement_id, body, author_id) VALUES ($1, $2, 'x', $3)",
        [commentId, requirementId, actorId],
      );
      await expect(pool.query("UPDATE requirement_comment_files SET comment_id = $1 WHERE id = $2", [commentId, fileId]))
        .rejects.toMatchObject({ constraint: "requirement_comment_files_sent_pair" });
      await expect(
        pool.query("UPDATE requirement_comment_files SET comment_id = $1, position = 1 WHERE id = $2", [commentId, fileId]),
      ).resolves.toBeDefined();
    });
  });
});

describe("迁移 012 系统评论存类型与参数", () => {
  it("只回填挂在版本上、且正文逐字等于当时系统句式的评论", async () => {
    const legacyDirectory = await legacyMigrationsDirectory(
      // 停在 011：012 之后的迁移都还没执行。
      ALL_MIGRATIONS.slice(0, ALL_MIGRATIONS.indexOf(VERSION_012)),
    );
    try {
      await withTemporaryDatabase(async (pool) => {
        await expect(runMigrations(pool, legacyDirectory)).resolves.toBe(VERSION_011);
        const actorId = randomUUID();
        await pool.query(
          `
            INSERT INTO users (id, login_name, display_name, password_hash)
            VALUES ($1, 'publish-user', 'Publish User', 'test-password-hash')
          `,
          [actorId],
        );
        const projectId = await insertLegacyProject(pool, actorId, "发布评论项目");
        const requirementId = randomUUID();
        await pool.query(
          `
            INSERT INTO requirements (
              id, project_id, number, title, summary, status, created_by, updated_by
            ) VALUES ($1, $2, 1, '历史需求', '', 'draft', $3, $3)
          `,
          [requirementId, projectId, actorId],
        );
        const attachmentIds = [randomUUID(), randomUUID()];
        for (const attachmentId of attachmentIds) {
          await pool.query(
            `
              INSERT INTO attachments (
                id, requirement_id, storage_key, file_name, content_type,
                size_bytes, sha256, uploaded_by
              ) VALUES ($1, $2, $3, 'material.md', 'text/markdown', 7, $4, $5)
            `,
            [attachmentId, requirementId, `objects/${attachmentId.slice(0, 2)}/${attachmentId}`, "b".repeat(64), actorId],
          );
        }
        const insertVersion = async (versionNumber: number, files: number, body: string) => {
          const versionId = randomUUID();
          await pool.query(
            `
              INSERT INTO requirement_artifact_versions (id, requirement_id, version_number, published_by)
              VALUES ($1, $2, $3, $4)
            `,
            [versionId, requirementId, versionNumber, actorId],
          );
          for (const attachmentId of attachmentIds.slice(0, files)) {
            await pool.query(
              `
                INSERT INTO requirement_artifact_version_files (
                  id, version_id, attachment_id, file_name, size_bytes, sha256, storage_key
                ) VALUES ($1, $2, $3, 'material.md', 7, $4, $5)
              `,
              [randomUUID(), versionId, attachmentId, "b".repeat(64), `objects/${attachmentId}`],
            );
          }
          const commentId = randomUUID();
          await pool.query(
            `
              INSERT INTO requirement_comments (id, requirement_id, artifact_version_id, body, author_id)
              VALUES ($1, $2, $3, $4, $5)
            `,
            [commentId, requirementId, versionId, body, actorId],
          );
          return commentId;
        };
        const systemComment = await insertVersion(1, 1, "发布了产物 v1，含 1 个文件。");
        const userNote = await insertVersion(2, 2, "按评审意见改了第三节");
        const wrongCount = await insertVersion(3, 1, "发布了产物 v3，含 2 个文件。");
        const plainComment = randomUUID();
        await pool.query(
          `
            INSERT INTO requirement_comments (id, requirement_id, body, author_id)
            VALUES ($1, $2, '发布了产物 v1，含 1 个文件。', $3)
          `,
          [plainComment, requirementId, actorId],
        );

        await expect(runMigrations(pool)).resolves.toBe(LATEST_VERSION);

        const rows = await pool.query<{ id: string; system_kind: string | null; system_params: unknown }>(
          "SELECT id, system_kind, system_params FROM requirement_comments",
        );
        const byId = new Map(rows.rows.map((row) => [row.id, row]));
        expect(byId.get(systemComment)).toMatchObject({
          system_kind: "artifact_published",
          system_params: { versionNumber: 1, fileCount: 1 },
        });
        for (const id of [userNote, wrongCount, plainComment]) {
          expect(byId.get(id)).toMatchObject({ system_kind: null, system_params: null });
        }
      });
    } finally {
      await rm(legacyDirectory, { recursive: true, force: true });
    }
  });
});

describe("迁移 018 外部看板与外部条目", () => {
  it("既有项目的外部条目计数从 1 开始；既有审计不受新约束影响；外部条目按身份与短代号唯一", async () => {
    const legacyDirectory = await legacyMigrationsDirectory(ALL_MIGRATIONS.slice(0, ALL_MIGRATIONS.indexOf(VERSION_018)));
    try {
      await withTemporaryDatabase(async (pool) => {
        await expect(runMigrations(pool, legacyDirectory)).resolves.toBe(VERSION_017);
        const actorId = randomUUID();
        await pool.query(
          "INSERT INTO users (id, login_name, display_name, password_hash) VALUES ($1, 'external-user', 'External User', 'hash')",
          [actorId],
        );
        const projectId = await insertLegacyProject(pool, actorId, "既有项目");
        const requirementId = randomUUID();
        await pool.query(
          "INSERT INTO requirements (id, project_id, number, title, summary, status, created_by, updated_by) VALUES ($1, $2, 1, 't', '', 'draft', $3, $3)",
          [requirementId, projectId, actorId],
        );
        await pool.query("UPDATE projects SET next_requirement_number = 2 WHERE id = $1", [projectId]);
        const insertAudit = (resourceType: string, requirement: string | null) =>
          pool.query(
            `INSERT INTO audit_logs (id, actor_id, project_id, requirement_id, resource_type, resource_id, action)
             VALUES ($1, $2, $3, $4, $5, $6, 'x.y')`,
            [randomUUID(), actorId, projectId, requirement, resourceType, randomUUID()],
          );
        await insertAudit("project", null);
        await insertAudit("requirement", requirementId);
        await insertAudit("room", null);
        await insertAudit("ai_rules", null);

        await expect(runMigrations(pool)).resolves.toBe(LATEST_VERSION);

        await expect(pool.query("SELECT next_requirement_number, next_external_item_number FROM projects WHERE id = $1", [projectId]))
          .resolves.toMatchObject({ rows: [{ next_requirement_number: 2, next_external_item_number: 1 }] });
        await expect(pool.query("SELECT count(*)::int AS count FROM audit_logs WHERE external_item_id IS NULL"))
          .resolves.toMatchObject({ rows: [{ count: 4 }] });
        await expect(pool.query("UPDATE projects SET next_external_item_number = 0 WHERE id = $1", [projectId]))
          .rejects.toMatchObject({ constraint: "projects_next_external_item_number_positive" });
        const insertItem = (recordId: string, number: number) =>
          pool.query(
            `INSERT INTO external_items (id, project_id, source, site, base_token, table_id, record_id, url, title_snapshot, number, created_by)
             VALUES ($1, $2, 'lark', 'lark', 'bascn1', 'tbl1', $3, 'https://example.larksuite.com/base/bascn1', '', $4, $5)`,
            [randomUUID(), projectId, recordId, number, actorId],
          );
        await insertItem("rec1", 1);
        await expect(insertItem("rec1", 2)).rejects.toMatchObject({ constraint: "external_items_identity_unique" });
        await expect(insertItem("rec2", 1)).rejects.toMatchObject({ constraint: "external_items_project_number_unique" });
        await expect(
          pool.query(
            `INSERT INTO external_items (id, project_id, source, site, base_token, table_id, record_id, url, title_snapshot, number, created_by)
             VALUES ($1, $2, 'jira', 'lark', 'b', 't', 'r', 'https://x', '', 9, $3)`,
            [randomUUID(), projectId, actorId],
          ),
        ).rejects.toMatchObject({ constraint: "external_items_source_known" });
        await expect(pool.query("SELECT to_regclass('audit_logs_external_item_created_cursor_idx') AS index_name"))
          .resolves.toMatchObject({ rows: [{ index_name: "audit_logs_external_item_created_cursor_idx" }] });
      });
    } finally {
      await rm(legacyDirectory, { recursive: true, force: true });
    }
  });
});

describe("迁移 019 讨论、共享对象、协作记录挂外部条目", () => {
  it("既有房间、共享对象、协作记录、审计照常有效；新列为空；外部讨论与两种目标的形状约束、外部条目的合并唯一索引生效", async () => {
    const legacyDirectory = await legacyMigrationsDirectory(ALL_MIGRATIONS.slice(0, ALL_MIGRATIONS.indexOf(VERSION_019)));
    try {
      await withTemporaryDatabase(async (pool) => {
        await expect(runMigrations(pool, legacyDirectory)).resolves.toBe(VERSION_018);
        const actorId = randomUUID();
        await pool.query("INSERT INTO users (id, login_name, display_name, password_hash) VALUES ($1, 'targets-user', 'Targets User', 'hash')", [actorId]);
        const projectId = await insertLegacyProject(pool, actorId, "既有项目");
        const requirementId = randomUUID();
        await pool.query(
          "INSERT INTO requirements (id, project_id, number, title, summary, status, created_by, updated_by) VALUES ($1, $2, 1, 't', '', 'draft', $3, $3)",
          [requirementId, projectId, actorId],
        );
        const roomId = randomUUID();
        await pool.query("INSERT INTO rooms (id, project_id, requirement_id, kind, name, created_by) VALUES ($1, $2, $3, 'requirement', 'REQ-1 讨论', $4)", [
          roomId,
          projectId,
          requirementId,
          actorId,
        ]);
        await pool.query(
          `INSERT INTO requirement_shared_items (id, project_id, requirement_id, kind, title, content, size_bytes, published_by)
           VALUES ($1, $2, $3, 'handoff', 't', '{}'::jsonb, 2, $4)`,
          [randomUUID(), projectId, requirementId, actorId],
        );
        await pool.query(
          `INSERT INTO requirement_ai_activity (id, project_id, requirement_id, member_id, local_ref, agent_id, kind, status, occurred_at)
           VALUES ($1, $2, $3, $4, 's1', 'codex', 'session', 'opened', now())`,
          [randomUUID(), projectId, requirementId, actorId],
        );
        await pool.query(
          `INSERT INTO audit_logs (id, actor_id, project_id, requirement_id, resource_type, resource_id, action)
           VALUES ($1, $2, $3, $4, 'shared_item', $5, 'shared_item.published')`,
          [randomUUID(), actorId, projectId, requirementId, randomUUID()],
        );

        await expect(runMigrations(pool)).resolves.toBe(LATEST_VERSION);

        await expect(pool.query("SELECT kind, external_item_id FROM rooms WHERE id = $1", [roomId])).resolves.toMatchObject({
          rows: [{ kind: "requirement", external_item_id: null }],
        });
        await expect(pool.query("SELECT count(*)::int AS count FROM requirement_shared_items WHERE external_item_id IS NULL AND requirement_id IS NOT NULL")).resolves.toMatchObject({
          rows: [{ count: 1 }],
        });
        await expect(pool.query("SELECT context_code, context_params FROM agent_runs LIMIT 0")).resolves.toBeDefined();
        const itemId = randomUUID();
        await pool.query(
          `INSERT INTO external_items (id, project_id, source, site, base_token, table_id, record_id, url, title_snapshot, number, created_by)
           VALUES ($1, $2, 'lark', 'lark', 'bascn1', 'tbl1', 'rec1', 'https://example.larksuite.com/base/bascn1', '行', 1, $3)`,
          [itemId, projectId, actorId],
        );
        await pool.query("INSERT INTO rooms (id, project_id, external_item_id, kind, name, created_by) VALUES ($1, $2, $3, 'external', '行 讨论', $4)", [
          randomUUID(),
          projectId,
          itemId,
          actorId,
        ]);
        await expect(
          pool.query("INSERT INTO rooms (id, project_id, external_item_id, kind, name) VALUES ($1, $2, $3, 'external', NULL)", [randomUUID(), projectId, itemId]),
        ).rejects.toMatchObject({ constraint: "rooms_kind_shape" });
        const activity = (localRef: string, requirement: string | null, external: string | null) =>
          pool.query(
            `INSERT INTO requirement_ai_activity (id, project_id, requirement_id, external_item_id, member_id, local_ref, agent_id, kind, status, occurred_at)
             VALUES ($1, $2, $3, $4, $5, $6, 'codex', 'session', 'opened', now())`,
            [randomUUID(), projectId, requirement, external, actorId, localRef],
          );
        await activity("s1", null, itemId);
        await expect(activity("s1", null, itemId)).rejects.toMatchObject({ constraint: "requirement_ai_activity_external_local_ref_idx" });
        await expect(activity("s2", requirementId, itemId)).rejects.toMatchObject({ constraint: "requirement_ai_activity_single_target" });
        const sharedAudit = (requirement: string | null, external: string | null) =>
          pool.query(
            `INSERT INTO audit_logs (id, actor_id, project_id, requirement_id, external_item_id, resource_type, resource_id, action)
             VALUES ($1, $2, $3, $4, $5, 'shared_item', $6, 'shared_item.published')`,
            [randomUUID(), actorId, projectId, requirement, external, randomUUID()],
          );
        await sharedAudit(null, itemId);
        await expect(sharedAudit(null, null)).rejects.toMatchObject({ constraint: "audit_logs_requirement_scope" });
        await expect(
          pool.query(
            `INSERT INTO audit_logs (id, actor_id, project_id, requirement_id, external_item_id, resource_type, resource_id, action)
             VALUES ($1, $2, $3, NULL, $4, 'comment', $5, 'comment.created')`,
            [randomUUID(), actorId, projectId, itemId, randomUUID()],
          ),
        ).rejects.toMatchObject({ constraint: "audit_logs_requirement_scope" });
      });
    } finally {
      await rm(legacyDirectory, { recursive: true, force: true });
    }
  });
});

describe("迁移 020 讨论里的改动提案", () => {
  it("既有消息照常、系统字段为空；提案与决定的形状约束生效；改动提案的审计挂外部条目", async () => {
    const legacyDirectory = await legacyMigrationsDirectory(ALL_MIGRATIONS.slice(0, ALL_MIGRATIONS.indexOf(VERSION_020)));
    try {
      await withTemporaryDatabase(async (pool) => {
        await expect(runMigrations(pool, legacyDirectory)).resolves.toBe(VERSION_019);
        const actorId = randomUUID();
        await pool.query("INSERT INTO users (id, login_name, display_name, password_hash) VALUES ($1, 'proposal-user', 'Proposal User', 'hash')", [actorId]);
        const projectId = await insertLegacyProject(pool, actorId, "既有项目");
        const itemId = randomUUID();
        await pool.query(
          `INSERT INTO external_items (id, project_id, source, site, base_token, table_id, record_id, url, title_snapshot, number, created_by)
           VALUES ($1, $2, 'lark', 'lark', 'bascn1', 'tbl1', 'rec1', 'https://example.larksuite.com/base/bascn1', '行', 1, $3)`,
          [itemId, projectId, actorId],
        );
        const roomId = randomUUID();
        await pool.query("INSERT INTO rooms (id, project_id, external_item_id, kind, name, last_seq, created_by) VALUES ($1, $2, $3, 'external', '行 讨论', 1, $4)", [
          roomId,
          projectId,
          itemId,
          actorId,
        ]);
        const messageId = randomUUID();
        await pool.query("INSERT INTO room_messages (id, room_id, seq, author_kind, author_id, body) VALUES ($1, $2, 1, 'user', $3, '既有消息')", [messageId, roomId, actorId]);

        await expect(runMigrations(pool)).resolves.toBe(LATEST_VERSION);

        await expect(pool.query("SELECT system_kind, system_params FROM room_messages WHERE id = $1", [messageId])).resolves.toMatchObject({
          rows: [{ system_kind: null, system_params: null }],
        });
        const agentId = randomUUID();
        await pool.query("INSERT INTO agents (id, owner_id, kind, device_key, device_name) VALUES ($1, $2, 'codex', 'd1', 'Mac')", [agentId, actorId]);
        const runId = randomUUID();
        await pool.query(
          "INSERT INTO agent_runs (id, room_id, agent_id, trigger_message_id, thread_root_id, triggered_by, status) VALUES ($1, $2, $3, $4, $4, $5, 'running')",
          [runId, roomId, agentId, messageId, actorId],
        );
        const proposal = (operation: string, recordId: string | null) =>
          pool.query(
            `INSERT INTO room_change_proposals (id, room_id, run_id, external_item_id, proposed_by_agent_id, operation, record_id, payload, validated)
             VALUES ($1, $2, $3, $4, $5, $6, $7, '[]'::jsonb, false) RETURNING id`,
            [randomUUID(), roomId, runId, itemId, agentId, operation, recordId],
          );
        const created = await proposal("create", null);
        await proposal("delete", "rec1");
        await expect(proposal("create", "rec1")).rejects.toMatchObject({ constraint: "room_change_proposals_record_shape" });
        await expect(proposal("update", null)).rejects.toMatchObject({ constraint: "room_change_proposals_record_shape" });
        const proposalId = created.rows[0]!.id as string;
        await pool.query("INSERT INTO room_change_proposal_decisions (id, proposal_id, decision, decided_by) VALUES ($1, $2, 'applied', $3)", [randomUUID(), proposalId, actorId]);
        await pool.query("INSERT INTO room_change_proposal_decisions (id, proposal_id, decision, decided_by) VALUES ($1, $2, 'dismissed', $3)", [randomUUID(), proposalId, actorId]);
        await expect(
          pool.query("INSERT INTO room_change_proposal_decisions (id, proposal_id, decision, decided_by) VALUES ($1, $2, 'undone', $3)", [randomUUID(), proposalId, actorId]),
        ).rejects.toMatchObject({ constraint: "room_change_proposal_decisions_decision_fixed" });
        const proposalAudit = (external: string | null) =>
          pool.query(
            `INSERT INTO audit_logs (id, actor_id, project_id, requirement_id, external_item_id, resource_type, resource_id, action)
             VALUES ($1, $2, $3, NULL, $4, 'change_proposal', $5, 'change_proposal.created')`,
            [randomUUID(), actorId, projectId, external, proposalId],
          );
        await proposalAudit(itemId);
        await expect(proposalAudit(null)).rejects.toMatchObject({ constraint: "audit_logs_requirement_scope" });
      });
    } finally {
      await rm(legacyDirectory, { recursive: true, force: true });
    }
  });
});

describe("迁移 021 项目成员与角色", () => {
  it("回填：升级前已注册的所有用户都成为所有现有项目的成员，创建人是管理员；加入时间取项目建立与注册较晚的；之后新注册的不在任何项目里", async () => {
    const legacyDirectory = await legacyMigrationsDirectory(ALL_MIGRATIONS.slice(0, ALL_MIGRATIONS.indexOf(VERSION_021)));
    try {
      await withTemporaryDatabase(async (pool) => {
        await expect(runMigrations(pool, legacyDirectory)).resolves.toBe(VERSION_020);
        const users = [randomUUID(), randomUUID(), randomUUID()] as const;
        for (const [index, id] of users.entries()) {
          await pool.query(
            "INSERT INTO users (id, login_name, display_name, password_hash, created_at) VALUES ($1, $2, $3, 'hash', $4)",
            [id, `member-user-${String(index)}`, `成员 ${String(index)}`, `2026-0${String(index + 1)}-01T00:00:00Z`],
          );
        }
        const projectA = await insertLegacyProject(pool, users[0], "项目甲");
        const projectB = await insertLegacyProject(pool, users[1], "项目乙");
        await pool.query("UPDATE projects SET created_at = '2026-02-15T00:00:00Z' WHERE id = $1", [projectA]);

        await expect(runMigrations(pool)).resolves.toBe(LATEST_VERSION);

        const rows = await pool.query<{ project_id: string; user_id: string; role: string; added_by: string | null; created_at: Date }>(
          "SELECT project_id, user_id, role, added_by, created_at FROM project_members ORDER BY project_id, user_id",
        );
        expect(rows.rows).toHaveLength(6);
        const role = (projectId: string, userId: string) =>
          rows.rows.find((row) => row.project_id === projectId && row.user_id === userId)?.role;
        expect(role(projectA, users[0])).toBe("admin");
        expect(role(projectA, users[1])).toBe("member");
        expect(role(projectA, users[2])).toBe("member");
        expect(role(projectB, users[1])).toBe("admin");
        expect(role(projectB, users[0])).toBe("member");
        expect(rows.rows.every((row) => row.added_by === null)).toBe(true);
        // 项目甲 2 月 15 日建立：1 月注册的成员从项目建立算起，3 月注册的从注册算起。
        const joined = (userId: string) => rows.rows.find((row) => row.project_id === projectA && row.user_id === userId)?.created_at.toISOString();
        expect(joined(users[0])).toBe("2026-02-15T00:00:00.000Z");
        expect(joined(users[2])).toBe("2026-03-01T00:00:00.000Z");

        // 之后新注册的人默认不在任何项目里。
        const newcomer = randomUUID();
        await pool.query("INSERT INTO users (id, login_name, display_name, password_hash) VALUES ($1, 'newcomer', '新人', 'hash')", [newcomer]);
        await expect(pool.query("SELECT 1 FROM project_members WHERE user_id = $1", [newcomer])).resolves.toMatchObject({ rowCount: 0 });

        // 角色只收两档；一人在一个项目里只有一行。
        await expect(
          pool.query("INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, 'guest')", [projectA, newcomer]),
        ).rejects.toMatchObject({ constraint: "project_members_role_fixed" });
        await expect(
          pool.query("INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, 'member')", [projectA, users[1]]),
        ).rejects.toMatchObject({ constraint: "project_members_pkey" });

        // 成员变动的审计只属于项目。
        const memberAudit = (requirementId: string | null) =>
          pool.query(
            `INSERT INTO audit_logs (id, actor_id, project_id, requirement_id, resource_type, resource_id, action)
             VALUES ($1, $2, $3, $4, 'project_member', $5, 'project_member.added')`,
            [randomUUID(), users[0], projectA, requirementId, newcomer],
          );
        await memberAudit(null);
        const requirementId = randomUUID();
        await pool.query(
          "INSERT INTO requirements (id, project_id, number, title, summary, status, created_by, updated_by) VALUES ($1, $2, 1, '需求', '', 'draft', $3, $3)",
          [requirementId, projectA, users[0]],
        );
        await expect(memberAudit(requirementId)).rejects.toMatchObject({ constraint: "audit_logs_requirement_scope" });
      });
    } finally {
      await rm(legacyDirectory, { recursive: true, force: true });
    }
  });
});

describe("迁移 022 运维账号", () => {
  it("在 021 之上升级：建账号、分配、使用记录三张表；取值约束；审计资源类型加 ops_account（只属于项目）", async () => {
    const legacyDirectory = await legacyMigrationsDirectory(ALL_MIGRATIONS.slice(0, ALL_MIGRATIONS.indexOf(VERSION_022)));
    try {
      await withTemporaryDatabase(async (pool) => {
        await expect(runMigrations(pool, legacyDirectory)).resolves.toBe(VERSION_021);
        const userId = randomUUID();
        await pool.query("INSERT INTO users (id, login_name, display_name, password_hash) VALUES ($1, 'ops-user', '运维', 'hash')", [userId]);
        const projectId = await insertLegacyProject(pool, userId, "运维项目");

        await expect(runMigrations(pool)).resolves.toBe(LATEST_VERSION);

        const insertAccount = (kind: string, readOnly: boolean, extra: { environment?: string; deleted?: boolean } = {}) =>
          pool.query(
            `INSERT INTO ops_accounts (id, project_id, kind, name, environment, read_only, connection, secret_ciphertext, created_by, updated_by, deleted_at, deleted_by)
             VALUES ($1, $2, $3, '账号', $4, $5, '{"host":"h"}', $6, $7, $7, $8, $9)`,
            [
              randomUUID(), projectId, kind, extra.environment ?? "prod", readOnly,
              extra.deleted === true ? "v1.x" : null, userId,
              extra.deleted === true ? new Date() : null, extra.deleted === true ? userId : null,
            ],
          );
        await insertAccount("mysql", true);
        await expect(insertAccount("ssh", true)).rejects.toMatchObject({ constraint: "ops_accounts_read_only_kind" });
        await expect(insertAccount("redis", false)).rejects.toMatchObject({ constraint: "ops_accounts_kind_fixed" });
        await expect(insertAccount("mysql", false, { environment: "staging" })).rejects.toMatchObject({ constraint: "ops_accounts_environment_fixed" });
        // 已删除的账号不留凭据。
        await expect(insertAccount("mysql", false, { deleted: true })).rejects.toMatchObject({ constraint: "ops_accounts_deleted_secret_wiped" });

        const accountId = (await pool.query<{ id: string }>("SELECT id FROM ops_accounts LIMIT 1")).rows[0]!.id;
        const insertUsage = (status: string, finished: boolean, action = "execute") =>
          pool.query(
            `INSERT INTO ops_usage_records (id, project_id, account_id, user_id, action, status, finished_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [randomUUID(), projectId, accountId, userId, action, status, finished ? new Date() : null],
          );
        await insertUsage("started", false);
        await insertUsage("succeeded", true, "reveal");
        await expect(insertUsage("started", true)).rejects.toMatchObject({ constraint: "ops_usage_records_finished_shape" });
        await expect(insertUsage("succeeded", false)).rejects.toMatchObject({ constraint: "ops_usage_records_finished_shape" });
        await expect(insertUsage("started", false, "reveal")).rejects.toMatchObject({ constraint: "ops_usage_records_started_execute" });

        // 运维账号的审计只属于项目。
        const opsAudit = (requirementId: string | null) =>
          pool.query(
            `INSERT INTO audit_logs (id, actor_id, project_id, requirement_id, resource_type, resource_id, action)
             VALUES ($1, $2, $3, $4, 'ops_account', $5, 'ops_account.created')`,
            [randomUUID(), userId, projectId, requirementId, accountId],
          );
        await opsAudit(null);
        const requirementId = randomUUID();
        await pool.query(
          "INSERT INTO requirements (id, project_id, number, title, summary, status, created_by, updated_by) VALUES ($1, $2, 1, '需求', '', 'draft', $3, $3)",
          [requirementId, projectId, userId],
        );
        await expect(opsAudit(requirementId)).rejects.toMatchObject({ constraint: "audit_logs_requirement_scope" });
        // 成员变动的审计照旧可写（021 的约束没丢）。
        await pool.query(
          `INSERT INTO audit_logs (id, actor_id, project_id, requirement_id, resource_type, resource_id, action)
           VALUES ($1, $2, $3, NULL, 'project_member', $2, 'project_member.added')`,
          [randomUUID(), userId, projectId],
        );
      });
    } finally {
      await rm(legacyDirectory, { recursive: true, force: true });
    }
  });

  it("026 / 027 迁移：建邀请与链接表、回填现有成员 join_method=direct、users.token_version 默认 0、扩展审计约束", async () => {
    const legacyDirectory = await legacyMigrationsDirectory(ALL_MIGRATIONS.slice(0, ALL_MIGRATIONS.indexOf(VERSION_026)));
    try {
      await withTemporaryDatabase(async (pool) => {
        await expect(runMigrations(pool, legacyDirectory)).resolves.toBe(VERSION_025);
        const adminId = randomUUID();
        const inviteeId = randomUUID();
        const projectId = randomUUID();
        await pool.query(
          "INSERT INTO users (id, login_name, display_name, password_hash) VALUES ($1, 'm26-admin', 'Admin', 'h'), ($2, 'm26-invitee', 'Invitee', 'h')",
          [adminId, inviteeId],
        );
        await pool.query(
          "INSERT INTO projects (id, name, created_by, updated_by) VALUES ($1, '迁移 026 项目', $2, $2)",
          [projectId, adminId],
        );
        await pool.query(
          "INSERT INTO project_members (project_id, user_id, role, added_by) VALUES ($1, $2, 'admin', $2)",
          [projectId, adminId],
        );

        await expect(runMigrations(pool)).resolves.toBe(LATEST_VERSION);

        // 现有成员回填为 direct，invite_link_id 为空。
        const existing = await pool.query<{ join_method: string; invite_link_id: string | null }>(
          "SELECT join_method, invite_link_id FROM project_members WHERE project_id = $1 AND user_id = $2",
          [projectId, adminId],
        );
        expect(existing.rows).toEqual([{ join_method: "direct", invite_link_id: null }]);

        // 027：现有用户的令牌版本为 0（升级前签发、不带 tv 的令牌照常可用）。
        const tokenVersions = await pool.query<{ token_version: number }>(
          "SELECT token_version FROM users WHERE id = ANY($1::uuid[]) ORDER BY login_name",
          [[adminId, inviteeId]],
        );
        expect(tokenVersions.rows).toEqual([{ token_version: 0 }, { token_version: 0 }]);

        // 部分唯一索引：同一人同一项目最多一条 pending 邀请；已撤回后可再建。
        const inv1 = randomUUID();
        await pool.query(
          "INSERT INTO project_invitations (id, project_id, invitee_id, role, invited_by, status) VALUES ($1, $2, $3, 'member', $4, 'pending')",
          [inv1, projectId, inviteeId, adminId],
        );
        await expect(
          pool.query(
            "INSERT INTO project_invitations (id, project_id, invitee_id, role, invited_by, status) VALUES ($1, $2, $3, 'admin', $4, 'pending')",
            [randomUUID(), projectId, inviteeId, adminId],
          ),
        ).rejects.toMatchObject({ constraint: "project_invitations_pending_uq" });

        // 审计约束：project_invitation 与 project_invite_link 均要求 requirement_id、external_item_id 为空。
        const linkId = randomUUID();
        await pool.query(
          "INSERT INTO project_invite_links (id, project_id, code, created_by) VALUES ($1, $2, $3, $4)",
          [linkId, projectId, "a".repeat(43), adminId],
        );
        await pool.query(
          `INSERT INTO audit_logs (id, actor_id, project_id, requirement_id, external_item_id, resource_type, resource_id, action)
           VALUES ($1, $2, $3, NULL, NULL, 'project_invitation', $4, 'project_invitation.sent'),
                  ($5, $2, $3, NULL, NULL, 'project_invite_link', $6, 'project_invite_link.created')`,
          [randomUUID(), adminId, projectId, inv1, randomUUID(), linkId],
        );
        const requirementId = randomUUID();
        await pool.query(
          "INSERT INTO requirements (id, project_id, number, title, summary, status, created_by, updated_by) VALUES ($1, $2, 1, '需求', '', 'draft', $3, $3)",
          [requirementId, projectId, adminId],
        );
        await expect(
          pool.query(
            `INSERT INTO audit_logs (id, actor_id, project_id, requirement_id, resource_type, resource_id, action)
             VALUES ($1, $2, $3, $4, 'project_invitation', $5, 'project_invitation.sent')`,
            [randomUUID(), adminId, projectId, requirementId, inv1],
          ),
        ).rejects.toMatchObject({ constraint: "audit_logs_requirement_scope" });
      });
    } finally {
      await rm(legacyDirectory, { recursive: true, force: true });
    }
  });
});

async function legacyMigrationsDirectory(migrations: readonly string[]): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "suduo-migrations-legacy-"));
  await Promise.all(
    migrations.map((migration) => copyFile(
      join(MIGRATIONS_DIRECTORY, migration),
      join(directory, migration),
    )),
  );
  return directory;
}

async function insertLegacyProject(pool: Pool, actorId: string, name: string): Promise<string> {
  const projectId = randomUUID();
  await pool.query(
    `
      INSERT INTO projects (id, name, created_by, updated_by)
      VALUES ($1, $2, $3, $3)
    `,
    [projectId, name, actorId],
  );
  return projectId;
}

async function seedHistoricalAudits(pool: Pool): Promise<{
  auditIds: string[];
  projectId: string;
  requirementId: string;
}> {
  const actorId = randomUUID();
  const projectId = randomUUID();
  const requirementId = randomUUID();
  const commentId = randomUUID();
  const attachmentId = randomUUID();
  const artifactVersionId = randomUUID();
  const auditIds = Array.from({ length: 5 }, () => randomUUID());
  const sha256 = "a".repeat(64);

  await pool.query(
    `
      INSERT INTO users (id, login_name, display_name, password_hash)
      VALUES ($1, 'migration-user', 'Migration User', 'test-password-hash')
    `,
    [actorId],
  );
  await pool.query(
    `
      INSERT INTO projects (id, name, created_by, updated_by)
      VALUES ($1, '历史审计项目', $2, $2)
    `,
    [projectId, actorId],
  );
  await pool.query(
    `
      INSERT INTO requirements (
        id, project_id, title, summary, status, created_by, updated_by
      ) VALUES ($1, $2, '历史需求', '历史需求摘要', 'draft', $3, $3)
    `,
    [requirementId, projectId, actorId],
  );
  await pool.query(
    `
      INSERT INTO requirement_comments (id, requirement_id, body, author_id)
      VALUES ($1, $2, '历史评论', $3)
    `,
    [commentId, requirementId, actorId],
  );
  await pool.query(
    `
      INSERT INTO attachments (
        id, requirement_id, storage_key, file_name, content_type,
        size_bytes, sha256, uploaded_by
      ) VALUES ($1, $2, $3, 'history.txt', 'text/plain', 7, $4, $5)
    `,
    [attachmentId, requirementId, `objects/${attachmentId.slice(0, 2)}/${attachmentId}`, sha256, actorId],
  );
  await pool.query(
    `
      INSERT INTO requirement_artifact_versions (
        id, requirement_id, version_number, published_by
      ) VALUES ($1, $2, 1, $3)
    `,
    [artifactVersionId, requirementId, actorId],
  );
  const auditRows = [
    [auditIds[0], "project", projectId, "project.created"],
    [auditIds[1], "requirement", requirementId, "requirement.created"],
    [auditIds[2], "comment", commentId, "comment.created"],
    [auditIds[3], "attachment", attachmentId, "attachment.created"],
    [auditIds[4], "artifact_version", artifactVersionId, "artifact_version.published"],
  ];
  for (const [id, resourceType, resourceId, action] of auditRows) {
    await pool.query(
      `
        INSERT INTO audit_logs (
          id, actor_id, resource_type, resource_id, action, before_json, after_json
        ) VALUES ($1, $2, $3, $4, $5, NULL, NULL)
      `,
      [id, actorId, resourceType, resourceId, action],
    );
  }
  return { auditIds, projectId, requirementId };
}

async function withTemporaryDatabase(work: (pool: Pool) => Promise<void>): Promise<void> {
  const databaseName = `suduo_pr4_migration_${randomUUID().replaceAll("-", "")}`;
  const databaseIdentifier = quotedIdentifier(databaseName);
  const admin = new Client({ ...PG_CONFIG, database: "postgres" });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${databaseIdentifier}`);
  } finally {
    await admin.end();
  }

  const pool = ignoreTerminatedConnections(new Pool({ ...PG_CONFIG, database: databaseName }));
  try {
    await work(pool);
  } finally {
    await pool.end();
    const cleanup = new Client({ ...PG_CONFIG, database: "postgres" });
    await cleanup.connect();
    try {
      await cleanup.query(`DROP DATABASE ${databaseIdentifier} WITH (FORCE)`);
    } finally {
      await cleanup.end();
    }
  }
}

async function appliedVersions(pool: Pool): Promise<Array<{ version: string; checksum: string }>> {
  const result = await pool.query<{ version: string; checksum: string }>(
    "SELECT version, checksum FROM schema_migrations ORDER BY version ASC",
  );
  return result.rows;
}

async function migrationChecksum(version: string): Promise<string> {
  const content = await readFile(join(MIGRATIONS_DIRECTORY, version));
  return createHash("sha256").update(content).digest("hex");
}

function quotedIdentifier(value: string): string {
  if (!/^[a-z][a-z0-9_]{0,62}$/u.test(value)) {
    throw new Error("临时 PostgreSQL 数据库名无效");
  }
  return `"${value}"`;
}
