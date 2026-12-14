import type { UserSummaryDto } from "./auth.js";
import type { ExternalItemChangedPart } from "./external-boards.js";
import { PROJECT_INVITATION_AUDIT_ACTIONS } from "./invitations.js";
import { OPS_ACCOUNT_AUDIT_ACTIONS } from "./ops-accounts.js";
import type { RoomFileKind } from "./rooms.js";
import type {
  RequirementsCursorPage,
  RequirementsCursorQuery,
} from "./pagination.js";
import type { RequirementStatus } from "./status.js";

/** artifact_published：发布确认版时没写说明，系统代写的那条评论。 */
export interface ArtifactPublishedCommentParams {
  versionNumber: number;
  fileCount: number;
}

/** comment_files：只带文件、没写文字的评论。正文存一句英文兜底（列出文件名），新客户端只显示文件。 */
export interface CommentFilesCommentParams {
  fileCount: number;
}

/**
 * 系统代写评论的类型 + 参数：前端按它用自己的语言渲染，正文 body 只作兜底（中英双语技术设计 §4.3）。
 * 以后加类型就往这个联合里加。
 */
export type CommentSystemContent =
  | { kind: "artifact_published"; params: ArtifactPublishedCommentParams }
  | { kind: "comment_files"; params: CommentFilesCommentParams };

/**
 * 评论里的文件（需求附件评论文件与优先级 4.2）：只属于这条评论，不进附件区、不占附件额度。
 * 先上传（commentId 为 null），发评论时带上编号挂到评论上；之后不能删、不能改挂。
 */
export interface CommentFileDto {
  id: string;
  requirementId: string;
  /** 还没随评论发出时为 null。 */
  commentId: string | null;
  fileName: string;
  contentType: string;
  /** 决定显示成缩略图（image）、视频（video）还是文件卡（file）。 */
  kind: RoomFileKind;
  sizeBytes: number;
  sha256: string;
  uploadedBy: UserSummaryDto;
  createdAt: string;
}

export interface CommentDto {
  id: string;
  requirementId: string;
  artifactVersionId: string | null;
  body: string;
  author: UserSummaryDto;
  createdAt: string;
  /** 系统代写的评论才有，前端按它渲染；用户写的评论没有这个字段。 */
  system?: CommentSystemContent;
  /** 评论带的文件，按发送时的顺序。较早的需求服务不返回（按没有文件处理）。 */
  files?: CommentFileDto[];
}

/** 正文与文件至少有一样；只带文件时正文可省略。 */
export interface CreateCommentRequest {
  body?: string;
  /** 先经 `POST /v2/requirements/:id/comment-files` 上传得到的编号，至多 `REQUIREMENT_COMMENT_MAX_FILES` 个。 */
  fileIds?: string[];
}

export type ListCommentsQuery = RequirementsCursorQuery;
export type ListCommentsResponse = RequirementsCursorPage<CommentDto>;

export const AUDIT_RESOURCE_TYPES = [
  "project",
  "requirement",
  "comment",
  "attachment",
  "artifact_version",
  /** 聊天房间（项目聊天房间与共享 Agent）：只属于项目，需求房间另记所属需求。 */
  "room",
  /** Agent 共享到房间的开关记录。 */
  "agent_share",
  /** 本机会话共享到房间的开关记录（讨论与会话互通）。 */
  "session_share",
  /** 讨论里的会话分享卡片的发布与撤回（讨论与会话互通 S3）。 */
  "room_share_card",
  /** 需求共享对象（交接包、评审报告、会话快照）的发布与撤回（多 Agent 协作）。 */
  "shared_item",
  /** 项目 AI 规范的保存：只属于项目。 */
  "ai_rules",
  /** 项目外部看板的接入、修改、断开（需求看板接入 Lark）：只属于项目。 */
  "external_board",
  /** 外部条目（锚点）的建立与写入记录：属于外部条目（external_item_id），不属于需求。 */
  "external_item",
  /** 讨论里的改动提案（X6）：同样属于外部条目（讨论所属的那一行）。 */
  "change_proposal",
  /** 项目成员的加入、移除、退出、改角色（项目成员与角色 4.8）：只属于项目，resource_id 是当事人的用户 id。 */
  "project_member",
  /** 运维账号的登记、修改、改凭据、删除、分配与取消分配（团队运维账号 4.5）：只属于项目，resource_id 是账号 id。 */
  "ops_account",
  /** 站内邀请的发出、撤回、拒绝（项目邀请）：只属于项目，resource_id 是邀请 id。 */
  "project_invitation",
  /** 邀请链接的生成与作废（项目邀请）：只属于项目，resource_id 是链接 id。 */
  "project_invite_link",
] as const;

export type AuditResourceType = (typeof AUDIT_RESOURCE_TYPES)[number];

export const AUDIT_ACTIONS = [
  "project.created",
  "project.updated",
  "project.archived",
  "project.restored",
  "requirement.created",
  "requirement.updated",
  "requirement.status_changed",
  "comment.created",
  "attachment.created",
  "attachment.downloaded",
  "attachment.deleted",
  "artifact_version.published",
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/**
 * 需求负责人变更的审计动作，before / after 为 `{ assignee: UserSummaryDto | null }`。
 *
 * 暂不并入 `AUDIT_ACTIONS`：现有界面用 `Record<AuditAction, string>` 做穷举文案表，
 * 并入会让旧界面编译失败。过渡期内 `/v2/audit` 只返回 `AUDIT_ACTIONS` 中的动作，
 * 负责人变更只出现在需求活动时间线（`/v2/requirements/:id/activity`）。
 * 前端补齐文案后，把它并入 `AUDIT_ACTIONS` 并去掉 `/v2/audit` 的动作过滤即可。
 */
export const REQUIREMENT_ASSIGNEE_CHANGED_ACTION = "requirement.assignee_changed";

/**
 * 需求优先级变更的审计动作，before / after 为 `{ priority: RequirementPriority | null }`。
 * 同 `REQUIREMENT_ASSIGNEE_CHANGED_ACTION`，暂不并入 `AUDIT_ACTIONS`，只出现在需求活动时间线。
 */
export const REQUIREMENT_PRIORITY_CHANGED_ACTION = "requirement.priority_changed";

/**
 * 房间与共享的审计动作（需求 suduo-v2-rooms-shared-agent-001）。
 *
 * 同 `REQUIREMENT_ASSIGNEE_CHANGED_ACTION`，暂不并入 `AUDIT_ACTIONS`（前端穷举文案表），
 * `/v2/audit` 过渡期内不返回它们。`agent_share.opened` 也用于「再开 = 改时长」（before 为改前的到期时间）；
 * 到期由服务端自动关闭，记在共享行的 closed_reason=expired，不写审计（没有操作人）。
 */
export const ROOM_AUDIT_ACTIONS = [
  "room.created",
  "room.renamed",
  "room.archived",
  "room.restored",
  "agent_share.opened",
  "agent_share.closed",
  "session_share.opened",
  "session_share.closed",
  "room_share_card.published",
  "room_share_card.retracted",
] as const;

export type RoomAuditAction = (typeof ROOM_AUDIT_ACTIONS)[number];

/**
 * 多 Agent 协作的审计动作：共享对象发布 / 撤回、项目 AI 规范保存。同房间动作，暂不并入 `AUDIT_ACTIONS`，
 * `/v2/audit` 过渡期内不返回；界面从共享对象与规范版本列表看到谁何时做了什么。
 */
export const AI_COLLAB_AUDIT_ACTIONS = ["shared_item.published", "shared_item.retracted", "ai_rules.updated"] as const;

export type AiCollabAuditAction = (typeof AI_COLLAB_AUDIT_ACTIONS)[number];

/**
 * 外部看板的审计动作：接入 / 修改 / 断开属于项目；外部条目的建立与写入记录、讨论里的改动提案（X6：提出、确认写入、不用了、
 * 写入失败）属于外部条目，出现在它的 SuDuo 动态（`/v2/external-items/:id/activity`）。同房间动作，暂不并入 `AUDIT_ACTIONS`，
 * `/v2/audit` 过渡期内不返回。
 */
export const EXTERNAL_BOARD_AUDIT_ACTIONS = [
  "external_board.connected",
  "external_board.updated",
  "external_board.disconnected",
  "external_item.created",
  "external_item.written",
  "change_proposal.created",
  "change_proposal.applied",
  "change_proposal.dismissed",
  "change_proposal.failed",
] as const;

export type ExternalBoardAuditAction = (typeof EXTERNAL_BOARD_AUDIT_ACTIONS)[number];

/**
 * 项目成员变动的审计动作（项目成员与角色 4.8，before / after 见 `ProjectMemberAuditSnapshot`）：加入、被移除、自己退出、改角色。
 * 同房间动作，暂不并入 `AUDIT_ACTIONS`（前端穷举文案表，并入会让旧界面编译失败）；`GET /v2/audit` 默认不返回它们，
 * 带 `resourceType=project_member` 时只返回它们（项目的成员变动记录）。前端补齐文案后可并入 `AUDIT_ACTIONS`。
 */
export const PROJECT_MEMBER_AUDIT_ACTIONS = [
  "project_member.added",
  "project_member.removed",
  "project_member.left",
  "project_member.role_changed",
] as const;

export type ProjectMemberAuditAction = (typeof PROJECT_MEMBER_AUDIT_ACTIONS)[number];

/** 服务端实际写入审计表的全部动作。 */
export const RECORDED_AUDIT_ACTIONS = [
  ...AUDIT_ACTIONS,
  REQUIREMENT_ASSIGNEE_CHANGED_ACTION,
  REQUIREMENT_PRIORITY_CHANGED_ACTION,
  ...ROOM_AUDIT_ACTIONS,
  ...AI_COLLAB_AUDIT_ACTIONS,
  ...EXTERNAL_BOARD_AUDIT_ACTIONS,
  ...PROJECT_MEMBER_AUDIT_ACTIONS,
  ...OPS_ACCOUNT_AUDIT_ACTIONS,
  ...PROJECT_INVITATION_AUDIT_ACTIONS,
] as const;

export type RecordedAuditAction = (typeof RECORDED_AUDIT_ACTIONS)[number];

export interface AuditEntryDto {
  id: string;
  actor: UserSummaryDto;
  resourceType: AuditResourceType;
  resourceId: string;
  action: AuditAction;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  createdAt: string;
}

/**
 * `GET /v2/audit?resourceType=project_member` 返回的条目：动作是 `PROJECT_MEMBER_AUDIT_ACTIONS` 之一（`AuditEntryDto.action`
 * 的类型过渡期内不放宽，免得旧界面的穷举表编译失败）。
 */
export interface ProjectMemberAuditEntryDto extends Omit<AuditEntryDto, "action" | "resourceType"> {
  resourceType: "project_member";
  action: ProjectMemberAuditAction;
}

/**
 * 只含请求人所在项目的记录（项目成员与角色 K6）：带 projectId 而不是这个项目的成员时为空页（与项目不存在时相同）。
 */
export interface ListAuditQuery extends RequirementsCursorQuery {
  resourceType?: AuditResourceType;
  resourceId?: string;
  projectId?: string;
}

export type ListAuditResponse = RequirementsCursorPage<AuditEntryDto>;

export interface AttachmentDto {
  id: string;
  requirementId: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  uploadedBy: UserSummaryDto;
  createdAt: string;
}

export interface ListAttachmentsResponse {
  items: AttachmentDto[];
  requirementVersion: number;
}

/** 附件增删完成后，返回附件及操作完成时的当前正文版本。 */
export interface AttachmentMutationResponse {
  attachment: AttachmentDto;
  requirementVersion: number;
}

export interface CreateAttachmentMetadata {
  fileName: string;
  contentType: string;
  sizeBytes: number;
}

export const REQUIREMENTS_EVENT_TYPES = [
  "project.changed",
  "requirement.changed",
  "comment.created",
  "attachment.changed",
  "artifact.published",
  /** 需求共享对象发布或撤回（带 requirementId）。 */
  "shared_item.changed",
  /** 需求的协作记录有新增或更新（带 requirementId）。 */
  "ai_activity.changed",
  /** 项目 AI 规范有新版本（只带 projectId）。 */
  "ai_rules.changed",
  /** 项目的外部看板接入、修改或断开（只带 projectId）。较早的客户端不认识，直接忽略。 */
  "external_board.changed",
  /** 外部条目有变化（带 externalItemId 与 what）。较早的客户端不认识，直接忽略。 */
  "external_item.changed",
  /**
   * 项目成员有变动（加入、移除、退出、改角色；新建项目时创建者加入也推）：带 userId（当事人）。推给项目成员与当事人
   * （被移出的人也收到这一条，之后不再收到这个项目的事件）。较早的客户端不认识，直接忽略。
   */
  "project.members_changed",
  /**
   * 项目的运维账号或分配有变动（登记、修改、改凭据、删除、分配、取消分配，含成员离开项目时自动取消的分配）：只带 projectId，
   * 按项目推给成员；收到后重取运维账号列表。较早的客户端不认识，直接忽略。
   */
  "ops_accounts.changed",
  /**
   * 项目的站内邀请有变动（发出、合并、撤回、接受、拒绝）或邀请链接生成 / 作废：带 userId（被邀请人；链接变动时不带）。
   * 推给项目成员与当事人（被邀请人此时还不是成员）。收到后重取「我收到的邀请」与该项目的邀请列表。较早的客户端不认识，直接忽略。
   */
  "project.invitations_changed",
] as const;

export type RequirementsEventType =
  (typeof REQUIREMENTS_EVENT_TYPES)[number];

export interface RequirementsEventDto {
  id: string;
  type: RequirementsEventType;
  projectId: string;
  requirementId?: string;
  /**
   * 事件发生时需求的正文版本。`requirement.changed` 可能携带未变化的版本（例如只改负责人或优先级，
   * 二者是元数据、不递增正文版本），消费方不得按版本去重。
   */
  requirementVersion?: number;
  /** `external_item.changed` 带：哪个外部条目。 */
  externalItemId?: string;
  /** `external_item.changed` 带：这个外部条目哪一块变了，前端据此只重取那一块。 */
  what?: ExternalItemChangedPart;
  /** `project.members_changed` / `project.invitations_changed` 带：成员变动或邀请的当事人。 */
  userId?: string;
  occurredAt: string;
}

export interface RequirementStatusChangeSummary {
  from: RequirementStatus;
  to: RequirementStatus;
}
