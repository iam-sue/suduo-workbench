import {
  REQUIREMENTS_V2_SCHEMAS,
  type AddProjectMemberRequest,
  type UpdateProjectMemberRequest,
} from "@suduo/cloud-contracts";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { MembershipChange } from "../../application/access/membership-directory.js";
import { admin, member } from "../../application/access/route-access.js";
import type { MemberChangeOutcome, ProjectMemberService } from "../../application/project-member-service.js";
import type { RoomsModule } from "../../application/rooms/module.js";
import { projectAccess } from "../access-guard.js";
import { actorId, idSchema } from "../http-helpers.js";

export interface ProjectMemberRouteDependencies {
  members: ProjectMemberService;
  /** 离开项目的级联要推房间事件；没注册房间时没有级联。 */
  rooms?: RoomsModule;
  /** 成员身份变了（已提交）：更新实时事件的成员集合并推 `project.members_changed`。 */
  membersChanged(projectId: string, userId: string, change: MembershipChange | null): void;
  /** 离开项目时取消了运维账号的分配（已提交）：推 `ops_accounts.changed`。 */
  opsAccountsChanged(projectId: string): void;
  /** 成为成员或离开项目时同步撤回了待接受站内邀请（已提交）：推带 userId 的 `project.invitations_changed`。 */
  invitationsChanged(projectId: string, userId: string): void;
}

/**
 * 项目成员（项目成员与角色 4.1，技术设计 4.2）：名单（成员）、添加 / 改角色（管理员）、移除（管理员）或退出（本人）。
 * 变动在事务提交后先推 `project.members_changed`（同时更新成员集合），再推运维账号的分配变动（`ops_accounts.changed`）
 * 与级联的房间事件（共享关闭、任务停止、系统消息）。
 */
export function registerProjectMemberRoutes(server: FastifyInstance, dependencies: ProjectMemberRouteDependencies): void {
  const { members, rooms, membersChanged, opsAccountsChanged, invitationsChanged } = dependencies;

  /**
   * 事务已提交之后的通知：项目 id 用守卫查到的、当事人用库里的（都是小写），与成员集合、事件里的 id 同形。
   * 级联的房间事件要再读库生成：出错只记日志（改动已经生效，客户端按序号补拉能看到），不把移除的结果变成 500。
   */
  const announce = async (log: FastifyBaseLogger, projectId: string, userId: string, outcome: MemberChangeOutcome<unknown>) => {
    if (outcome.changed) {
      // 先改成员集合：被移出的人收不到之后的房间事件（共享关闭等只推给仍在项目里的人）。
      membersChanged(projectId, userId, outcome.membership);
    }
    if (outcome.invitationRevoked) {
      invitationsChanged(projectId, userId);
    }
    if (!outcome.changed) return;
    if (outcome.opsUnassigned > 0) opsAccountsChanged(projectId);
    if (outcome.departure === null || rooms === undefined) return;
    try {
      rooms.realtime.publishAll(await rooms.shares.departureEvents(outcome.departure));
    } catch (error) {
      log.warn({ error, projectId, userId }, "member departure events could not be published");
    }
  };

  server.get<{ Params: { projectId: string } }>(
    "/v2/projects/:projectId/members",
    { config: member("project"), schema: { params: idSchema("projectId") } },
    async (request) => members.list(request.params.projectId),
  );

  // 已是成员时按改角色处理、回 200（合并，不报冲突）；新加入 201。
  server.post<{ Params: { projectId: string }; Body: AddProjectMemberRequest }>(
    "/v2/projects/:projectId/members",
    { config: admin("project"), schema: { params: idSchema("projectId"), body: REQUIREMENTS_V2_SCHEMAS.addProjectMember } },
    async (request, reply) => {
      const { projectId } = projectAccess(request);
      const outcome = await members.add(actorId(request), projectId, request.body);
      await announce(request.log, projectId, outcome.value.member.userId, outcome);
      return reply.code(outcome.value.created ? 201 : 200).send(outcome.value.member);
    },
  );

  server.patch<{ Params: { projectId: string; userId: string }; Body: UpdateProjectMemberRequest }>(
    "/v2/projects/:projectId/members/:userId",
    {
      config: admin("project"),
      schema: { params: REQUIREMENTS_V2_SCHEMAS.projectMemberParams, body: REQUIREMENTS_V2_SCHEMAS.updateProjectMember },
    },
    async (request) => {
      const { projectId } = projectAccess(request);
      const outcome = await members.updateRole(actorId(request), projectId, request.params.userId, request.body.role);
      await announce(request.log, projectId, outcome.value.userId, outcome);
      return outcome.value;
    },
  );

  // 移除别人要管理员（服务层判断，403）；`userId` 是自己时为退出，成员即可。
  server.delete<{ Params: { projectId: string; userId: string } }>(
    "/v2/projects/:projectId/members/:userId",
    { config: member("project"), schema: { params: REQUIREMENTS_V2_SCHEMAS.projectMemberParams } },
    async (request, reply) => {
      const { projectId, role } = projectAccess(request);
      const outcome = await members.remove(actorId(request), role, projectId, request.params.userId);
      await announce(request.log, projectId, outcome.membership?.userId ?? request.params.userId.toLowerCase(), outcome);
      return reply.code(204).send();
    },
  );
}
