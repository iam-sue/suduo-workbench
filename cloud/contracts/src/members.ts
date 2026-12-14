import type { UserSummaryDto } from "./auth.js";
import type { ProjectJoinMethod } from "./invitations.js";
import type { ProjectRole } from "./projects.js";

/**
 * 项目成员（项目成员与角色，需求 4.1 / 4.8，技术设计 4.2，ADR-0024）。
 * 名单所有成员可见；管理员添加、改角色、移除；任何人可以退出。最后一位管理员不能退出、降级或被移除（409 `PROJECT_LAST_ADMIN`）。
 * 非成员访问一律按「项目不存在」回应（404），不暴露项目是否存在。
 */
export interface ProjectMemberDto {
  userId: string;
  loginName: string;
  displayName: string;
  role: ProjectRole;
  /** 由谁加入；升级时回填进来的（升级前已注册的人）为 null。 */
  addedBy: UserSummaryDto | null;
  /** 加入时间。 */
  addedAt: string;
  /** 角色最后一次改动的时间（没改过等于加入时间）。 */
  updatedAt: string;
  /**
   * 加入方式（项目邀请）：直接添加 / 接受站内邀请（`addedBy` 为邀请人）/ 通过邀请链接（`addedBy` 为链接生成人）。
   * 较早的云端不返回这一项（按 `direct` 处理）。
   */
  joinMethod?: ProjectJoinMethod;
}

/** `GET /v2/projects/:projectId/members`：按角色（管理员在前）、加入时间排序。 */
export interface ListProjectMembersResponse {
  items: ProjectMemberDto[];
}

/**
 * `POST /v2/projects/:projectId/members`（管理员）：加入一位已注册的用户。已是成员时按「改角色」处理、回 200（不报冲突，
 * ADR-0004）；新加入回 201。用户不存在 404。
 */
export interface AddProjectMemberRequest {
  userId: string;
  role: ProjectRole;
}

/** `PATCH /v2/projects/:projectId/members/:userId`（管理员）：改角色。把最后一位管理员降为成员 409。 */
export interface UpdateProjectMemberRequest {
  role: ProjectRole;
}

/*
 * `DELETE /v2/projects/:projectId/members/:userId`：`userId` 是自己时为退出（成员即可），否则要管理员。成功回 204。
 * 最后一位管理员 409。移出后级联（技术设计 K9）：他在这个项目讨论里共享的 Agent 停止共享（排队中的任务停止、执行中的请求停止，
 * 讨论里留一条系统消息），与他有关的未处理共享申请忽略。
 */

/**
 * 成员变动的活动记录（`audit_logs`，resource_type = project_member，resource_id = 当事人的用户 id）：
 * before / after 为 `ProjectMemberAuditSnapshot`（加入时 before 为 null，移除 / 退出时 after 为 null）。
 * 同 `ROOM_AUDIT_ACTIONS`，暂不并入 `AUDIT_ACTIONS`（前端穷举文案表）：`GET /v2/audit` 只在
 * `resourceType=project_member` 时返回它们（见 `PROJECT_MEMBER_AUDIT_ACTIONS`）。
 */
export interface ProjectMemberAuditSnapshot {
  userId: string;
  displayName: string;
  role: ProjectRole;
  /** 加入时记（`project_member.added` 的 after）：加入方式；较早的记录没有。 */
  joinMethod?: ProjectJoinMethod;
}
