import type {
  AddProjectMemberRequest,
  ListProjectMembersResponse,
  ProjectMemberAuditAction,
  ProjectMemberAuditSnapshot,
  ProjectMemberDto,
  ProjectRole,
} from "@suduo/cloud-contracts";
import { insertAuditLog } from "../infrastructure/audit-log.js";
import type { Database, QueryExecutor } from "../infrastructure/database.js";
import type { ProjectMemberRepository } from "../infrastructure/project-member-repository.js";
import { ApplicationError, notFound } from "./errors.js";
import type { MembershipChange } from "./access/membership-directory.js";
import type { OpsDepartureCascade } from "./ops/ops-account-service.js";
import type { DepartureOutcome } from "./rooms/share-service.js";

/** 成员离开项目时的级联（房间模块提供；没注册房间时没有）。 */
export interface MemberDepartureCascade {
  closeForDepartedMember(client: QueryExecutor, input: { actorId: string; projectId: string; userId: string }): Promise<DepartureOutcome>;
}

/** 成员变动时对站内邀请的级联（成为成员或离开项目时，在同一事务里撤回其待接受的站内邀请）。 */
export interface MemberInvitationCascade {
  revokePendingInTransaction(
    client: QueryExecutor,
    input: { actorId: string; projectId: string; userId: string },
  ): Promise<boolean>;
}

/** 成员变动的结果：提交后要做的事（更新实时事件的成员集合、推 `project.members_changed`、推级联的房间事件与邀请变动）。 */
export interface MemberChangeOutcome<T> {
  value: T;
  /** 有实际变化（加入、改了角色、移除）。没变化时不推事件。 */
  changed: boolean;
  /** 成员身份的变化（加入 / 离开）；只改角色时为 null。 */
  membership: MembershipChange | null;
  /** 离开项目时级联改动的对象；其余为 null。 */
  departure: DepartureOutcome | null;
  /** 离开项目时取消了他几个运维账号的分配（>0 时推 `ops_accounts.changed`）；其余为 0。 */
  opsUnassigned: number;
  /** 本次事务里同步撤回了当事人的待接受站内邀请（为 true 时推带 userId 的 `project.invitations_changed`）。 */
  invitationRevoked: boolean;
}

export const PROJECT_ADMIN_REQUIRED_MESSAGE = "Only project admins can do this";

export function projectAdminRequired(): ApplicationError {
  return new ApplicationError(403, "PROJECT_ADMIN_REQUIRED", PROJECT_ADMIN_REQUIRED_MESSAGE);
}

/**
 * 项目成员（项目成员与角色 4.1 / 4.8，技术设计 4.2 / K9，ADR-0024）。
 * 角色与成员身份的判断（谁能调）在路由的访问声明里；这里只管名单本身、「至少一位管理员」（需求 R3）与离开项目的级联。
 * 一致性（ADR-0004）：重复加入按改角色合并、不报冲突；同一项目的变动按项目行依次进行，只为 R3 的判断不被并发绕过。
 */
export class ProjectMemberService {
  constructor(
    private readonly database: Database,
    private readonly members: ProjectMemberRepository,
    private readonly cascade: MemberDepartureCascade | null,
    private readonly ops: OpsDepartureCascade | null = null,
    private readonly invitations: MemberInvitationCascade | null = null,
  ) {}

  async list(projectId: string): Promise<ListProjectMembersResponse> {
    return { items: await this.members.list(projectId) };
  }

  /** 加入一位已注册的用户；已是成员时按改角色处理（合并，不报冲突）。`created` 区分 201 / 200。 */
  async add(
    actorId: string,
    projectId: string,
    request: AddProjectMemberRequest,
  ): Promise<MemberChangeOutcome<{ member: ProjectMemberDto; created: boolean }>> {
    return this.database.transaction(async (client) => {
      await this.members.lockProject(client, projectId);
      const user = await this.members.findUser(client, request.userId);
      if (user === null) throw notFound("User");
      const existing = await this.members.find(client, projectId, request.userId);
      if (existing !== null) {
        const changed = await this.changeRole(client, actorId, projectId, existing, request.role);
        const invitationRevoked =
          this.invitations === null
            ? false
            : await this.invitations.revokePendingInTransaction(client, { actorId, projectId, userId: user.id });
        const member = await this.requireMember(client, projectId, request.userId);
        return {
          value: { member, created: false },
          changed,
          membership: null,
          departure: null,
          opsUnassigned: 0,
          invitationRevoked,
        };
      }
      // 之后一律用库里的 id（小写）：成员集合、事件按它比较。
      await this.members.insert(client, { projectId, userId: user.id, role: request.role, addedBy: actorId, joinMethod: "direct" });
      await this.audit(client, actorId, projectId, user.id, "project_member.added", null, {
        userId: user.id,
        displayName: user.displayName,
        role: request.role,
        joinMethod: "direct",
      });
      // 直接添加成为成员时，在同一事务里关闭该人在此项目的待接受站内邀请，避免日后被移出后用旧邀请重入。
      const invitationRevoked =
        this.invitations === null
          ? false
          : await this.invitations.revokePendingInTransaction(client, { actorId, projectId, userId: user.id });
      const member = await this.requireMember(client, projectId, user.id);
      return {
        value: { member, created: true },
        changed: true,
        membership: { projectId, userId: user.id, member: true },
        departure: null,
        opsUnassigned: 0,
        invitationRevoked,
      };
    });
  }

  /** 改角色；把最后一位管理员降为成员 409。 */
  async updateRole(actorId: string, projectId: string, userId: string, role: ProjectRole): Promise<MemberChangeOutcome<ProjectMemberDto>> {
    return this.database.transaction(async (client) => {
      await this.members.lockProject(client, projectId);
      const existing = await this.members.find(client, projectId, userId);
      if (existing === null) throw notFound("Project member");
      const changed = await this.changeRole(client, actorId, projectId, existing, role);
      return {
        value: await this.requireMember(client, projectId, userId),
        changed,
        membership: null,
        departure: null,
        opsUnassigned: 0,
        invitationRevoked: false,
      };
    });
  }

  /**
   * 移除（管理员）或退出（自己）。最后一位管理员 409。级联（K9，同一事务）：关闭他在这个项目讨论里的共享、停掉相应任务、
   * 忽略与他有关的未处理共享申请、取消他在这个项目运维账号上的分配。`actorRole` 是请求人当下的角色（访问守卫查到的）。
   */
  async remove(
    actorId: string,
    actorRole: ProjectRole | null,
    projectId: string,
    userId: string,
  ): Promise<MemberChangeOutcome<null>> {
    // 路径里的 id 已由守卫规整成小写；这里再规整一次，「是不是自己」不因大小写判错。
    const target = userId.toLowerCase();
    const leaving = target === actorId.toLowerCase();
    if (!leaving && actorRole !== "admin") throw projectAdminRequired();
    return this.database.transaction(async (client) => {
      await this.members.lockProject(client, projectId);
      const existing = await this.members.find(client, projectId, target);
      if (existing === null) throw notFound("Project member");
      if (existing.role === "admin") await this.assertAnotherAdmin(client, projectId);
      await this.members.delete(client, projectId, target);
      await this.audit(
        client,
        actorId,
        projectId,
        target,
        leaving ? "project_member.left" : "project_member.removed",
        snapshot(existing, existing.role),
        null,
      );
      const departure = this.cascade === null ? null : await this.cascade.closeForDepartedMember(client, { actorId, projectId, userId: target });
      // 运维账号：他在本项目的分配一并取消（K9）。取消分配不等于收回：查看过的密码由管理员决定是否修改（需求 4.2，界面告知）。
      const opsUnassigned = this.ops === null ? 0 : await this.ops.unassignDepartedMember(client, { actorId, projectId, userId: target });
      // 离开项目时，一并撤回他在本项目残留的待接受站内邀请。
      const invitationRevoked =
        this.invitations === null
          ? false
          : await this.invitations.revokePendingInTransaction(client, { actorId, projectId, userId: target });
      return {
        value: null,
        changed: true,
        membership: { projectId, userId: target, member: false },
        departure,
        opsUnassigned,
        invitationRevoked,
      };
    });
  }

  private async changeRole(
    client: QueryExecutor,
    actorId: string,
    projectId: string,
    existing: ProjectMemberDto,
    role: ProjectRole,
  ): Promise<boolean> {
    if (existing.role === role) return false;
    if (existing.role === "admin") await this.assertAnotherAdmin(client, projectId);
    await this.members.updateRole(client, projectId, existing.userId, role);
    await this.audit(client, actorId, projectId, existing.userId, "project_member.role_changed", snapshot(existing, existing.role), snapshot(existing, role));
    return true;
  }

  /**
   * 至少一位管理员（需求 R3、ADR-0024 决策 5）：拿掉后项目无人能管成员与设置，没有系统管理员时人不能自己恢复，所以拒绝，
   * 并说明「先指定另一位管理员」。
   */
  private async assertAnotherAdmin(client: QueryExecutor, projectId: string): Promise<void> {
    if ((await this.members.adminCount(client, projectId)) <= 1) {
      throw new ApplicationError(409, "PROJECT_LAST_ADMIN", "A project needs at least one admin. Make someone else an admin first");
    }
  }

  private async requireMember(client: QueryExecutor, projectId: string, userId: string): Promise<ProjectMemberDto> {
    const member = await this.members.find(client, projectId, userId);
    if (member === null) throw notFound("Project member");
    return member;
  }

  private async audit(
    client: QueryExecutor,
    actorId: string,
    projectId: string,
    userId: string,
    action: ProjectMemberAuditAction,
    before: ProjectMemberAuditSnapshot | null,
    after: ProjectMemberAuditSnapshot | null,
  ): Promise<void> {
    await insertAuditLog(client, {
      actorId,
      projectId,
      requirementId: null,
      externalItemId: null,
      resourceType: "project_member",
      resourceId: userId,
      action,
      before: before === null ? null : { ...before },
      after: after === null ? null : { ...after },
    });
  }
}

function snapshot(member: ProjectMemberDto, role: ProjectRole): ProjectMemberAuditSnapshot {
  return { userId: member.userId, displayName: member.displayName, role };
}
