import { randomBytes, randomUUID } from "node:crypto";
import {
  INVITE_LINK_CODE_PATTERN,
  type AcceptInvitationResponse,
  type CreateProjectInvitationRequest,
  type CreateProjectInvitationResponse,
  type GetProjectInviteLinkResponse,
  type InviteLinkPreviewDto,
  type JoinByInviteLinkResponse,
  type ListMyInvitationsResponse,
  type ListProjectInvitationsResponse,
  type ProjectInvitationAuditAction,
  type ProjectInvitationAuditSnapshot,
  type ProjectInvitationDto,
  type ProjectInvitationStatus,
  type ProjectInviteLinkAuditSnapshot,
  type ProjectInviteLinkDto,
  type ProjectMemberAuditSnapshot,
  type ProjectMemberDto,
} from "@suduo/cloud-contracts";
import { insertAuditLog } from "../infrastructure/audit-log.js";
import type { Database, QueryExecutor } from "../infrastructure/database.js";
import type { InvitationRecord, ProjectInvitationRepository } from "../infrastructure/project-invitation-repository.js";
import type { ProjectMemberRepository } from "../infrastructure/project-member-repository.js";
import { ApplicationError, notFound } from "./errors.js";
import type { MemberChangeOutcome } from "./project-member-service.js";

const INVITE_LINK_CODE_REGEX = new RegExp(INVITE_LINK_CODE_PATTERN, "u");

/** 站内邀请发送结果：区分新建（201）/ 合并或已是成员（200），以及是否推 `project.invitations_changed`。 */
export interface SendInvitationOutcome {
  created: boolean;
  response: CreateProjectInvitationResponse;
  /** 发出或合并了邀请时的被邀请人 id（小写）；已是成员时不推事件，为 null。 */
  eventUserId: string | null;
}

/** 接受邀请的结果：复用 `MemberChangeOutcome`，另带项目 id 与被邀请人 id 供推 `project.invitations_changed`。 */
export interface AcceptInvitationOutcome {
  projectId: string;
  inviteeId: string;
  memberOutcome: MemberChangeOutcome<AcceptInvitationResponse>;
}

/** 通过链接加入的结果：复用 `MemberChangeOutcome`，若同时撤回了本人待接受的站内邀请则带上被邀请人 id。 */
export interface JoinByLinkOutcome {
  projectId: string;
  revokedInvitationUserId: string | null;
  memberOutcome: MemberChangeOutcome<JoinByInviteLinkResponse>;
}

export function invitationInvalid(): ApplicationError {
  return new ApplicationError(404, "INVITATION_INVALID", "This invitation is no longer valid");
}

export function inviteLinkInvalid(): ApplicationError {
  return new ApplicationError(404, "INVITE_LINK_INVALID", "This invite link is no longer valid");
}

/**
 * 项目邀请与邀请链接（需求 suduo-project-invitations-001，技术设计 T1–T4 / T8 / 第三节）。
 *
 * - 接受站内邀请、通过链接加入均在同一事务里先锁项目行（`lockProject`），再写 `project_members` 与 `project_member.added`
 *   审计（快照带 `joinMethod`），返回 `MemberChangeOutcome` 由路由层提交后走现有 `membersChanged`（R6、T1）。
 * - 重复邀请合并、已是成员直接告知，不报冲突（R5、T8、ADR-0004）。
 * - 已撤回 / 已拒绝 / 已接受的邀请、已作废的链接、已归档的项目均返回 404 专用错误码（R3、R7）。
 */
export class ProjectInvitationService {
  constructor(
    private readonly database: Database,
    private readonly invitations: ProjectInvitationRepository,
    private readonly members: ProjectMemberRepository,
  ) {}

  async listByProject(projectId: string): Promise<ListProjectInvitationsResponse> {
    return { items: await this.invitations.listByProject(projectId) };
  }

  async listMyInvitations(userId: string): Promise<ListMyInvitationsResponse> {
    return { items: await this.invitations.listPendingForUser(userId) };
  }

  /** 发站内邀请：已归档项目 409；已是成员 → 200 `{ alreadyMember: true, member }`；已有待接受 → 合并 200；新建 201。 */
  async send(
    actorId: string,
    projectId: string,
    request: CreateProjectInvitationRequest,
  ): Promise<SendInvitationOutcome> {
    return this.database.transaction(async (client) => {
      const { isArchived } = await this.members.lockProject(client, projectId);
      if (isArchived) {
        throw new ApplicationError(409, "PROJECT_ARCHIVED", "Can't send an invitation in an archived project");
      }
      const user = await this.members.findUser(client, request.userId);
      if (user === null) throw notFound("User");

      // 对方已是成员：不建邀请，直接告知（R5）。
      const existingMember = await this.members.find(client, projectId, user.id);
      if (existingMember !== null) {
        return {
          created: false,
          response: { alreadyMember: true, member: existingMember },
          eventUserId: null,
        };
      }

      // 已有待接受的邀请：合并（改角色、更新邀请人与时间），不报冲突（R5、T8）。
      const pending = await this.invitations.findPendingByProjectAndInvitee(client, projectId, user.id);
      if (pending !== null) {
        await this.invitations.mergePendingInvitation(client, {
          id: pending.id,
          role: request.role,
          invitedBy: actorId,
        });
        const updated = await this.requireInvitation(client, pending.id);
        await this.auditInvitation(
          client,
          actorId,
          projectId,
          updated.id,
          "project_invitation.sent",
          invitationSnapshot(pending, "pending"),
          invitationSnapshot(updated, "pending"),
        );
        return {
          created: false,
          response: { alreadyMember: false, invitation: toAdminDto(updated) },
          eventUserId: user.id,
        };
      }

      const id = randomUUID();
      await this.invitations.insertInvitation(client, {
        id,
        projectId,
        inviteeId: user.id,
        role: request.role,
        invitedBy: actorId,
      });
      const created = await this.requireInvitation(client, id);
      await this.auditInvitation(
        client,
        actorId,
        projectId,
        created.id,
        "project_invitation.sent",
        null,
        invitationSnapshot(created, "pending"),
      );
      return {
        created: true,
        response: { alreadyMember: false, invitation: toAdminDto(created) },
        eventUserId: user.id,
      };
    });
  }

  /** 撤回待接受邀请；不存在或不是待接受状态时照常成功（204，不写审计、不推事件）。 */
  async revoke(actorId: string, projectId: string, invitationId: string): Promise<{ inviteeId: string | null }> {
    return this.database.transaction(async (client) => {
      await this.members.lockProject(client, projectId);
      const existing = await this.invitations.findById(client, invitationId);
      if (existing === null || existing.projectId !== projectId || existing.status !== "pending") {
        return { inviteeId: null };
      }
      await this.invitations.updateInvitationStatus(client, { id: existing.id, status: "revoked" });
      await this.auditInvitation(
        client,
        actorId,
        projectId,
        existing.id,
        "project_invitation.revoked",
        invitationSnapshot(existing, "pending"),
        invitationSnapshot(existing, "revoked"),
      );
      return { inviteeId: existing.invitee.id };
    });
  }

  /**
   * 在调用方事务里（已锁项目行）撤回该用户在本项目的待接受站内邀请：
   * 任何方式成为成员（直接添加 / 链接加入）或离开项目时调用，避免旧的待接受邀请在被移出后重入甚至提权。
   */
  async revokePendingInTransaction(
    client: QueryExecutor,
    input: { actorId: string; projectId: string; userId: string },
  ): Promise<boolean> {
    const pending = await this.invitations.findPendingByProjectAndInvitee(
      client,
      input.projectId,
      input.userId.toLowerCase(),
    );
    if (pending === null) return false;
    await this.invitations.updateInvitationStatus(client, { id: pending.id, status: "revoked" });
    await this.auditInvitation(
      client,
      input.actorId,
      input.projectId,
      pending.id,
      "project_invitation.revoked",
      invitationSnapshot(pending, "pending"),
      invitationSnapshot(pending, "revoked"),
    );
    return true;
  }

  /**
   * 接受邀请：只认被邀请人本人；不存在 / 非本人 / 非待接受 / 项目已归档 → 404 `INVITATION_INVALID`。
   * 期间已被直接添加时标为已接受、角色不变（不改成员表、不推成员变动）。
   */
  async accept(actorId: string, invitationId: string): Promise<AcceptInvitationOutcome> {
    const actor = actorId.toLowerCase();
    return this.database.transaction(async (client) => {
      const initial = await this.invitations.findById(client, invitationId);
      if (initial === null || initial.invitee.id !== actor) throw invitationInvalid();
      await this.members.lockProject(client, initial.projectId);
      const current = await this.invitations.findById(client, invitationId);
      if (current === null || current.invitee.id !== actor || current.status !== "pending" || current.projectArchived) {
        throw invitationInvalid();
      }

      await this.invitations.updateInvitationStatus(client, { id: current.id, status: "accepted" });
      const existingMember = await this.members.find(client, current.projectId, actor);
      if (existingMember !== null) {
        return {
          projectId: current.projectId,
          inviteeId: actor,
          memberOutcome: {
            value: { member: existingMember },
            changed: false,
            membership: null,
            departure: null,
            opsUnassigned: 0,
            invitationRevoked: false,
          },
        };
      }

      await this.members.insert(client, {
        projectId: current.projectId,
        userId: actor,
        role: current.role,
        addedBy: current.invitedBy.id,
        joinMethod: "invitation",
        inviteLinkId: null,
      });
      const member = await this.requireMember(client, current.projectId, actor);
      await this.auditMemberAdded(client, actor, current.projectId, member, "invitation");
      return {
        projectId: current.projectId,
        inviteeId: actor,
        memberOutcome: {
          value: { member },
          changed: true,
          membership: { projectId: current.projectId, userId: member.userId, member: true },
          departure: null,
          opsUnassigned: 0,
          invitationRevoked: false,
        },
      };
    });
  }

  /** 拒绝邀请：判定与 accept 相同；成功记 `project_invitation.declined` 审计。 */
  async decline(actorId: string, invitationId: string): Promise<{ projectId: string; inviteeId: string }> {
    const actor = actorId.toLowerCase();
    return this.database.transaction(async (client) => {
      const initial = await this.invitations.findById(client, invitationId);
      if (initial === null || initial.invitee.id !== actor) throw invitationInvalid();
      await this.members.lockProject(client, initial.projectId);
      const current = await this.invitations.findById(client, invitationId);
      if (current === null || current.invitee.id !== actor || current.status !== "pending" || current.projectArchived) {
        throw invitationInvalid();
      }
      await this.invitations.updateInvitationStatus(client, { id: current.id, status: "declined" });
      await this.auditInvitation(
        client,
        actor,
        current.projectId,
        current.id,
        "project_invitation.declined",
        invitationSnapshot(current, "pending"),
        invitationSnapshot(current, "declined"),
      );
      return { projectId: current.projectId, inviteeId: actor };
    });
  }

  async getInviteLink(projectId: string): Promise<GetProjectInviteLinkResponse> {
    return { link: await this.invitations.findActiveLinkByProject(projectId) };
  }

  /** 生成邀请链接；已归档项目 409；已有有效链接时在同一事务里先作废再新建（重新生成）。链接码为 32 字节随机数 base64url 明文存库（T3）。 */
  async createInviteLink(actorId: string, projectId: string): Promise<ProjectInviteLinkDto> {
    return this.database.transaction(async (client) => {
      const { isArchived } = await this.members.lockProject(client, projectId);
      if (isArchived) {
        throw new ApplicationError(409, "PROJECT_ARCHIVED", "Can't create an invite link in an archived project");
      }
      const existingId = await this.invitations.findActiveLinkIdByProject(client, projectId);
      if (existingId !== null) {
        await this.invitations.revokeInviteLink(client, { id: existingId, revokedBy: actorId });
        await this.auditLink(client, actorId, projectId, existingId, "project_invite_link.revoked", { linkId: existingId }, null);
      }
      const id = randomUUID();
      const code = randomBytes(32).toString("base64url");
      await this.invitations.insertInviteLink(client, { id, projectId, code, createdBy: actorId });
      await this.auditLink(client, actorId, projectId, id, "project_invite_link.created", null, { linkId: id });
      const created = await this.invitations.findLinkDtoById(client, id);
      if (created === null) throw notFound("Invite link");
      return created;
    });
  }

  /** 作废当前有效链接；没有有效链接时 204 照常（不写审计、不推事件）。 */
  async revokeInviteLink(actorId: string, projectId: string): Promise<{ revoked: boolean }> {
    return this.database.transaction(async (client) => {
      await this.members.lockProject(client, projectId);
      const existingId = await this.invitations.findActiveLinkIdByProject(client, projectId);
      if (existingId === null) return { revoked: false };
      await this.invitations.revokeInviteLink(client, { id: existingId, revokedBy: actorId });
      await this.auditLink(client, actorId, projectId, existingId, "project_invite_link.revoked", { linkId: existingId }, null);
      return { revoked: true };
    });
  }

  async previewInviteLink(viewerId: string, code: string): Promise<InviteLinkPreviewDto> {
    const preview = await this.invitations.findLinkPreviewByCode(code, viewerId.toLowerCase());
    if (preview === null) throw inviteLinkInvalid();
    return preview;
  }

  /** 公开说明页 `/join/:code`：非法格式直接当无效，不查库。 */
  async getPublicLanding(code: string): Promise<{ projectName: string; invitedByName: string } | null> {
    if (!INVITE_LINK_CODE_REGEX.test(code)) return null;
    return this.invitations.findLinkLandingByCode(code);
  }

  /** 通过邀请链接加入：一律以 member 加入（R4）；已是成员时不改角色、回 `joined: false`。 */
  async joinByInviteLink(actorId: string, code: string): Promise<JoinByLinkOutcome> {
    const actor = actorId.toLowerCase();
    return this.database.transaction(async (client) => {
      const initial = await this.invitations.findLinkByCode(client, code);
      if (initial === null) throw inviteLinkInvalid();
      await this.members.lockProject(client, initial.projectId);
      const current = await this.invitations.findLinkByCode(client, code);
      if (current === null || current.revokedAt !== null || current.projectArchived) {
        throw inviteLinkInvalid();
      }
      const existingMember = await this.members.find(client, current.projectId, actor);
      if (existingMember !== null) {
        const invitationRevoked = await this.revokePendingInTransaction(client, {
          actorId: actor,
          projectId: current.projectId,
          userId: actor,
        });
        return {
          projectId: current.projectId,
          revokedInvitationUserId: invitationRevoked ? actor : null,
          memberOutcome: {
            value: { joined: false, member: existingMember },
            changed: false,
            membership: null,
            departure: null,
            opsUnassigned: 0,
            invitationRevoked,
          },
        };
      }
      await this.members.insert(client, {
        projectId: current.projectId,
        userId: actor,
        role: "member",
        addedBy: current.createdBy.id,
        joinMethod: "link",
        inviteLinkId: current.id,
      });
      const member = await this.requireMember(client, current.projectId, actor);
      await this.auditMemberAdded(client, actor, current.projectId, member, "link");
      // 通过链接成为成员时，同步撤回本人在该项目的待接受站内邀请，避免日后被移出后靠旧邀请重入。
      const invitationRevoked = await this.revokePendingInTransaction(client, {
        actorId: actor,
        projectId: current.projectId,
        userId: actor,
      });
      return {
        projectId: current.projectId,
        revokedInvitationUserId: invitationRevoked ? actor : null,
        memberOutcome: {
          value: { joined: true, member },
          changed: true,
          membership: { projectId: current.projectId, userId: member.userId, member: true },
          departure: null,
          opsUnassigned: 0,
          invitationRevoked,
        },
      };
    });
  }

  private async requireInvitation(client: QueryExecutor, invitationId: string): Promise<InvitationRecord> {
    const record = await this.invitations.findById(client, invitationId);
    if (record === null) throw invitationInvalid();
    return record;
  }

  private async requireMember(client: QueryExecutor, projectId: string, userId: string): Promise<ProjectMemberDto> {
    const member = await this.members.find(client, projectId, userId);
    if (member === null) throw notFound("Project member");
    return member;
  }

  private async auditInvitation(
    client: QueryExecutor,
    actorId: string,
    projectId: string,
    invitationId: string,
    action: Extract<ProjectInvitationAuditAction, `project_invitation.${string}`>,
    before: ProjectInvitationAuditSnapshot | null,
    after: ProjectInvitationAuditSnapshot | null,
  ): Promise<void> {
    await insertAuditLog(client, {
      actorId,
      projectId,
      requirementId: null,
      externalItemId: null,
      resourceType: "project_invitation",
      resourceId: invitationId,
      action,
      before: before === null ? null : { ...before },
      after: after === null ? null : { ...after },
    });
  }

  private async auditLink(
    client: QueryExecutor,
    actorId: string,
    projectId: string,
    linkId: string,
    action: Extract<ProjectInvitationAuditAction, `project_invite_link.${string}`>,
    before: ProjectInviteLinkAuditSnapshot | null,
    after: ProjectInviteLinkAuditSnapshot | null,
  ): Promise<void> {
    await insertAuditLog(client, {
      actorId,
      projectId,
      requirementId: null,
      externalItemId: null,
      resourceType: "project_invite_link",
      resourceId: linkId,
      action,
      before: before === null ? null : { ...before },
      after: after === null ? null : { ...after },
    });
  }

  private async auditMemberAdded(
    client: QueryExecutor,
    actorId: string,
    projectId: string,
    member: ProjectMemberDto,
    joinMethod: "invitation" | "link",
  ): Promise<void> {
    const after: ProjectMemberAuditSnapshot = {
      userId: member.userId,
      displayName: member.displayName,
      role: member.role,
      joinMethod,
    };
    await insertAuditLog(client, {
      actorId,
      projectId,
      requirementId: null,
      externalItemId: null,
      resourceType: "project_member",
      resourceId: member.userId,
      action: "project_member.added",
      before: null,
      after: { ...after },
    });
  }
}

function invitationSnapshot(
  record: InvitationRecord,
  status: ProjectInvitationStatus,
): ProjectInvitationAuditSnapshot {
  return {
    inviteeId: record.invitee.id,
    inviteeDisplayName: record.invitee.displayName,
    role: record.role,
    status,
  };
}

function toAdminDto(record: InvitationRecord): ProjectInvitationDto {
  return {
    id: record.id,
    projectId: record.projectId,
    invitee: record.invitee,
    role: record.role,
    invitedBy: record.invitedBy,
    status: record.status as ProjectInvitationDto["status"],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}
