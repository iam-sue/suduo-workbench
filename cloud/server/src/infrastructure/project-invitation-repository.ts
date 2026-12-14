import type {
  InviteLinkPreviewDto,
  MyInvitationDto,
  ProjectInvitationDto,
  ProjectInvitationStatus,
  ProjectInviteLinkDto,
  ProjectRole,
  UserSummaryDto,
} from "@suduo/cloud-contracts";
import type { Database, QueryExecutor } from "./database.js";

/** 库里的站内邀请行（服务层内部用，带项目归档状态与完整状态枚举）。 */
export interface InvitationRecord {
  id: string;
  projectId: string;
  projectArchived: boolean;
  invitee: UserSummaryDto & { loginName: string };
  role: ProjectRole;
  invitedBy: UserSummaryDto;
  status: ProjectInvitationStatus;
  createdAt: string;
  updatedAt: string;
}

/** 库里的邀请链接行（服务层内部用，带作废时间与项目归档状态）。 */
export interface InviteLinkRecord {
  id: string;
  projectId: string;
  projectName: string;
  projectArchived: boolean;
  code: string;
  createdBy: UserSummaryDto;
  createdAt: string;
  revokedAt: string | null;
}

interface InvitationRow {
  id: string;
  project_id: string;
  project_is_archived: boolean;
  invitee_user: UserSummaryDto & { loginName: string };
  role: ProjectRole;
  invited_by_user: UserSummaryDto;
  status: ProjectInvitationStatus;
  created_at: Date;
  updated_at: Date;
}

interface MyInvitationRow {
  id: string;
  project_id: string;
  project_name: string;
  role: ProjectRole;
  invited_by_user: UserSummaryDto;
  created_at: Date;
}

interface InviteLinkRow {
  id: string;
  project_id: string;
  project_name: string;
  project_is_archived: boolean;
  code: string;
  created_by_user: UserSummaryDto;
  created_at: Date;
  revoked_at: Date | null;
}

interface ActiveInviteLinkRow {
  id: string;
  project_id: string;
  code: string;
  created_by_user: UserSummaryDto;
  created_at: Date;
  joined_count: number;
}

interface InviteLinkPreviewRow {
  project_id: string;
  project_name: string;
  created_by_user: UserSummaryDto;
  already_member: boolean;
}

const INVITATION_SELECT = `
  SELECT
    pi.id,
    pi.project_id,
    p.is_archived AS project_is_archived,
    json_build_object('id', invitee.id, 'displayName', invitee.display_name, 'loginName', invitee.login_name) AS invitee_user,
    pi.role,
    json_build_object('id', inviter.id, 'displayName', inviter.display_name) AS invited_by_user,
    pi.status,
    pi.created_at,
    pi.updated_at
  FROM project_invitations pi
  JOIN projects p ON p.id = pi.project_id
  JOIN users invitee ON invitee.id = pi.invitee_id
  JOIN users inviter ON inviter.id = pi.invited_by
`;

const ACTIVE_LINK_SELECT = `
  SELECT
    pil.id,
    pil.project_id,
    pil.code,
    json_build_object('id', creator.id, 'displayName', creator.display_name) AS created_by_user,
    pil.created_at,
    (
      SELECT count(*)::integer
      FROM project_members pm
      WHERE pm.invite_link_id = pil.id
    ) AS joined_count
  FROM project_invite_links pil
  JOIN projects p ON p.id = pil.project_id
  JOIN users creator ON creator.id = pil.created_by
`;

/**
 * 项目站内邀请与邀请链接表（迁移 026）。
 * 写操作都在调用方的事务里，先通过 `ProjectMemberRepository.lockProject` 锁项目行再改。
 */
export class ProjectInvitationRepository {
  constructor(private readonly database: Database) {}

  /**
   * 管理员视角：待接受与已拒绝的邀请，按更新时间倒序（已接受的看成员名单，已撤回的不列）。
   * 同一被邀请人只取最新一条，免得「拒绝后再邀请」出现新旧两条并列。
   */
  async listByProject(projectId: string): Promise<ProjectInvitationDto[]> {
    const result = await this.database.query<InvitationRow>(
      `
        SELECT *
        FROM (
          SELECT DISTINCT ON (pi.invitee_id)
            pi.id,
            pi.project_id,
            p.is_archived AS project_is_archived,
            json_build_object('id', invitee.id, 'displayName', invitee.display_name, 'loginName', invitee.login_name) AS invitee_user,
            pi.role,
            json_build_object('id', inviter.id, 'displayName', inviter.display_name) AS invited_by_user,
            pi.status,
            pi.created_at,
            pi.updated_at
          FROM project_invitations pi
          JOIN projects p ON p.id = pi.project_id
          JOIN users invitee ON invitee.id = pi.invitee_id
          JOIN users inviter ON inviter.id = pi.invited_by
          WHERE pi.project_id = $1
          ORDER BY pi.invitee_id, pi.created_at DESC, pi.id DESC
        ) latest
        WHERE latest.status IN ('pending', 'declined')
        ORDER BY latest.updated_at DESC, latest.id DESC
      `,
      [projectId],
    );
    return result.rows.map(mapAdminInvitation);
  }

  /** 我收到的待接受邀请（已归档项目的不列）。 */
  async listPendingForUser(inviteeId: string): Promise<MyInvitationDto[]> {
    const result = await this.database.query<MyInvitationRow>(
      `
        SELECT
          pi.id,
          pi.project_id,
          p.name AS project_name,
          pi.role,
          json_build_object('id', inviter.id, 'displayName', inviter.display_name) AS invited_by_user,
          pi.created_at
        FROM project_invitations pi
        JOIN projects p ON p.id = pi.project_id
        JOIN users inviter ON inviter.id = pi.invited_by
        WHERE pi.invitee_id = $1
          AND pi.status = 'pending'
          AND p.is_archived = false
        ORDER BY pi.updated_at DESC, pi.id DESC
      `,
      [inviteeId],
    );
    return result.rows.map((row) => ({
      id: row.id,
      project: { id: row.project_id, name: row.project_name },
      role: row.role,
      invitedBy: row.invited_by_user,
      createdAt: row.created_at.toISOString(),
    }));
  }

  async findById(executor: QueryExecutor, invitationId: string): Promise<InvitationRecord | null> {
    const result = await executor.query<InvitationRow>(`${INVITATION_SELECT} WHERE pi.id = $1`, [invitationId]);
    return result.rows[0] === undefined ? null : mapInvitationRecord(result.rows[0]);
  }

  async findPendingByProjectAndInvitee(
    executor: QueryExecutor,
    projectId: string,
    inviteeId: string,
  ): Promise<InvitationRecord | null> {
    const result = await executor.query<InvitationRow>(
      `${INVITATION_SELECT} WHERE pi.project_id = $1 AND pi.invitee_id = $2 AND pi.status = 'pending'`,
      [projectId, inviteeId],
    );
    return result.rows[0] === undefined ? null : mapInvitationRecord(result.rows[0]);
  }

  async insertInvitation(
    executor: QueryExecutor,
    input: { id: string; projectId: string; inviteeId: string; role: ProjectRole; invitedBy: string },
  ): Promise<void> {
    await executor.query(
      `
        INSERT INTO project_invitations (id, project_id, invitee_id, role, invited_by, status)
        VALUES ($1, $2, $3, $4, $5, 'pending')
      `,
      [input.id, input.projectId, input.inviteeId, input.role, input.invitedBy],
    );
  }

  async mergePendingInvitation(
    executor: QueryExecutor,
    input: { id: string; role: ProjectRole; invitedBy: string },
  ): Promise<void> {
    await executor.query(
      `
        UPDATE project_invitations
        SET role = $2,
            invited_by = $3,
            updated_at = clock_timestamp()
        WHERE id = $1 AND status = 'pending'
      `,
      [input.id, input.role, input.invitedBy],
    );
  }

  async updateInvitationStatus(
    executor: QueryExecutor,
    input: { id: string; status: "accepted" | "declined" | "revoked" },
  ): Promise<void> {
    await executor.query(
      `
        UPDATE project_invitations
        SET status = $2,
            updated_at = clock_timestamp(),
            responded_at = clock_timestamp()
        WHERE id = $1
      `,
      [input.id, input.status],
    );
  }

  /** 管理员查看项目当前有效链接（已归档项目返回 null）。 */
  async findActiveLinkByProject(projectId: string): Promise<ProjectInviteLinkDto | null> {
    const result = await this.database.query<ActiveInviteLinkRow>(
      `${ACTIVE_LINK_SELECT} WHERE pil.project_id = $1 AND pil.revoked_at IS NULL AND p.is_archived = false`,
      [projectId],
    );
    return result.rows[0] === undefined ? null : mapActiveLink(result.rows[0]);
  }

  async findLinkDtoById(executor: QueryExecutor, linkId: string): Promise<ProjectInviteLinkDto | null> {
    const result = await executor.query<ActiveInviteLinkRow>(`${ACTIVE_LINK_SELECT} WHERE pil.id = $1`, [linkId]);
    return result.rows[0] === undefined ? null : mapActiveLink(result.rows[0]);
  }

  async findActiveLinkIdByProject(executor: QueryExecutor, projectId: string): Promise<string | null> {
    const result = await executor.query<{ id: string }>(
      "SELECT id FROM project_invite_links WHERE project_id = $1 AND revoked_at IS NULL",
      [projectId],
    );
    return result.rows[0]?.id ?? null;
  }

  async insertInviteLink(
    executor: QueryExecutor,
    input: { id: string; projectId: string; code: string; createdBy: string },
  ): Promise<void> {
    await executor.query(
      `
        INSERT INTO project_invite_links (id, project_id, code, created_by)
        VALUES ($1, $2, $3, $4)
      `,
      [input.id, input.projectId, input.code, input.createdBy],
    );
  }

  async revokeInviteLink(executor: QueryExecutor, input: { id: string; revokedBy: string }): Promise<void> {
    await executor.query(
      `
        UPDATE project_invite_links
        SET revoked_at = clock_timestamp(),
            revoked_by = $2
        WHERE id = $1 AND revoked_at IS NULL
      `,
      [input.id, input.revokedBy],
    );
  }

  async findLinkByCode(executor: QueryExecutor, code: string): Promise<InviteLinkRecord | null> {
    const result = await executor.query<InviteLinkRow>(
      `
        SELECT
          pil.id,
          pil.project_id,
          p.name AS project_name,
          p.is_archived AS project_is_archived,
          pil.code,
          json_build_object('id', creator.id, 'displayName', creator.display_name) AS created_by_user,
          pil.created_at,
          pil.revoked_at
        FROM project_invite_links pil
        JOIN projects p ON p.id = pil.project_id
        JOIN users creator ON creator.id = pil.created_by
        WHERE pil.code = $1
      `,
      [code],
    );
    const row = result.rows[0];
    if (row === undefined) return null;
    return {
      id: row.id,
      projectId: row.project_id,
      projectName: row.project_name,
      projectArchived: row.project_is_archived,
      code: row.code,
      createdBy: row.created_by_user,
      createdAt: row.created_at.toISOString(),
      revokedAt: row.revoked_at === null ? null : row.revoked_at.toISOString(),
    };
  }

  /** 加入前预览：仅有效且未归档项目。 */
  async findLinkPreviewByCode(code: string, viewerId: string): Promise<InviteLinkPreviewDto | null> {
    const result = await this.database.query<InviteLinkPreviewRow>(
      `
        SELECT
          pil.project_id,
          p.name AS project_name,
          json_build_object('id', creator.id, 'displayName', creator.display_name) AS created_by_user,
          EXISTS (
            SELECT 1 FROM project_members pm
            WHERE pm.project_id = pil.project_id AND pm.user_id = $2
          ) AS already_member
        FROM project_invite_links pil
        JOIN projects p ON p.id = pil.project_id
        JOIN users creator ON creator.id = pil.created_by
        WHERE pil.code = $1
          AND pil.revoked_at IS NULL
          AND p.is_archived = false
      `,
      [code, viewerId],
    );
    const row = result.rows[0];
    if (row === undefined) return null;
    return {
      project: { id: row.project_id, name: row.project_name },
      invitedBy: row.created_by_user,
      alreadyMember: row.already_member,
    };
  }

  /** 公开说明页 `/join/:code`：只取项目名与邀请人显示名，不碰项目内容。 */
  async findLinkLandingByCode(code: string): Promise<{ projectName: string; invitedByName: string } | null> {
    const result = await this.database.query<{ project_name: string; invited_by_name: string }>(
      `
        SELECT p.name AS project_name, creator.display_name AS invited_by_name
        FROM project_invite_links pil
        JOIN projects p ON p.id = pil.project_id
        JOIN users creator ON creator.id = pil.created_by
        WHERE pil.code = $1
          AND pil.revoked_at IS NULL
          AND p.is_archived = false
      `,
      [code],
    );
    const row = result.rows[0];
    if (row === undefined) return null;
    return { projectName: row.project_name, invitedByName: row.invited_by_name };
  }
}

function mapInvitationRecord(row: InvitationRow): InvitationRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    projectArchived: row.project_is_archived,
    invitee: row.invitee_user,
    role: row.role,
    invitedBy: row.invited_by_user,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function mapAdminInvitation(row: InvitationRow): ProjectInvitationDto {
  return {
    id: row.id,
    projectId: row.project_id,
    invitee: row.invitee_user,
    role: row.role,
    invitedBy: row.invited_by_user,
    status: row.status as ProjectInvitationDto["status"],
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function mapActiveLink(row: ActiveInviteLinkRow): ProjectInviteLinkDto {
  return {
    id: row.id,
    projectId: row.project_id,
    code: row.code,
    createdBy: row.created_by_user,
    createdAt: row.created_at.toISOString(),
    joinedCount: row.joined_count,
  };
}
