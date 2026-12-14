import type { ProjectJoinMethod, ProjectMemberDto, ProjectRole, UserSummaryDto } from "@suduo/cloud-contracts";
import { notFound } from "../application/errors.js";
import type { Database, QueryExecutor } from "./database.js";

interface MemberRow {
  user_id: string;
  login_name: string;
  display_name: string;
  role: ProjectRole;
  added_by_user: UserSummaryDto | null;
  join_method: ProjectJoinMethod;
  created_at: Date;
  updated_at: Date;
}

const MEMBER_SELECT = `
  SELECT
    pm.user_id,
    u.login_name,
    u.display_name,
    pm.role,
    CASE WHEN adder.id IS NULL THEN NULL
      ELSE json_build_object('id', adder.id, 'displayName', adder.display_name)
    END AS added_by_user,
    pm.join_method,
    pm.created_at,
    pm.updated_at
  FROM project_members pm
  JOIN users u ON u.id = pm.user_id
  LEFT JOIN users adder ON adder.id = pm.added_by
`;

/** 项目成员表（迁移 021）。写操作都在调用方的事务里，先 `lockProject` 再改（「至少一位管理员」按项目串行判断，需求 R3）。 */
export class ProjectMemberRepository {
  constructor(private readonly database: Database) {}

  /** 管理员在前，再按加入时间。 */
  async list(projectId: string): Promise<ProjectMemberDto[]> {
    const result = await this.database.query<MemberRow>(
      `${MEMBER_SELECT} WHERE pm.project_id = $1 ORDER BY (pm.role = 'admin') DESC, pm.created_at, u.display_name, pm.user_id`,
      [projectId],
    );
    return result.rows.map(mapMember);
  }

  async find(executor: QueryExecutor, projectId: string, userId: string): Promise<ProjectMemberDto | null> {
    const result = await executor.query<MemberRow>(`${MEMBER_SELECT} WHERE pm.project_id = $1 AND pm.user_id = $2`, [
      projectId,
      userId,
    ]);
    return result.rows[0] === undefined ? null : mapMember(result.rows[0]);
  }

  /**
   * 锁住项目行：同一项目的成员变动与邀请操作依次进行，「最后一位管理员」与「归档项目」的判断不会被并发绕过（需求 R3、R7）。
   * 用 FOR NO KEY UPDATE（同 external-item-repository 取号）：不挡新建需求、讨论等引用这个项目的外键锁。
   */
  async lockProject(executor: QueryExecutor, projectId: string): Promise<{ isArchived: boolean }> {
    const result = await executor.query<{ is_archived: boolean }>(
      "SELECT is_archived FROM projects WHERE id = $1 FOR NO KEY UPDATE",
      [projectId],
    );
    const row = result.rows[0];
    if (row === undefined) throw notFound("Project");
    return { isArchived: row.is_archived };
  }

  async adminCount(executor: QueryExecutor, projectId: string): Promise<number> {
    const result = await executor.query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM project_members WHERE project_id = $1 AND role = 'admin'",
      [projectId],
    );
    return result.rows[0]?.count ?? 0;
  }

  async findUser(executor: QueryExecutor, userId: string): Promise<UserSummaryDto | null> {
    const result = await executor.query<{ id: string; display_name: string }>("SELECT id, display_name FROM users WHERE id = $1", [userId]);
    const row = result.rows[0];
    return row === undefined ? null : { id: row.id, displayName: row.display_name };
  }

  async insert(
    executor: QueryExecutor,
    input: {
      projectId: string;
      userId: string;
      role: ProjectRole;
      addedBy: string | null;
      joinMethod?: ProjectJoinMethod;
      inviteLinkId?: string | null;
    },
  ): Promise<void> {
    await executor.query(
      "INSERT INTO project_members (project_id, user_id, role, added_by, join_method, invite_link_id) VALUES ($1, $2, $3, $4, $5, $6)",
      [
        input.projectId,
        input.userId,
        input.role,
        input.addedBy,
        input.joinMethod ?? "direct",
        input.inviteLinkId ?? null,
      ],
    );
  }

  async updateRole(executor: QueryExecutor, projectId: string, userId: string, role: ProjectRole): Promise<void> {
    await executor.query(
      "UPDATE project_members SET role = $3, updated_at = clock_timestamp() WHERE project_id = $1 AND user_id = $2",
      [projectId, userId, role],
    );
  }

  async delete(executor: QueryExecutor, projectId: string, userId: string): Promise<void> {
    await executor.query("DELETE FROM project_members WHERE project_id = $1 AND user_id = $2", [projectId, userId]);
  }
}

function mapMember(row: MemberRow): ProjectMemberDto {
  return {
    userId: row.user_id,
    loginName: row.login_name,
    displayName: row.display_name,
    role: row.role,
    addedBy: row.added_by_user,
    addedAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    joinMethod: row.join_method,
  };
}
