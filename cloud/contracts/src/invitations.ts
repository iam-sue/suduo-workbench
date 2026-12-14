import type { UserSummaryDto } from "./auth.js";
import type { ProjectMemberDto } from "./members.js";
import type { ProjectRole } from "./projects.js";

/**
 * 项目邀请（需求「项目邀请与公网开放基本防护」4.1 / 4.2，技术设计三）。
 * 站内邀请：管理员邀请一位已注册的用户，对方接受才成为成员；邀请链接：拿到链接的人都能以「成员」加入，直到管理员作废。
 * 接受前不是成员，看不到项目里任何内容（R2）。已撤回 / 已拒绝的邀请、已作废的链接、已归档项目的邀请不能用来加入（R3、R7）。
 */

/** 站内邀请的状态。已撤回的不出现在任何列表里。 */
export const PROJECT_INVITATION_STATUSES = ["pending", "accepted", "declined", "revoked"] as const;
export type ProjectInvitationStatus = (typeof PROJECT_INVITATION_STATUSES)[number];

/** 成员的加入方式：直接添加 / 接受站内邀请 / 通过邀请链接。 */
export const PROJECT_JOIN_METHODS = ["direct", "invitation", "link"] as const;
export type ProjectJoinMethod = (typeof PROJECT_JOIN_METHODS)[number];

/** 管理员看到的一条邀请（`GET /v2/projects/:projectId/invitations`：待接受与已拒绝，按更新时间倒序）。 */
export interface ProjectInvitationDto {
  id: string;
  projectId: string;
  invitee: UserSummaryDto & { loginName: string };
  role: ProjectRole;
  invitedBy: UserSummaryDto;
  status: Extract<ProjectInvitationStatus, "pending" | "declined">;
  createdAt: string;
  /** 最近一次改动（重复邀请合并、拒绝）的时间。 */
  updatedAt: string;
}

export interface ListProjectInvitationsResponse {
  items: ProjectInvitationDto[];
}

/** `POST /v2/projects/:projectId/invitations`（管理员）。 */
export interface CreateProjectInvitationRequest {
  userId: string;
  role: ProjectRole;
}

/**
 * 发邀请的结果：
 * - 新建 201 `{ alreadyMember: false, invitation }`；
 * - 已有待接受的：合并（角色按这次、更新时间），200 `{ alreadyMember: false, invitation }`；
 * - 对方已是成员：不建邀请，200 `{ alreadyMember: true, member }`（R5）。
 * 用户不存在 404。
 */
export type CreateProjectInvitationResponse =
  | { alreadyMember: false; invitation: ProjectInvitationDto }
  | { alreadyMember: true; member: ProjectMemberDto };

/*
 * `DELETE /v2/projects/:projectId/invitations/:invitationId`（管理员）：撤回。不是待接受状态时同样回 204。
 */

/** 被邀请人看到的一条待接受邀请（`GET /v2/me/invitations`；已归档项目的不列）。 */
export interface MyInvitationDto {
  id: string;
  project: { id: string; name: string };
  role: ProjectRole;
  invitedBy: UserSummaryDto;
  createdAt: string;
}

export interface ListMyInvitationsResponse {
  items: MyInvitationDto[];
}

/**
 * `POST /v2/me/invitations/:invitationId/accept`：成为成员，回 200 成员记录。期间已被直接添加时标为已接受、角色不变、回 200。
 * 不是发给自己的、不存在、不是待接受、项目已归档 → 404 `INVITATION_INVALID`。
 * `POST /v2/me/invitations/:invitationId/decline`：同样的判定，成功 204。
 */
export interface AcceptInvitationResponse {
  member: ProjectMemberDto;
}

/** 管理员看到的当前有效链接（`GET /v2/projects/:projectId/invite-link`，没有时为 null）。链接地址由客户端用服务地址拼：`{baseUrl}/join/{code}`。 */
export interface ProjectInviteLinkDto {
  id: string;
  projectId: string;
  code: string;
  createdBy: UserSummaryDto;
  createdAt: string;
  /** 通过这个链接加入的人数。 */
  joinedCount: number;
}

export interface GetProjectInviteLinkResponse {
  link: ProjectInviteLinkDto | null;
}

/*
 * `POST /v2/projects/:projectId/invite-link`（管理员）：生成；已有有效链接时先作废再生成（重新生成）。回 201 `ProjectInviteLinkDto`。
 * `DELETE /v2/projects/:projectId/invite-link`（管理员）：作废；没有时同样 204。
 */

/**
 * `GET /v2/invite-links/:code`（登录即可）：加入前的确认。链接一律以「成员」加入（D6）。
 * 无效、已作废、项目已归档 → 404 `INVITE_LINK_INVALID`。
 */
export interface InviteLinkPreviewDto {
  project: { id: string; name: string };
  invitedBy: UserSummaryDto;
  alreadyMember: boolean;
}

/**
 * `POST /v2/invite-links/:code/join`：以「成员」加入，回 200；已是成员时不改角色、同样 200（`joined: false`）。
 * 无效同上 404 `INVITE_LINK_INVALID`。
 */
export interface JoinByInviteLinkResponse {
  joined: boolean;
  member: ProjectMemberDto;
}

/** 链接码的格式（32 字节随机数的 base64url 为 43 位；放宽到 20–64 位）。 */
export const INVITE_LINK_CODE_PATTERN = "^[A-Za-z0-9_-]{20,64}$";

/** 邀请与链接的活动记录（`audit_logs`）。加入仍记 `project_member.added`，快照带 `joinMethod`。 */
export const PROJECT_INVITATION_AUDIT_ACTIONS = [
  "project_invitation.sent",
  "project_invitation.revoked",
  "project_invitation.declined",
  "project_invite_link.created",
  "project_invite_link.revoked",
] as const;

export type ProjectInvitationAuditAction = (typeof PROJECT_INVITATION_AUDIT_ACTIONS)[number];

/** 站内邀请的活动快照（resource_type = project_invitation，resource_id = 邀请 id）。 */
export interface ProjectInvitationAuditSnapshot {
  inviteeId: string;
  inviteeDisplayName: string;
  role: ProjectRole;
  status: ProjectInvitationStatus;
}

/** 邀请链接的活动快照（resource_type = project_invite_link，resource_id = 链接 id；不记链接码）。 */
export interface ProjectInviteLinkAuditSnapshot {
  linkId: string;
}

/**
 * `GET /v2/users?q=&cursor=&limit=`：带 `q` 或 `limit` 时按显示名 / 登录名（不区分大小写的包含匹配）分页，
 * 按显示名、id 排序；两者都不带时为旧行为（全部，最多 1000 条，`nextCursor` 为 null）。
 */
export interface ListUsersQuery {
  q?: string;
  cursor?: string;
  limit?: number;
}

/** `POST /v2/auth/password`：改密码。当前密码不对 400 `PASSWORD_INCORRECT`（计入登录限频）；成功回新的 `AuthSessionDto`，其它设备的登录失效。 */
export interface ChangePasswordRequest {
  currentPassword: string;
  newPassword: string;
}
