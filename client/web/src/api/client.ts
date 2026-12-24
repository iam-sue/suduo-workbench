import {
  LOCALE_HEADER,
  REMOTE_ACCESS_CLOUDFLARED_INSTALL_PATH,
  VOICE_STATUS_PATH,
  VOICE_TRANSCRIBE_PATH,
  type VoiceStatusDto,
  type VoiceTranscribeMode,
  type VoiceTranscribeResponse,
  REMOTE_ACCESS_CLOUDFLARED_PATH,
  REMOTE_ACCESS_CLOUDFLARE_LOGIN_PATH,
  REMOTE_ACCESS_CLOUDFLARE_PATH,
  REMOTE_ACCESS_ENABLED_PATH,
  REMOTE_ACCESS_EVENTS_PATH,
  REMOTE_ACCESS_KEY_PATH,
  REMOTE_ACCESS_PATH,
  REMOTE_ACCESS_TUNNEL_PATH,
  type RemoteAccessKeyActionRequest,
  type RemoteAccessKeyState,
} from "@suduo/client-contracts";
import { currentLocale, withLocaleParam } from "../i18n/locale.js";
import { messagesFor } from "../i18n/messages/index.js";
import { markRequestNetworkFailure, markRequestReachedServer, noteHttpErrorResponse } from "./connectivity.js";
import { noteUnauthorized } from "./local-auth.js";
import type {
  AgentDto,
  AgentListDto,
  AgentLoginResultDto,
  AgentSettingsDto,
  AgentUpdateDto,
  AgentUpdatesDto,
  ApprovalDecision,
  SessionStartOptions,
  SchedulerSnapshotDto,
  AgentProfileDto,
  AgentProfileEntryDto,
  CreateProfileEntryRequest,
  ProfileEntryHistoryDto,
  DelegatedByDto,
  DelegationBranchListDto,
  DelegationChangesDto,
  DelegationDto,
  DelegationRecordDto,
  DelegationRecordListDto,
  DelegationVerdictRequest,
  RedoDelegationRequest,
  SaveWorkModePresetRequest,
  SessionMembersDto,
  SetDefaultWorkModeRequest,
  SetProfileTierRequest,
  SetSessionWorkModeRequest,
  UpdateDelegationRecordRequest,
  UpdateProfileEntryRequest,
  WorkModePresetsDto,
  ReviewDto,
  StartDelegationRequest,
  StartReviewRequest,
  AdoptTrialRequest,
  StartTrialRequest,
  TrialDto,
  TrialPrecheckDto,
  TrialRepoStateDto,
  SharedDraftDto,
  SessionAiRulesDto,
  SessionRoundSummaryDto,
  UpdateSharedDraftRequest,
  TrialTarget,
  UpdateAgentSettingsRequest,
  McpServerDto,
  CapabilityDto,
  CapabilityListDto,
  CapabilityRemoveResultDto,
  CreateMcpCapabilityRequest,
  InstallSkillCapabilityRequest,
  McpCapabilityTestDto,
  UpdateCapabilityProjectsRequest,
  UpdateMcpCapabilityRequest,
  ApprovalDto,
  AttachmentDto,
  AttentionResponse,
  BatchSetDeskStateRequest,
  BatchSetDeskStateResponse,
  ListDeskResponse,
  UpdateSessionUnreadRequest,
  CreateSessionRequest,
  FileContentDto,
  FileIndexResponse,
  GitCheckpointDto,
  GitStatusDto,
  InstallSkillRequest,
  InterruptAccepted,
  InterruptRequest,
  ListApprovalsResponse,
  ListGitCheckpointsResponse,
  ExistingFilesResponse,
  OpenTargetsResponse,
  SettingsDto,
  CodexModelsResponse,
  AgentModelsResponse,
  CodexAccountDto,
  CodexLoginStartDto,
  CodexLoginStatusDto,
  LarkConnectionDto,
  LarkBoardDto,
  ApplyChangeProposalResponse,
  ChangeProposalPreviewDto,
  LarkInspectDto,
  LarkRecordCommentsDto,
  LarkRecordDto,
  InspectLarkLinkRequest,
  LarkLoginStatusDto,
  LarkLogoutResponse,
  PutLarkAppRequest,
  StartLarkLoginRequest,
  StartLarkLoginResponse,
  CodexLegacyProviderDto,
  RestoreCodexLegacyProviderRequest,
  RestoreCodexLegacyProviderResult,
  SetAgentKeyRequest,
  AgentAccessCheckDto,
  SkillCatalogResponse,
  SkillDto,
  SystemOpenTarget,
  UpdateSettingsRequest,
  ListFilesResponse,
  ListProjectsResponse,
  ListSessionsResponse,
  ListAllSessionsResponse,
  ListSessionPinsResponse,
  SessionPinDto,
  SessionPinKind,
  ListSessionMarksResponse,
  SessionMarkKind,
  UpdateSessionMarkRequest,
  UpdateSessionMarkResponse,
  ListProjectMemoryRevisionsResponse,
  MemoryImportPreviewResponse,
  MemoryImportRequest,
  MemoryImportResponse,
  ProjectMemoryResponse,
  ProjectMemorySettingsDto,
  SaveProjectMemoryRequest,
  SaveProjectMemoryResponse,
  UpdateProjectMemorySettingsRequest,
  KnowledgeDocContentResponse,
  KnowledgeHealthResponse,
  KnowledgePendingWrapUpResponse,
  KnowledgeScaffoldPlanResponse,
  KnowledgeScaffoldRequest,
  KnowledgeScaffoldResult,
  KnowledgeSyncDto,
  KnowledgeSyncFetchResponse,
  PlaybookInfoResponse,
  ProjectKnowledgeResponse,
  ProjectKnowledgeSettingsDto,
  UpdateProjectKnowledgeSettingsRequest,
  ListSessionListOrderResponse,
  SessionListOrderDto,
  PutSessionListOrderRequest,
  ListSkillsResponse,
  SessionRunStatusResponse,
  ProjectDto,
  SendMessageAccepted,
  SendMessageRequest,
  SessionContextDto,
  SessionDto,
  SessionEventsHistoryPage,
  SessionListExternalItemDto,
  SessionKind,
  UpdateSessionRequest,
  ListRequirementItemsResponse,
  LocalDirectoryListingDto,
  LocalPathInspectionDto,
  MyWorkbenchResponse,
  RequirementDetailItemDto,
  RequirementListItemDto,
  LocalAgentStateDto,
  ProxyConnectivityDto,
  PushSubscriptionResponse,
  PushTestResponse,
  PushVapidPublicKeyResponse,
  UpsertPushSubscriptionRequest,
  DoctorResultDto,
  OpsRevealResponseDto,
  OpsTestConnectionRequest,
  OpsTestConnectionResultDto,
  CloseLocalSessionShareRequest,
  ListLocalSessionSharesResponse,
  ListMyRoomSessionsResponse,
  LocalSessionShareDto,
  MentionSessionTargetResponse,
  PublishRoomShareRequest,
  RoomSharePreviewDto,
  RoomSharePreviewRequest,
  ShareSessionToRoomRequest,
  UpdateLocalSessionShareRequest,
  RemoteAccessCloudflaredRequest,
  RemoteAccessEnabledRequest,
  RemoteAccessLoginResponse,
  RemoteAccessState,
  RemoteAccessTunnelRequest,
  RemoteAccessTunnelResponse,
  RemoteAccessUnbindResponse,
  RemoteDevicesResponse,
  RemotePairingCodeResponse,
} from "@suduo/client-contracts";
import type {
  ArtifactVersionDetailDto,
  ArtifactVersionDto,
  AttachmentDto as RequirementsAttachmentDto,
  AttachmentMutationResponse,
  AuditEntryDto as RequirementsAuditEntryDto,
  AuditResourceType,
  CommentDto as RequirementsCommentDto,
  CommentFileDto,
  CreateCommentRequest,
  CreateProjectRequest as RequirementsCreateProjectRequest,
  CreateRequirementRequest,
  CurrentUserDto,
  ListAuditResponse,
  ListAttachmentsResponse,
  ListCommentsResponse,
  ListProjectsResponse as RequirementsListProjectsResponse,
  ListRequirementActivityResponse,
  ListUsersResponse,
  ListProjectMembersResponse,
  AddProjectMemberRequest,
  UpdateProjectMemberRequest,
  ProjectMemberDto,
  LoginRequest,
  ListArtifactVersionsResponse,
  ProjectStatsQuery,
  ProjectStatsResponse,
  ProjectDto as RequirementsProjectDto,
  RegisterRequest,
  RequirementAssigneeFilter,
  RequirementSort,
  RequirementDetailDto,
  RequirementDto,
  RequirementStatus,
  RequirementsEventDto,
  UpdateProjectRequest as RequirementsUpdateProjectRequest,
  UpdateRequirementRequest,
  AddRoomMembersRequest,
  AddRoomMembersResponse,
  AgentDto as RoomAgentDto,
  AgentRunDetailDto,
  AgentRunSummaryDto,
  AgentShareDto,
  AgentShareRequestDto,
  CreateRequirementRoomRequest,
  ListAgentShareRequestsResponse,
  ListAgentSharesResponse,
  ListAgentsResponse,
  ListRoomMembersResponse,
  ListRoomMessagesQuery,
  ListRoomMessagesResponse,
  ListRoomsResponse,
  OpenAgentShareRequest,
  ResolveAgentShareRequestRequest,
  RoomDto,
  RoomFileDto,
  RoomMessageDto,
  RoomViewerStateDto,
  SendRoomMessageRequest,
  UpdateRoomRequest,
  ListAiActivityResponse,
  ListExternalAiActivityResponse,
  ListExternalSharedItemsResponse,
  AnySharedItemDetailDto,
  CreateExternalItemRoomRequest,
  ListProjectAiRulesVersionsResponse,
  ListSharedItemsResponse,
  ProjectAiRulesDto,
  ProjectAiRulesVersionDetailDto,
  SaveProjectAiRulesResponse,
  GetProjectExternalBoardResponse,
  PutProjectExternalBoardRequest,
  ProjectExternalBoardDto,
  DisconnectProjectExternalBoardResponse,
  ListExternalItemsResponse,
  ListExternalItemActivityResponse,
  ListChangeProposalsResponse,
  ChangeProposalDto,
  DecideChangeProposalRequest,
  CreateOpsAccountRequest,
  ListOpsAccountsResponse,
  ListOpsUsageQuery,
  ListOpsUsageResponse,
  OpsAccountDto,
  OpsTransportDto,
  PutOpsAccountAssignmentsResponse,
  UpdateOpsAccountRequest,
  ListSessionSharesResponse,
  PublishRoomShareCardResponse,
  RoomShareCardDto,
  AcceptInvitationResponse,
  ChangePasswordRequest,
  CreateProjectInvitationRequest,
  CreateProjectInvitationResponse,
  GetProjectInviteLinkResponse,
  InviteLinkPreviewDto,
  JoinByInviteLinkResponse,
  ListMyInvitationsResponse,
  ListProjectInvitationsResponse,
  ListUsersQuery,
  ProjectInviteLinkDto,
} from "@suduo/cloud-contracts";
import { ROOM_FILE_MAX_BYTES } from "@suduo/cloud-contracts";
import { isRemote, REMOTE_UPLOAD_LIMIT_BYTES } from "../app/remote.js";

export type { ListAgentShareRequestsResponse };

export interface RequirementsSettingsDto {
  configured: boolean;
  baseUrl: string | null;
  session: { user: CurrentUserDto; expiresAt: string } | null;
  mappingCount: number;
}

/** 本机目录浏览（BFF /api/v2/local/dirs，仅 loopback 可用），供「选择代码目录」使用。 */
export type {
  LocalDirectoryListingDto as LocalDirListingDto,
  LocalPathInspectionDto as LocalDirInspectionDto,
};

export interface RequirementsWorkspaceMappingDto {
  remoteProjectId: string;
  localProjectId: string;
  rootPath: string;
  localProjectName: string;
  lastValidatedAt: number;
}

/** pr5 的映射可用性灯返回形态；`available=false` 时 `message` 是可读原因。 */
export interface WorkspaceMappingVerification {
  exists: boolean;
  readable: boolean;
  writable: boolean;
  executable: boolean;
  available: boolean;
  message: string;
}

export interface RequirementsSessionReferenceDto {
  session: SessionDto;
  /** 从 Lark 的一行开的会话（X4）；其余为 null（较早的本机服务没有这个字段）。 */
  externalItem?: SessionListExternalItemDto | null;
  requirement: {
    remoteRequirementId: string;
    requirementVersion: number;
    createdAt: number;
    /** tools = 新版（会话挂 suduo_* 工具）；legacy = 旧版需求会话。旧数据可能没有这个字段。 */
    contextMode?: "tools" | "legacy";
  } | null;
}

export type {
  ArtifactVersionDetailDto,
  ArtifactVersionDto,
  RequirementsAuditEntryDto,
  RequirementsCommentDto,
  RequirementsProjectDto,
  RequirementDetailDto,
  RequirementDetailItemDto,
  RequirementDto,
  RequirementListItemDto,
  RequirementsAttachmentDto,
  RequirementsEventDto,
};

/** 在途请求计数：全局顶部细进度条的数据源（SSE 长连接不计入）。 */
let inflightCount = 0;
const inflightListeners = new Set<() => void>();

export function getInflightCount(): number {
  return inflightCount;
}

export function subscribeInflight(listener: () => void): () => void {
  inflightListeners.add(listener);
  return () => inflightListeners.delete(listener);
}

function trackInflight(delta: number): void {
  inflightCount += delta;
  for (const listener of inflightListeners) {
    listener();
  }
}

export class ApiClientError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** 本机错误的补充信息（如 Lark 的站点、需要重新登录的原因）；没有为 undefined。 */
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ApiClientError";
  }
}

export interface WorkspaceChange {
  path: string;
  kind: "created" | "modified" | "deleted";
  size: number | null;
  additions: number;
  deletions: number;
}

export interface WorkspaceChanges {
  items: WorkspaceChange[];
  additions: number;
  deletions: number;
}

export interface WorkspaceDiff {
  path: string;
  kind: WorkspaceChange["kind"];
  before: string;
  after: string;
  truncated: boolean;
}

/** 文件接口的会话参数（会话在独立工作目录里干活时按那个目录找文件）。 */
function sessionParam(sessionId: string | undefined): string {
  return sessionId === undefined ? "" : `&sessionId=${encodeURIComponent(sessionId)}`;
}

export const api = {
  requirementsSettings: () =>
    request<RequirementsSettingsDto>("/api/v2/requirements/settings"),

  updateRequirementsSettings: (baseUrl: string) =>
    request<RequirementsSettingsDto>("/api/v2/requirements/settings", {
      method: "PUT",
      body: { baseUrl },
    }),

  registerRequirements: (body: RegisterRequest) =>
    request<{ user: CurrentUserDto; expiresAt: string }>("/api/v2/auth/register", {
      method: "POST",
      body,
    }),

  loginRequirements: (body: LoginRequest) =>
    request<{ user: CurrentUserDto; expiresAt: string }>("/api/v2/auth/login", {
      method: "POST",
      body,
    }),

  logoutRequirements: () =>
    request("/api/v2/auth/logout", { method: "POST", expectedStatus: 204 }),

  requirementsMe: () => request<CurrentUserDto>("/api/v2/auth/me"),

  listRequirementsProjects: (
    query: { includeArchived?: boolean; cursor?: string; limit?: number } = {},
  ) =>
    request<RequirementsListProjectsResponse>(
      `/api/v2/projects${queryString(query)}`,
    ),

  createRequirementsProject: (body: RequirementsCreateProjectRequest) =>
    request<RequirementsProjectDto>("/api/v2/projects", { method: "POST", body }),

  getRequirementsProject: (projectId: string) =>
    request<RequirementsProjectDto>(
      `/api/v2/projects/${encodeURIComponent(projectId)}`,
    ),

  updateRequirementsProject: (
    projectId: string,
    body: RequirementsUpdateProjectRequest,
  ) =>
    request<RequirementsProjectDto>(
      `/api/v2/projects/${encodeURIComponent(projectId)}`,
      { method: "PATCH", body },
    ),

  listRequirements: (
    projectId: string,
    query: {
      status?: RequirementStatus;
      search?: string;
      assignee?: RequirementAssigneeFilter;
      /** 创建人：用户 id 或 "me"。 */
      creator?: string;
      /** 优先级筛选，逗号分隔（`urgent,none`）。 */
      priority?: string;
      /** 缺省按最近更新；`priority` 先按优先级。 */
      sort?: RequirementSort;
      cursor?: string;
      limit?: number;
    } = {},
    options: { signal?: AbortSignal } = {},
  ) =>
    request<ListRequirementItemsResponse>(
      `/api/v2/projects/${encodeURIComponent(projectId)}/requirements${queryString(query)}`,
      options.signal === undefined ? {} : { signal: options.signal },
    ),

  createRequirement: (projectId: string, body: CreateRequirementRequest) =>
    request<RequirementListItemDto>(
      `/api/v2/projects/${encodeURIComponent(projectId)}/requirements`,
      { method: "POST", body },
    ),

  getRequirement: (requirementId: string, options: { signal?: AbortSignal } = {}) =>
    request<RequirementDetailItemDto>(
      `/api/v2/requirements/${encodeURIComponent(requirementId)}`,
      options.signal === undefined ? {} : { signal: options.signal },
    ),

  getRequirementByNumber: (projectId: string, number: number) =>
    request<RequirementDetailItemDto>(
      `/api/v2/projects/${encodeURIComponent(projectId)}/requirements/by-number/${String(number)}`,
    ),

  listRequirementActivity: (
    requirementId: string,
    query: { cursor?: string; limit?: number } = {},
    options: { signal?: AbortSignal } = {},
  ) =>
    request<ListRequirementActivityResponse>(
      `/api/v2/requirements/${encodeURIComponent(requirementId)}/activity${queryString(query)}`,
      options.signal === undefined ? {} : { signal: options.signal },
    ),

  /** 全站用户：不带参数为旧行为（全部）；带 q / cursor / limit 时服务端搜索分页（云端 project_invitations_v1）。 */
  listUsers: (query: ListUsersQuery = {}) => request<ListUsersResponse>(`/api/v2/users${queryString({ ...query })}`),

  // 项目邀请（项目邀请与公网开放基本防护 4.1 / 4.2）：站内邀请与邀请链接的管理只给管理员；接受、拒绝、用链接加入是本人。
  listProjectInvitations: (projectId: string) =>
    request<ListProjectInvitationsResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/invitations`),

  createProjectInvitation: (projectId: string, body: CreateProjectInvitationRequest) =>
    request<CreateProjectInvitationResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/invitations`, {
      method: "POST",
      body,
    }),

  revokeProjectInvitation: (projectId: string, invitationId: string) =>
    request<void>(
      `/api/v2/projects/${encodeURIComponent(projectId)}/invitations/${encodeURIComponent(invitationId)}`,
      { method: "DELETE", expectedStatus: 204 },
    ),

  listMyInvitations: () => request<ListMyInvitationsResponse>("/api/v2/me/invitations"),

  acceptInvitation: (invitationId: string) =>
    request<AcceptInvitationResponse>(`/api/v2/me/invitations/${encodeURIComponent(invitationId)}/accept`, {
      method: "POST",
    }),

  declineInvitation: (invitationId: string) =>
    request<void>(`/api/v2/me/invitations/${encodeURIComponent(invitationId)}/decline`, {
      method: "POST",
      expectedStatus: 204,
    }),

  getProjectInviteLink: (projectId: string) =>
    request<GetProjectInviteLinkResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/invite-link`),

  createProjectInviteLink: (projectId: string) =>
    request<ProjectInviteLinkDto>(`/api/v2/projects/${encodeURIComponent(projectId)}/invite-link`, {
      method: "POST",
      expectedStatus: 201,
    }),

  revokeProjectInviteLink: (projectId: string) =>
    request<void>(`/api/v2/projects/${encodeURIComponent(projectId)}/invite-link`, {
      method: "DELETE",
      expectedStatus: 204,
    }),

  previewInviteLink: (code: string) =>
    request<InviteLinkPreviewDto>(`/api/v2/invite-links/${encodeURIComponent(code)}`),

  joinByInviteLink: (code: string) =>
    request<JoinByInviteLinkResponse>(`/api/v2/invite-links/${encodeURIComponent(code)}/join`, { method: "POST" }),

  /** 改密码：成功后本机保存新登录，其它设备的登录失效（云端 account_security_v1）。 */
  changePassword: (body: ChangePasswordRequest) =>
    request<{ user: CurrentUserDto; expiresAt: string }>("/api/v2/auth/password", { method: "POST", body }),

  // 项目成员（项目成员与角色 4.1）：名单所有成员可见；加人、改角色、移除只给管理员；userId 是自己时 DELETE 为退出。
  listProjectMembers: (projectId: string) =>
    request<ListProjectMembersResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/members`),

  addProjectMember: (projectId: string, body: AddProjectMemberRequest) =>
    request<ProjectMemberDto>(`/api/v2/projects/${encodeURIComponent(projectId)}/members`, {
      method: "POST",
      body,
    }),

  updateProjectMember: (projectId: string, userId: string, body: UpdateProjectMemberRequest) =>
    request<ProjectMemberDto>(
      `/api/v2/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userId)}`,
      { method: "PATCH", body },
    ),

  removeProjectMember: (projectId: string, userId: string) =>
    request<void>(
      `/api/v2/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userId)}`,
      { method: "DELETE", expectedStatus: 204 },
    ),

  // 团队运维账号（技术设计 4.5、第七节）：账号、分配、使用记录、传输情况一比一转发到云端；查看密码与测试连接是本机的。
  getOpsTransport: () => request<OpsTransportDto>("/api/v2/ops/transport"),

  listOpsAccounts: (projectId: string) =>
    request<ListOpsAccountsResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/ops-accounts`),

  createOpsAccount: (projectId: string, body: CreateOpsAccountRequest) =>
    request<OpsAccountDto>(`/api/v2/projects/${encodeURIComponent(projectId)}/ops-accounts`, { method: "POST", body }),

  updateOpsAccount: (accountId: string, body: UpdateOpsAccountRequest) =>
    request<OpsAccountDto>(`/api/v2/ops-accounts/${encodeURIComponent(accountId)}`, { method: "PATCH", body }),

  deleteOpsAccount: (accountId: string) =>
    request<void>(`/api/v2/ops-accounts/${encodeURIComponent(accountId)}`, { method: "DELETE", expectedStatus: 204 }),

  putOpsAccountAssignments: (accountId: string, userIds: string[]) =>
    request<PutOpsAccountAssignmentsResponse>(`/api/v2/ops-accounts/${encodeURIComponent(accountId)}/assignments`, {
      method: "PUT",
      body: { userIds },
    }),

  /** 查看密码：现取一次，云端记一条「查看密码」；返回的凭据只放在组件状态里，到点清掉。 */
  revealOpsAccount: (accountId: string) =>
    request<OpsRevealResponseDto>(`/api/v2/ops-accounts/${encodeURIComponent(accountId)}/reveal`, { method: "POST" }),

  /** 测试连接：在这台电脑上连一次（表单里的值，或已存账号的凭据）。 */
  testOpsConnection: (body: OpsTestConnectionRequest) =>
    request<OpsTestConnectionResultDto>("/api/v2/ops-accounts/test", { method: "POST", body }),

  listOpsUsage: (projectId: string, query: ListOpsUsageQuery = {}) =>
    request<ListOpsUsageResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/ops-usage${queryString({ ...query })}`),

  /** 记下「读到这儿了」（个人状态，打开需求详情时调用）。 */
  markRequirementRead: (requirementId: string, body: { upTo?: string } = {}) =>
    request<void>(`/api/v2/requirements/${encodeURIComponent(requirementId)}/read`, {
      method: "PUT",
      body,
      expectedStatus: 204,
    }),

  updateRequirement: (requirementId: string, body: UpdateRequirementRequest) =>
    request<RequirementListItemDto>(
      `/api/v2/requirements/${encodeURIComponent(requirementId)}`,
      { method: "PATCH", body },
    ),

  listRequirementComments: (
    requirementId: string,
    query: { cursor?: string; limit?: number } = {},
  ) =>
    request<ListCommentsResponse>(
      `/api/v2/requirements/${encodeURIComponent(requirementId)}/comments${queryString(query)}`,
    ),

  createRequirementComment: (requirementId: string, body: CreateCommentRequest) =>
    request<RequirementsCommentDto>(
      `/api/v2/requirements/${encodeURIComponent(requirementId)}/comments`,
      { method: "POST", body },
    ),

  listRequirementsAudit: (
    query: {
      resourceId?: string;
      resourceType?: AuditResourceType;
      projectId?: string;
      cursor?: string;
      limit?: number;
    } = {},
  ) =>
    request<ListAuditResponse>(`/api/v2/audit${queryString(query)}`),

  getProjectStats: (projectId: string, query: ProjectStatsQuery) =>
    request<ProjectStatsResponse>(
      `/api/v2/projects/${encodeURIComponent(projectId)}/stats${queryString({
        window: query.window,
        tz: query.tz,
      })}`,
    ),

  getMyWorkbench: () => request<MyWorkbenchResponse>("/api/v2/my/workbench"),

  /** 服务端「需要我」统一汇总（待批准、失败回合、待验收委派、待处理评审、讨论 @ 我、改动提案）。 */
  attention: () => request<AttentionResponse>("/api/v1/attention"),

  /** 「进行中」看板（进行中看板与会话完成提醒）：候选会话与它们的在跑、需要我、未读、标记与备注。 */
  desk: () => request<ListDeskResponse>("/api/v1/desk"),
  /** 看板的全局状态流（SSE）：快照、单项更新、提醒、「需要我」变化。 */
  deskEventsUrl: () => withLocaleParam("/api/v1/desk/events"),
  /** 窗口在前台、这个会话开着：记为看过。 */
  markSessionSeen: (sessionId: string) =>
    request<void>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/seen`, { method: "POST", expectedStatus: 204 }),
  /** 手动标为未读 / 已读。 */
  setSessionUnread: (sessionId: string, unread: boolean) =>
    request<void>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/unread`, {
      method: "PUT",
      body: { unread } satisfies UpdateSessionUnreadRequest,
      expectedStatus: 204,
    }),
  /** 全部标为已读。 */
  markAllSessionsSeen: () => request<{ sessionIds: string[] }>("/api/v1/desk/seen-all", { method: "POST" }),
  /** 批量改「进行中」看板卡片状态（active/parked/done 同时记看过；unread 清标记并标未读）。 */
  setDeskState: (body: BatchSetDeskStateRequest) =>
    request<BatchSetDeskStateResponse>("/api/v1/desk/state", { method: "POST", body }),

  /** 网页推送（只对远程配对设备开放）：获取 VAPID 公钥、登记/更新订阅、关闭推送、测试推送。 */
  pushVapidPublicKey: () => request<PushVapidPublicKeyResponse>("/api/v1/push/vapid-public-key"),
  putPushSubscription: (body: UpsertPushSubscriptionRequest) =>
    request<PushSubscriptionResponse>("/api/v1/push/subscription", { method: "PUT", body }),
  deletePushSubscription: () =>
    request<void>("/api/v1/push/subscription", { method: "DELETE", expectedStatus: 204 }),
  sendTestPush: () => request<PushTestResponse>("/api/v1/push/test", { method: "POST" }),

  listRequirementAttachments: (requirementId: string) =>
    request<ListAttachmentsResponse>(
      `/api/v2/requirements/${encodeURIComponent(requirementId)}/attachments`,
    ),

  listArtifactVersions: (requirementId: string) =>
    request<ListArtifactVersionsResponse>(
      `/api/v2/requirements/${encodeURIComponent(requirementId)}/artifact-versions`,
    ),

  getArtifactVersion: (versionId: string) =>
    request<ArtifactVersionDetailDto>(
      `/api/v2/artifact-versions/${encodeURIComponent(versionId)}`,
    ),

  artifactVersionFileDownloadUrl: (versionId: string, fileId: string) =>
    `/api/v2/artifact-versions/${encodeURIComponent(versionId)}/files/${encodeURIComponent(fileId)}/content`,

  uploadRequirementAttachment: (
    requirementId: string,
    file: File,
    idempotencyKey: string,
    onProgress: (percent: number) => void,
    signal?: AbortSignal,
  ) => uploadRequirementAttachment(
    requirementId,
    file,
    idempotencyKey,
    onProgress,
    signal,
  ),

  requirementAttachmentDownloadUrl: (attachmentId: string) =>
    `/api/v2/attachments/${encodeURIComponent(attachmentId)}/content`,

  deleteRequirementAttachment: (attachmentId: string) =>
    request<AttachmentMutationResponse>(
      `/api/v2/attachments/${encodeURIComponent(attachmentId)}/content`,
      { method: "DELETE" },
    ),

  /** 需求与房间的推送流（EventSource 带不了请求头，界面语言放在地址上；每次重连都按当时的语言重新拼）。 */
  requirementsEventsUrl: () => withLocaleParam("/api/v2/events"),

  listRequirementsMappings: () =>
    request<{ items: RequirementsWorkspaceMappingDto[] }>("/api/v2/project-mappings"),

  saveRequirementsMapping: (projectId: string, rootPath: string) =>
    request<RequirementsWorkspaceMappingDto>(
      `/api/v2/projects/${encodeURIComponent(projectId)}/workspace-mapping`,
      { method: "PUT", body: { rootPath } },
    ),

  listLocalDirs: (path?: string, options: { hidden?: boolean; signal?: AbortSignal } = {}) =>
    request<LocalDirectoryListingDto>(
      `/api/v2/local/dirs${queryString({
        ...(path === undefined ? {} : { path }),
        ...(options.hidden === true ? { hidden: "1" } : {}),
      })}`,
      options.signal === undefined ? {} : { signal: options.signal },
    ),

  inspectLocalDir: (path: string, options: { signal?: AbortSignal } = {}) =>
    request<LocalPathInspectionDto>(
      `/api/v2/local/dirs/inspect${queryString({ path })}`,
      options.signal === undefined ? {} : { signal: options.signal },
    ),

  /** pr5：试一个**尚未保存**的需求服务地址，不写入任何配置。 */
  testRequirementsSettings: (baseUrl: string) =>
    request<{ baseUrl: string; reachable: boolean; message: string; version: string | null; features?: string[] }>(
      "/api/v2/requirements/settings/test",
      { method: "POST", body: { baseUrl } },
    ),

  /** pr5：`verify=1` 只读复验各映射目录的存在性与 R/W/X，无副作用。 */
  listRequirementsMappingsVerified: () =>
    request<{
      items: (RequirementsWorkspaceMappingDto & {
        verification: WorkspaceMappingVerification;
      })[];
    }>("/api/v2/project-mappings?verify=1"),

  /** pr5：用系统编辑器打开 `CODEX_HOME/config.toml`；目标由服务端固定，不接受任意路径。 */
  openCodexConfigFile: () =>
    request<{ opened: boolean; path: string }>("/api/v1/codex/config-file/open", {
      method: "POST",
      body: {},
    }),

  /** pr14：用当前或草稿代理试连模型网关；401 表示网关可达仅缺凭据。 */
  testProxySettings: (draft: {
    httpProxy?: string;
    httpsProxy?: string;
    allProxy?: string;
    noProxy?: string;
  }) =>
    request<ProxyConnectivityDto>("/api/v1/settings/proxy/test", { method: "POST", body: draft }),

  removeRequirementsMapping: (projectId: string) =>
    request(
      `/api/v2/projects/${encodeURIComponent(projectId)}/workspace-mapping`,
      { method: "DELETE", expectedStatus: 204 },
    ),

  createRequirementsSession: (requirementId: string, start: SessionStartOptions = {}) =>
    request<SessionDto>(
      `/api/v2/requirements/${encodeURIComponent(requirementId)}/sessions`,
      { method: "POST", body: { ...start } },
    ),

  createRequirementsProjectSession: (projectId: string, start: SessionStartOptions = {}) =>
    request<SessionDto>(
      `/api/v2/projects/${encodeURIComponent(projectId)}/sessions`,
      { method: "POST", body: { ...start } },
    ),

  /** 从 Lark 的一行开会话（需求看板接入 Lark X4）：旧表的行带上它自己的 base / table；没登录 Lark 也能开（R27）。 */
  createLarkRecordSession: (projectId: string, recordId: string, start: SessionStartOptions = {}, at: { baseToken?: string; tableId?: string } = {}) =>
    request<SessionDto>(
      `/api/v2/projects/${encodeURIComponent(projectId)}/lark/records/${encodeURIComponent(recordId)}/sessions`,
      { method: "POST", body: { ...start, ...(at.baseToken === undefined ? {} : { baseToken: at.baseToken }), ...(at.tableId === undefined ? {} : { tableId: at.tableId }) } },
    ),

  listRequirementsSessions: (projectId: string) =>
    request<{ items: RequirementsSessionReferenceDto[] }>(
      `/api/v2/projects/${encodeURIComponent(projectId)}/sessions`,
    ),

  listProjects: () => request<ListProjectsResponse>("/api/v1/projects"),

  createProject: (rootPath: string, name?: string) =>
    request<ProjectDto>("/api/v1/projects", {
      method: "POST",
      body: { rootPath, ...(name ? { name } : {}) },
    }),

  listSessions: (projectId: string) =>
    request<ListSessionsResponse>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/sessions?state=all`,
    ),

  createSession: (
    projectId: string,
    title: string,
    options: { purpose?: CreateSessionRequest["purpose"] } = {},
  ) =>
    request<SessionDto>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/sessions`,
      {
        method: "POST",
        body: {
          title,
          ...(options.purpose ? { purpose: options.purpose } : {}),
        },
      },
    ),

  /**
   * 本机会话列表（P3b）：按最后活动时间倒序，带项目、关联需求、最后一句与运行态。
   * 带 remoteProjectId 只列这个项目的会话，不带则跨本机所有项目。
   */
  listAllSessions: (
    query: {
      state?: "active" | "archived" | "all";
      kind?: SessionKind;
      remoteProjectId?: string;
      cursor?: string;
      limit?: number;
    } = {},
    options: { signal?: AbortSignal } = {},
  ) =>
    request<ListAllSessionsResponse>(
      `/api/v1/sessions${queryString({
        ...(query.state === undefined ? {} : { state: query.state }),
        // 不带 kind = 普通会话；room_task = 房间共享 Agent 在本机执行任务的会话（所有者视角）。
        ...(query.kind === undefined ? {} : { kind: query.kind }),
        ...(query.remoteProjectId === undefined ? {} : { remoteProjectId: query.remoteProjectId }),
        ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
        ...(query.limit === undefined ? {} : { limit: String(query.limit) }),
      })}`,
      options.signal === undefined ? {} : { signal: options.signal },
    ),

  /** 会话列表的置顶（会话列表按来源分组与置顶）：普通会话按会话、需求会话按整条需求；只存本机。 */
  listSessionPins: (options: { signal?: AbortSignal } = {}) =>
    request<ListSessionPinsResponse>("/api/v1/session-pins", options.signal === undefined ? {} : { signal: options.signal }),

  // 代理把空请求按 chunked 转发时，Fastify 会因缺少 Content-Type 返回 415。显式发送合法的空 JSON 对象。
  pinSessionListItem: (kind: SessionPinKind, targetId: string) =>
    request<SessionPinDto>(`/api/v1/session-pins/${encodeURIComponent(kind)}/${encodeURIComponent(targetId)}`, { method: "PUT", body: {} }),

  unpinSessionListItem: (kind: SessionPinKind, targetId: string) =>
    request(`/api/v1/session-pins/${encodeURIComponent(kind)}/${encodeURIComponent(targetId)}`, { method: "DELETE", body: {}, expectedStatus: 204 }),

  /** 会话列表的标记与备注（会话列表标记与备注卡片）：会话与需求组的卡住 / 搁置 / 已完成和备注；只存本机，以最后一次保存为准。 */
  listSessionMarks: (options: { signal?: AbortSignal } = {}) =>
    request<ListSessionMarksResponse>("/api/v1/session-marks", options.signal === undefined ? {} : { signal: options.signal }),

  /** 改标记 / 备注：不传的字段不改；备注被别处改过时照样保存，返回被盖掉的那一版。 */
  updateSessionMark: (kind: SessionMarkKind, targetId: string, body: UpdateSessionMarkRequest) =>
    request<UpdateSessionMarkResponse>(`/api/v1/session-marks/${encodeURIComponent(kind)}/${encodeURIComponent(targetId)}`, { method: "PUT", body }),

  /**
   * 项目记忆（ADR-0028）：只存本机、按远程项目分。个人数据，以最后一次写为准；重名不拒绝（回包里 renamedFrom 带回原名）。
   */
  getProjectMemory: (projectId: string, options: { signal?: AbortSignal } = {}) =>
    request<ProjectMemoryResponse>(`/api/v1/project-memory/${encodeURIComponent(projectId)}`, options.signal === undefined ? {} : { signal: options.signal }),
  updateProjectMemorySettings: (projectId: string, body: UpdateProjectMemorySettingsRequest) =>
    request<ProjectMemorySettingsDto>(`/api/v1/project-memory/${encodeURIComponent(projectId)}/settings`, { method: "PUT", body }),
  createProjectMemory: (projectId: string, body: SaveProjectMemoryRequest) =>
    request<SaveProjectMemoryResponse>(`/api/v1/project-memory/${encodeURIComponent(projectId)}/items`, { method: "POST", body }),
  updateProjectMemory: (projectId: string, id: string, body: SaveProjectMemoryRequest) =>
    request<SaveProjectMemoryResponse>(`/api/v1/project-memory/${encodeURIComponent(projectId)}/items/${encodeURIComponent(id)}`, { method: "PATCH", body }),
  /** 删除（可恢复）；`purge` 为 true 时永久清除一条已删除的。 */
  deleteProjectMemory: (projectId: string, id: string, options: { purge?: boolean } = {}) =>
    request<void>(`/api/v1/project-memory/${encodeURIComponent(projectId)}/items/${encodeURIComponent(id)}${options.purge === true ? "?purge=1" : ""}`, { method: "DELETE", expectedStatus: 204 }),
  restoreProjectMemory: (projectId: string, id: string) =>
    request<SaveProjectMemoryResponse>(`/api/v1/project-memory/${encodeURIComponent(projectId)}/items/${encodeURIComponent(id)}/restore`, { method: "POST" }),
  /** 从 Claude Code 自带的项目记忆导入（K2-3）：预览只读来源；执行按人定的去向逐条导入。 */
  previewMemoryImport: (projectId: string, options: { signal?: AbortSignal } = {}) =>
    request<MemoryImportPreviewResponse>(
      `/api/v1/project-memory/${encodeURIComponent(projectId)}/import/claude-code`,
      options.signal === undefined ? {} : { signal: options.signal },
    ),
  runMemoryImport: (projectId: string, body: MemoryImportRequest) =>
    request<MemoryImportResponse>(`/api/v1/project-memory/${encodeURIComponent(projectId)}/import/claude-code`, { method: "POST", body }),
  listProjectMemoryRevisions: (projectId: string, id: string) =>
    request<ListProjectMemoryRevisionsResponse>(`/api/v1/project-memory/${encodeURIComponent(projectId)}/items/${encodeURIComponent(id)}/revisions`),

  /**
   * 项目知识库（ADR-0028 修订注记）：只读地清点项目本机目录里的文档、按需求编号关联；设置只存本机。
   */
  getProjectKnowledge: (projectId: string, options: { signal?: AbortSignal } = {}) =>
    request<ProjectKnowledgeResponse>(`/api/v1/project-knowledge/${encodeURIComponent(projectId)}`, options.signal === undefined ? {} : { signal: options.signal }),
  updateProjectKnowledgeSettings: (projectId: string, body: UpdateProjectKnowledgeSettingsRequest) =>
    request<ProjectKnowledgeSettingsDto>(`/api/v1/project-knowledge/${encodeURIComponent(projectId)}/settings`, { method: "PUT", body }),
  /** 知识库体检（K2-4）：只读；人点了才算。 */
  getKnowledgeHealth: (projectId: string) => request<KnowledgeHealthResponse>(`/api/v1/project-knowledge/${encodeURIComponent(projectId)}/health`),
  /** 文档结构脚手架：先看要建什么（不写任何东西）。 */
  planKnowledgeScaffold: (projectId: string, body: KnowledgeScaffoldRequest) =>
    request<KnowledgeScaffoldPlanResponse>(`/api/v1/project-knowledge/${encodeURIComponent(projectId)}/scaffold/plan`, { method: "POST", body }),
  /** 生成文档结构：只新建、不覆盖。 */
  applyKnowledgeScaffold: (projectId: string, body: KnowledgeScaffoldRequest) =>
    request<KnowledgeScaffoldResult>(`/api/v1/project-knowledge/${encodeURIComponent(projectId)}/scaffold`, { method: "POST", body }),
  /** 内置的工作方式（K3）给人看的说明：规则全文与内置 Skill（按界面语言）。 */
  getPlaybookInfo: () => request<PlaybookInfoResponse>("/api/v1/playbook"),
  /** 该收尾的需求（概览页的知识库卡片）：看板上已结束而文档还没标结束的。 */
  getKnowledgePendingWrapUp: (projectId: string, options: { signal?: AbortSignal } = {}) =>
    request<KnowledgePendingWrapUpResponse>(
      `/api/v1/project-knowledge/${encodeURIComponent(projectId)}/pending-wrap-up`,
      options.signal === undefined ? {} : { signal: options.signal },
    ),
  /** 知识库和远端差多少（K2-5）：读本机 git，不联网。 */
  getKnowledgeSync: (projectId: string, options: { signal?: AbortSignal } = {}) =>
    request<KnowledgeSyncDto>(`/api/v1/project-knowledge/${encodeURIComponent(projectId)}/sync`, options.signal === undefined ? {} : { signal: options.signal }),
  /** 核对远端：联网取一次远端的最新情况（git fetch）。没核对上也回 200，原因在 failure 里。 */
  fetchKnowledgeRemote: (projectId: string) =>
    request<KnowledgeSyncFetchResponse>(`/api/v1/project-knowledge/${encodeURIComponent(projectId)}/sync/fetch`, { method: "POST" }),
  getKnowledgeDoc: (projectId: string, path: string, options: { signal?: AbortSignal } = {}) =>
    request<KnowledgeDocContentResponse>(
      `/api/v1/project-knowledge/${encodeURIComponent(projectId)}/doc?path=${encodeURIComponent(path)}`,
      options.signal === undefined ? {} : { signal: options.signal },
    ),

  /** 会话列表的拖动排序（会话列表拖动排序）：按项目记每一处人排的顺序；只存本机，以最后一次写为准。 */
  listSessionListOrder: (projectId: string, options: { signal?: AbortSignal } = {}) =>
    request<ListSessionListOrderResponse>(
      `/api/v1/session-list-order?projectId=${encodeURIComponent(projectId)}`,
      options.signal === undefined ? {} : { signal: options.signal },
    ),

  /** 整处重写这一处的顺序。 */
  putSessionListOrder: (body: PutSessionListOrderRequest) =>
    request<SessionListOrderDto>("/api/v1/session-list-order", { method: "PUT", body }),

  /** 恢复默认顺序：清掉这一处；不给 container 清掉整个项目。 */
  clearSessionListOrder: (projectId: string, container?: string) =>
    request(
      `/api/v1/session-list-order?projectId=${encodeURIComponent(projectId)}${container === undefined ? "" : `&container=${encodeURIComponent(container)}`}`,
      { method: "DELETE", expectedStatus: 204 },
    ),

  listRunStatus: (projectId: string) =>
    request<SessionRunStatusResponse>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/sessions/run-status`,
    ),

  getSession: (sessionId: string) =>
    request<SessionDto>(`/api/v1/sessions/${encodeURIComponent(sessionId)}`),

  /** 本机运行面板（多 Agent 协作 S8）。 */
  schedulerSnapshot: (options: { signal?: AbortSignal } = {}) =>
    request<SchedulerSnapshotDto>("/api/v1/scheduler", options.signal === undefined ? {} : { signal: options.signal }),
  promoteSchedulerItem: (itemId: string) =>
    request<SchedulerSnapshotDto>(`/api/v1/scheduler/${encodeURIComponent(itemId)}/promote`, { method: "POST", body: {} }),
  cancelSchedulerItem: (itemId: string) =>
    request<SchedulerSnapshotDto>(`/api/v1/scheduler/${encodeURIComponent(itemId)}/cancel`, { method: "POST", body: {} }),

  /** 委派（多 Agent 协作 S8）。 */
  listDelegations: (sessionId: string) =>
    request<{ items: DelegationDto[] }>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/delegations`),
  startDelegation: (sessionId: string, body: StartDelegationRequest) =>
    request<DelegationDto>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/delegations`, { method: "POST", body }),
  cancelDelegation: (delegationId: string) =>
    request<DelegationDto>(`/api/v1/delegations/${encodeURIComponent(delegationId)}/cancel`, { method: "POST", body: {} }),
  cancelAllDelegations: (sessionId: string) =>
    request<{ items: DelegationDto[] }>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/delegations/cancel-all`, { method: "POST", body: {} }),

  /** 并行试做（多 Agent 协作 S10）。 */
  /** 发起前检查只看本机项目：从 Lark 的一行发起时也只按所属项目查（不在检查时建锚点、读 Lark，与本机服务一致）。 */
  trialPrecheck: (target: TrialTarget) =>
    request<TrialPrecheckDto>(
      `/api/v1/trials/precheck?${"remoteRequirementId" in target ? `remoteRequirementId=${encodeURIComponent(target.remoteRequirementId)}` : `remoteProjectId=${encodeURIComponent(target.remoteProjectId)}`}`,
    ),
  startTrial: (body: StartTrialRequest) => request<TrialDto>("/api/v1/trials", { method: "POST", body }),
  getTrial: (trialId: string, options: { signal?: AbortSignal } = {}) =>
    request<TrialDto>(`/api/v1/trials/${encodeURIComponent(trialId)}`, options.signal === undefined ? {} : { signal: options.signal }),
  trialOfSession: (sessionId: string) => request<{ trialId: string | null }>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/trial`),
  adoptTrial: (trialId: string, body: AdoptTrialRequest) => request<TrialDto>(`/api/v1/trials/${encodeURIComponent(trialId)}/adopt`, { method: "POST", body }),
  /** forceBranches：确认对话框写明「没合并的提交会丢」且勾上的版本（只有它们的分支用 -D 删）。 */
  cleanupTrial: (trialId: string, entryIds: string[], forceBranches: string[] = []) =>
    request<TrialDto>(`/api/v1/trials/${encodeURIComponent(trialId)}/cleanup`, { method: "POST", body: { entryIds, forceBranches } }),
  trialRepo: (trialId: string) => request<TrialRepoStateDto>(`/api/v1/trials/${encodeURIComponent(trialId)}/repo`),

  /** 共享对象草稿与团队共享（多 Agent 协作 S11）。 */
  getSessionAiRules: (sessionId: string) => request<SessionAiRulesDto>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/ai-rules`),
  applySessionAiRules: (sessionId: string, version: number) =>
    request<SessionAiRulesDto>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/ai-rules/apply`, { method: "POST", body: { version } }),
  getAiActivityReporting: (sessionId: string) => request<{ enabled: boolean }>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/ai-activity-reporting`),
  setAiActivityReporting: (sessionId: string, enabled: boolean) =>
    request<{ enabled: boolean }>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/ai-activity-reporting`, { method: "PUT", body: { enabled } }),
  listSessionRounds: (sessionId: string) => request<{ items: SessionRoundSummaryDto[] }>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/rounds`),
  listSharedDrafts: (sessionId: string) => request<{ items: SharedDraftDto[] }>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/shared-drafts`),
  createSnapshotDraft: (sessionId: string, rounds: number[]) =>
    request<SharedDraftDto>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/snapshot`, { method: "POST", body: { rounds }, expectedStatus: 201 }),
  createReviewDraft: (reviewId: string) => request<SharedDraftDto>(`/api/v1/reviews/${encodeURIComponent(reviewId)}/draft`, { method: "POST", body: {}, expectedStatus: 201 }),
  getSharedDraft: (draftId: string) => request<SharedDraftDto>(`/api/v1/shared-drafts/${encodeURIComponent(draftId)}`),
  updateSharedDraft: (draftId: string, body: UpdateSharedDraftRequest) =>
    request<SharedDraftDto>(`/api/v1/shared-drafts/${encodeURIComponent(draftId)}`, { method: "PUT", body }),
  /** expectedUpdatedAt：预览时的版本；之后变了服务端回 409 不发（发布不可逆）。 */
  publishSharedDraft: (draftId: string, expectedUpdatedAt?: number) =>
    request<SharedDraftDto>(`/api/v1/shared-drafts/${encodeURIComponent(draftId)}/publish`, { method: "POST", body: expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt } }),
  createManualHandoff: (sessionId: string) => request<SharedDraftDto>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/handoff`, { method: "POST", body: {}, expectedStatus: 201 }),
  discardSharedDraft: (draftId: string) => request<SharedDraftDto>(`/api/v1/shared-drafts/${encodeURIComponent(draftId)}/discard`, { method: "POST", body: {} }),
  listSharedItems: (requirementId: string) => request<ListSharedItemsResponse>(`/api/v2/requirements/${encodeURIComponent(requirementId)}/shared-items`),
  /** 挂在需求上的回需求版，挂在外部条目（Lark 的一行）上的回外部条目版（需求看板接入 Lark X5）。 */
  getSharedItem: (itemId: string) => request<AnySharedItemDetailDto>(`/api/v2/shared-items/${encodeURIComponent(itemId)}`),
  retractSharedItem: (itemId: string) => request<AnySharedItemDetailDto>(`/api/v2/shared-items/${encodeURIComponent(itemId)}/retract`, { method: "POST", body: {} }),
  listAiActivity: (requirementId: string) => request<ListAiActivityResponse>(`/api/v2/requirements/${encodeURIComponent(requirementId)}/ai-activity`),
  /** 外部条目（Lark 的一行）上的共享对象与协作记录（X5）。 */
  listExternalSharedItems: (externalItemId: string) =>
    request<ListExternalSharedItemsResponse>(`/api/v2/external-items/${encodeURIComponent(externalItemId)}/shared-items`),
  listExternalAiActivity: (externalItemId: string) =>
    request<ListExternalAiActivityResponse>(`/api/v2/external-items/${encodeURIComponent(externalItemId)}/ai-activity`),
  getProjectAiRules: (projectId: string) => request<ProjectAiRulesDto>(`/api/v2/projects/${encodeURIComponent(projectId)}/ai-rules`),
  listProjectAiRulesVersions: (projectId: string) => request<ListProjectAiRulesVersionsResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/ai-rules/versions`),
  getProjectAiRulesVersion: (projectId: string, version: number) =>
    request<ProjectAiRulesVersionDetailDto>(`/api/v2/projects/${encodeURIComponent(projectId)}/ai-rules/versions/${String(version)}`),
  /** baseVersion：开始编辑时看到的版本，只用来检测（回包列出这期间别人存过的版本），不拒绝。 */
  saveProjectAiRules: (projectId: string, content: string, baseVersion?: number) =>
    request<SaveProjectAiRulesResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/ai-rules`, {
      method: "PUT",
      body: { content, ...(baseVersion === undefined ? {} : { baseVersion }) },
    }),

  /** 交叉评审（多 Agent 协作 S9）。 */
  listReviews: (sessionId: string) =>
    request<{ items: ReviewDto[] }>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/reviews`),
  startReview: (sessionId: string, body: StartReviewRequest) =>
    request<ReviewDto>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/reviews`, { method: "POST", body }),
  applyReview: (reviewId: string, findingIds: string[]) =>
    request<ReviewDto>(`/api/v1/reviews/${encodeURIComponent(reviewId)}/apply`, { method: "POST", body: { findingIds } }),
  cancelReview: (reviewId: string) =>
    request<ReviewDto>(`/api/v1/reviews/${encodeURIComponent(reviewId)}/cancel`, { method: "POST", body: {} }),
  handbackDelegation: (delegationId: string) =>
    request<DelegationDto>(`/api/v1/delegations/${encodeURIComponent(delegationId)}/handback`, { method: "POST", body: {} }),

  // 主理与执行（ADR-0029）：人下结论、重新派、让它补交回单 / 接着做、验收面板的改动、委派记录、画像、分工。
  verdictDelegation: (delegationId: string, body: DelegationVerdictRequest) =>
    request<DelegationDto>(`/api/v1/delegations/${encodeURIComponent(delegationId)}/verdict`, { method: "POST", body }),
  redoDelegation: (delegationId: string, body: RedoDelegationRequest) =>
    request<DelegationDto>(`/api/v1/delegations/${encodeURIComponent(delegationId)}/redo`, { method: "POST", body }),
  nudgeDelegation: (delegationId: string, kind: "submit" | "continue") =>
    request<DelegationDto>(`/api/v1/delegations/${encodeURIComponent(delegationId)}/nudge`, { method: "POST", body: { kind } }),
  revertDelegationMerge: (delegationId: string) =>
    request<DelegationDto>(`/api/v1/delegations/${encodeURIComponent(delegationId)}/revert-merge`, { method: "POST", body: {} }),
  listDelegationBranches: () => request<DelegationBranchListDto>("/api/v1/delegation-branches"),
  deleteDelegationBranches: (ids: string[]) => request<DelegationBranchListDto>("/api/v1/delegation-branches/delete", { method: "POST", body: { ids } }),
  delegatedBy: (sessionId: string) => request<{ item: DelegatedByDto | null }>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/delegated-by`),
  /** 主理会话成员栏（R4）：这一组的上级会话、主理与各执行 Agent 及其任务；传子会话 id 时返回上级那一组。 */
  sessionMembers: (sessionId: string, options: { signal?: AbortSignal } = {}) =>
    request<SessionMembersDto>(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/members`,
      options.signal === undefined ? {} : { signal: options.signal },
    ),
  delegationChanges: (delegationId: string) =>
    request<DelegationChangesDto>(`/api/v1/delegations/${encodeURIComponent(delegationId)}/changes`),
  listDelegationRecords: (query: { agentId: string; model: string }) =>
    request<DelegationRecordListDto>(`/api/v1/delegation-records?agentId=${encodeURIComponent(query.agentId)}&model=${encodeURIComponent(query.model)}`),
  updateDelegationRecord: (recordId: string, body: UpdateDelegationRecordRequest) =>
    request<DelegationRecordDto>(`/api/v1/delegation-records/${encodeURIComponent(recordId)}`, { method: "PATCH", body }),
  agentProfile: (agentId: string, model?: string) =>
    request<AgentProfileDto>(`/api/v1/agents/${encodeURIComponent(agentId)}/profile${model === undefined ? "" : `?model=${encodeURIComponent(model)}`}`),
  setProfileTier: (agentId: string, body: SetProfileTierRequest) =>
    request<AgentProfileDto>(`/api/v1/agents/${encodeURIComponent(agentId)}/profile/tiers`, { method: "PUT", body }),
  createProfileEntry: (agentId: string, body: CreateProfileEntryRequest) =>
    request<AgentProfileEntryDto>(`/api/v1/agents/${encodeURIComponent(agentId)}/profile/entries`, { method: "POST", body }),
  updateProfileEntry: (entryId: string, body: UpdateProfileEntryRequest) =>
    request<AgentProfileEntryDto>(`/api/v1/agent-profile-entries/${encodeURIComponent(entryId)}`, { method: "PATCH", body }),
  profileEntryHistory: (entryId: string) => request<{ items: ProfileEntryHistoryDto[] }>(`/api/v1/agent-profile-entries/${encodeURIComponent(entryId)}/history`),
  restoreProfileEntry: (entryId: string, historyId: string) =>
    request<AgentProfileEntryDto>(`/api/v1/agent-profile-entries/${encodeURIComponent(entryId)}/restore`, { method: "POST", body: { historyId } }),
  setProfileEntryTrial: (entryId: string, on: boolean) =>
    request<AgentProfileEntryDto>(`/api/v1/agent-profile-entries/${encodeURIComponent(entryId)}/trial`, { method: "PUT", body: { on } }),
  decideProfileSuggestion: (suggestionId: string, accept: boolean) =>
    request<AgentProfileEntryDto>(`/api/v1/agent-profile-suggestions/${encodeURIComponent(suggestionId)}/${accept ? "accept" : "ignore"}`, { method: "POST" }),
  exportAgentProfile: (agentId: string, model: string) =>
    request<{ markdown: string }>(`/api/v1/agents/${encodeURIComponent(agentId)}/profile/export?model=${encodeURIComponent(model)}`),
  setSessionWorkMode: (sessionId: string, body: SetSessionWorkModeRequest) =>
    request<SessionDto>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/work-mode`, { method: "PUT", body }),

  /** 交给另一个 Agent 接着做（多 Agent 协作 S7）：同一需求 / 项目下开新会话并记下接续关系。 */
  continueSession: (sessionId: string, body: SessionStartOptions) =>
    request<SessionDto>(`/api/v2/sessions/${encodeURIComponent(sessionId)}/continue`, { method: "POST", body }),

  /**
   * 会话历史的一页（紧凑、从新到旧分页）：不给 before 取 after 之后的最新一页，
   * 给了 before 取（after，before）里最新的一页。见 session/history-loader.ts。
   */
  sessionEventsHistory: (
    sessionId: string,
    input: { after: number; before?: number; limit: number },
    options: { signal?: AbortSignal } = {},
  ) =>
    request<SessionEventsHistoryPage>(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/events/history${queryString({
        after: String(input.after),
        ...(input.before === undefined ? {} : { before: String(input.before) }),
        limit: String(input.limit),
      })}`,
      options.signal === undefined ? {} : { signal: options.signal },
    ),

  /** 后写生效（ADR-0004）：不带 If-Match。 */
  updateSession: (sessionId: string, body: UpdateSessionRequest) =>
    request<SessionDto>(`/api/v1/sessions/${encodeURIComponent(sessionId)}`, {
      method: "PATCH",
      body,
    }),

  /** withChildren：连带删除往下的会话（委派、接着做；需求 R11）。 */
  deleteSession: (sessionId: string, options: { withChildren?: boolean } = {}) =>
    request<void>(`/api/v1/sessions/${encodeURIComponent(sessionId)}${options.withChildren === true ? "?withChildren=true" : ""}`, {
      method: "DELETE",
      expectedStatus: 204,
    }),

  sendMessage: (sessionId: string, body: SendMessageRequest) =>
    request<SendMessageAccepted>(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/messages`,
      { method: "POST", body },
    ),

  /** 会话关联的 SuDuo 上下文（需求 / 项目 / 无，新版或旧版需求会话）。 */
  getSessionContext: (sessionId: string) =>
    request<SessionContextDto>(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/context`,
    ),

  /** PR3：传前端投影认定的运行回合，不再让服务端从账本猜唯一运行回合。 */
  interrupt: (sessionId: string, body: InterruptRequest = {}) =>
    request<InterruptAccepted>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/interrupt`, {
      method: "POST",
      body,
    }),

  listApprovals: (sessionId: string, status = "pending") =>
    request<ListApprovalsResponse>(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/approvals?status=${status}`,
    ),

  /** optionId：卡上带选项（ADR-0014 中立字段）时，用户点的那个选项。 */
  decideApproval: (approvalId: string, decision: ApprovalDecision, optionId?: string) =>
    request<ApprovalDto>(
      `/api/v1/approvals/${encodeURIComponent(approvalId)}/decision`,
      { method: "POST", body: { decision, ...(optionId === undefined ? {} : { optionId }) } },
    ),

  /** sessionId：会话页带上，会话在独立工作目录（并行试做的 worktree）里干活时按那个目录列（下同）。 */
  listFiles: (projectId: string, path = "", sessionId?: string) =>
    request<ListFilesResponse>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/files?path=${encodeURIComponent(path)}${sessionParam(sessionId)}`,
    ),

  fileIndex: (projectId: string) =>
    request<FileIndexResponse>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/files/index`,
    ),

  /** line 只对 vscode 生效：打开后跳到这一行。 */
  openFile: (projectId: string, path: string, mode: SystemOpenTarget, line?: number | null, sessionId?: string) =>
    request(`/api/v1/projects/${encodeURIComponent(projectId)}/files/open`, {
      method: "POST",
      body: { path, mode, ...(line === undefined || line === null ? {} : { line }), ...(sessionId === undefined ? {} : { sessionId }) },
      expectedStatus: 204,
    }),

  /** 批量确认项目内的文件与目录是否存在（会话回答里的路径要不要变成链接）；一次最多 200 条。 */
  existingFiles: (projectId: string, paths: readonly string[], sessionId?: string) =>
    request<ExistingFilesResponse>(`/api/v1/projects/${encodeURIComponent(projectId)}/files/exists`, {
      method: "POST",
      body: { paths, ...(sessionId === undefined ? {} : { sessionId }) },
      // 只读查询：不带幂等键。
      idempotent: false,
    }),

  /**
   * 项目外的路径（会话回答里生成文件与项目外路径可点击）：绝对路径或 `~/` 开头。
   * 批量确认存在（一次最多 200 条）、只读预览、raw 地址、在文件管理器里显示（目录打开，文件只定位）。
   */
  existingLocalPaths: (paths: readonly string[]) =>
    request<ExistingFilesResponse>("/api/v2/local/files/exists", {
      method: "POST",
      body: { paths },
      // 只读查询：不带幂等键。
      idempotent: false,
    }),

  readLocalFile: (path: string) =>
    request<FileContentDto>(`/api/v2/local/files/content?path=${encodeURIComponent(path)}`),

  localFileRawUrl: (path: string, options?: { download?: boolean }) =>
    `/api/v2/local/files/raw?path=${encodeURIComponent(path)}${options?.download === true ? "&download=1" : ""}`,

  revealLocalPath: (path: string) =>
    request("/api/v2/local/files/reveal", {
      method: "POST",
      body: { path },
      expectedStatus: 204,
    }),

  openTargets: () =>
    request<OpenTargetsResponse>("/api/v1/system/open-targets"),

  fileRawUrl: (projectId: string, path: string, sessionId?: string, options?: { download?: boolean }) => {
    const session = sessionId === undefined || sessionId === "" ? "" : `&sessionId=${encodeURIComponent(sessionId)}`;
    const download = options?.download === true ? "&download=1" : "";
    return `/api/v1/projects/${encodeURIComponent(projectId)}/files/raw?path=${encodeURIComponent(path)}${session}${download}`;
  },

  gitStatus: (projectId: string) =>
    request<GitStatusDto>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/git/status`,
    ),

  gitInit: (projectId: string) =>
    request<GitStatusDto>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/git/init`,
      { method: "POST", body: {} },
    ),

  gitCheckpoint: (projectId: string, message?: string) =>
    request<{ checkpoint: GitCheckpointDto | null }>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/git/checkpoint`,
      { method: "POST", body: message === undefined ? {} : { message } },
    ),

  gitCheckpoints: (projectId: string) =>
    request<ListGitCheckpointsResponse>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/git/checkpoints`,
    ),

  gitRestore: (projectId: string, hash: string) =>
    request<GitStatusDto>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/git/restore`,
      { method: "POST", body: { hash } },
    ),

  gitSettings: (projectId: string, autoCheckpoint: boolean) =>
    request<GitStatusDto>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/git/settings`,
      { method: "POST", body: { autoCheckpoint } },
    ),

  getSettings: () => request<SettingsDto>("/api/v1/settings"),

  /** 0.11.0 写进 Codex 配置（config.toml）的服务商项（迁移提示；Agent 接入整合 A2 起 SuDuo 不再写 Codex 的配置）。 */
  modelProvider: () =>
    request<CodexLegacyProviderDto>("/api/v1/settings/model-provider"),

  /** 撤销 0.11.0 写进 config.toml 的服务商项（成员点「还原」时）。 */
  restoreCodexLegacyProvider: (body: RestoreCodexLegacyProviderRequest) =>
    request<RestoreCodexLegacyProviderResult>("/api/v1/settings/model-provider/restore", { method: "POST", body }),

  codexModels: () => request<CodexModelsResponse>("/api/v1/codex/models"),

  // ── 用 ChatGPT 账号登录 Codex（桌面应用 D2）：授权在系统浏览器里完成，凭据由 Codex 自己保存。
  codexAccount: () => request<CodexAccountDto>("/api/v1/codex/account"),
  startCodexLogin: () => request<CodexLoginStartDto>("/api/v1/codex/account/login", { method: "POST", body: {} }),
  codexLoginStatus: (loginId: string) => request<CodexLoginStatusDto>(`/api/v1/codex/account/login/${encodeURIComponent(loginId)}`),
  cancelCodexLogin: (loginId: string) =>
    request<CodexLoginStatusDto>(`/api/v1/codex/account/login/${encodeURIComponent(loginId)}/cancel`, { method: "POST", body: {} }),
  codexLogout: () => request<CodexAccountDto>("/api/v1/codex/account/logout", { method: "POST", body: {} }),

  // ── 远程访问（经 Cloudflare 具名隧道）：隧道状态与开关、cloudflared 路径、登录与域名、设备配对与操作记录。
  getRemoteAccess: () => request<RemoteAccessState>(REMOTE_ACCESS_PATH),
  remoteAccessEventsUrl: () => withLocaleParam(REMOTE_ACCESS_EVENTS_PATH),
  installRemoteAccessCloudflared: () =>
    request<RemoteAccessState>(REMOTE_ACCESS_CLOUDFLARED_INSTALL_PATH, { method: "POST", body: {} }),
  setRemoteAccessCloudflared: (body: RemoteAccessCloudflaredRequest) =>
    request<RemoteAccessState>(REMOTE_ACCESS_CLOUDFLARED_PATH, { method: "PUT", body }),
  startRemoteAccessLogin: () =>
    request<RemoteAccessLoginResponse>(REMOTE_ACCESS_CLOUDFLARE_LOGIN_PATH, { method: "POST", body: {} }),
  createRemoteAccessTunnel: (body: RemoteAccessTunnelRequest) =>
    request<RemoteAccessTunnelResponse>(REMOTE_ACCESS_TUNNEL_PATH, { method: "POST", body }),
  setRemoteAccessEnabled: (body: RemoteAccessEnabledRequest) =>
    request<RemoteAccessState>(REMOTE_ACCESS_ENABLED_PATH, { method: "PUT", body }),
  unbindRemoteAccess: () =>
    request<RemoteAccessUnbindResponse>(REMOTE_ACCESS_CLOUDFLARE_PATH, { method: "DELETE" }),
  createRemotePairingCode: () =>
    request<RemotePairingCodeResponse>("/api/v1/remote-access/pairing-codes", { method: "POST", body: {} }),
  listRemoteDevices: () => request<RemoteDevicesResponse>("/api/v1/remote-access/devices"),
  removeRemoteDevice: (id: string) =>
    request<void>(`/api/v1/remote-access/devices/${encodeURIComponent(id)}`, { method: "DELETE", expectedStatus: 204 }),
  getRemoteAccessKey: () => request<RemoteAccessKeyState>(REMOTE_ACCESS_KEY_PATH),
  updateRemoteAccessKey: (body: RemoteAccessKeyActionRequest) =>
    request<RemoteAccessKeyState>(REMOTE_ACCESS_KEY_PATH, { method: "POST", body }),

  // ── Lark 账号（需求看板接入 Lark X2，ADR-0023）：成员本人用设备授权码登录，令牌只在本机。
  larkConnection: () => request<LarkConnectionDto>("/api/v1/lark/connection"),
  /** 保存应用；App Secret 留空表示不改。App ID 或站点变了会先退出（K18）。 */
  putLarkApp: (body: PutLarkAppRequest) => request<LarkConnectionDto>("/api/v1/lark/app", { method: "PUT", body }),
  /** 删除应用设置（一并退出）。 */
  deleteLarkApp: () => request<LarkLogoutResponse>("/api/v1/lark/app", { method: "DELETE" }),
  /** 开始登录；已有进行中的登录就返回它（`restart: true` 才重开）。 */
  startLarkLogin: (body: StartLarkLoginRequest = {}) => request<StartLarkLoginResponse>("/api/v1/lark/login", { method: "POST", body }),
  larkLoginStatus: (loginId: string) => request<LarkLoginStatusDto>(`/api/v1/lark/login/${encodeURIComponent(loginId)}`),
  cancelLarkLogin: (loginId: string) =>
    request<LarkLoginStatusDto>(`/api/v1/lark/login/${encodeURIComponent(loginId)}/cancel`, { method: "POST", body: {} }),
  larkLogout: () => request<LarkLogoutResponse>("/api/v1/lark/logout", { method: "POST", body: {} }),

  // ── Lark 看板（需求看板接入 Lark X3）：本机以本人身份读 Lark 表；看板配置与锚点经本机一比一转发到云端。
  /** 识别粘贴的链接（表名、表、字段、视图、猜的对应、前 3 行预览）。 */
  larkInspect: (body: InspectLarkLinkRequest) => request<LarkInspectDto>("/api/v2/lark/inspect", { method: "POST", body }),
  /** 看板；`refresh` 跳过本机 30 秒缓存；`view` 覆盖接入时的视图（空串 = 不按视图）。 */
  larkBoard: (projectId: string, options: { refresh?: boolean; view?: string } = {}) => {
    const query = new URLSearchParams();
    if (options.refresh === true) query.set("refresh", "1");
    if (options.view !== undefined) query.set("view", options.view);
    const rendered = query.toString();
    return request<LarkBoardDto>(`/api/v2/projects/${encodeURIComponent(projectId)}/lark/board${rendered === "" ? "" : `?${rendered}`}`);
  },
  /** 一行的详情；旧表的行带上它自己的 base / table。 */
  larkRecord: (projectId: string, recordId: string, at: { baseToken?: string; tableId?: string } = {}) => {
    const query = new URLSearchParams();
    if (at.baseToken !== undefined) query.set("baseToken", at.baseToken);
    if (at.tableId !== undefined) query.set("tableId", at.tableId);
    const rendered = query.toString();
    return request<LarkRecordDto>(
      `/api/v2/projects/${encodeURIComponent(projectId)}/lark/records/${encodeURIComponent(recordId)}${rendered === "" ? "" : `?${rendered}`}`,
    );
  },
  /** 一行的 Lark 评论（Lark 行评论需求 4.3）；旧表的行带上它自己的 base / table；`refresh` 跳过本机 30 秒缓存。 */
  larkRecordComments: (projectId: string, recordId: string, at: { baseToken?: string; tableId?: string; refresh?: boolean } = {}) => {
    const query = new URLSearchParams();
    if (at.baseToken !== undefined) query.set("baseToken", at.baseToken);
    if (at.tableId !== undefined) query.set("tableId", at.tableId);
    if (at.refresh === true) query.set("refresh", "1");
    const rendered = query.toString();
    return request<LarkRecordCommentsDto>(
      `/api/v2/projects/${encodeURIComponent(projectId)}/lark/records/${encodeURIComponent(recordId)}/comments${rendered === "" ? "" : `?${rendered}`}`,
    );
  },
  externalBoard: (projectId: string) =>
    request<GetProjectExternalBoardResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/external-board`),
  putExternalBoard: (projectId: string, body: PutProjectExternalBoardRequest) =>
    request<ProjectExternalBoardDto>(`/api/v2/projects/${encodeURIComponent(projectId)}/external-board`, { method: "PUT", body }),
  disconnectExternalBoard: (projectId: string) =>
    request<DisconnectProjectExternalBoardResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/external-board`, { method: "DELETE" }),
  /** 带讨论数与我的未读（X5：卡片上的讨论未读、换表 / 断开时的讨论数）。 */
  externalItems: (projectId: string) =>
    request<ListExternalItemsResponse>(`/api/v2/projects/${encodeURIComponent(projectId)}/external-items?counts=1`),
  externalItemActivity: (externalItemId: string, cursor?: string) =>
    request<ListExternalItemActivityResponse>(
      `/api/v2/external-items/${encodeURIComponent(externalItemId)}/activity${cursor === undefined ? "" : `?cursor=${encodeURIComponent(cursor)}`}`,
    ),

  // ── 讨论里的改动提案（需求看板接入 Lark X6）：列表与「不用了」转发到云端；预览、确认写入在本机以你本人的 Lark 身份执行。
  listChangeProposals: (roomId: string, options: { signal?: AbortSignal } = {}) =>
    request<ListChangeProposalsResponse>(`/api/v2/rooms/${encodeURIComponent(roomId)}/change-proposals`, options.signal === undefined ? {} : { signal: options.signal }),
  /** 以你本人的 Lark 身份读这一行的当前内容（未校验的提案这时核对字段）。 */
  previewChangeProposal: (proposalId: string) => request<ChangeProposalPreviewDto>(`/api/v2/change-proposals/${encodeURIComponent(proposalId)}/preview`),
  /** 以你本人的 Lark 身份写入；Lark 用不了时报 LARK_NOT_LOGGED_IN 等（不记决定）。 */
  applyChangeProposal: (proposalId: string) =>
    request<ApplyChangeProposalResponse>(`/api/v2/change-proposals/${encodeURIComponent(proposalId)}/apply`, { method: "POST", body: {} }),
  /** 追加一条决定（界面只用来记「不用了」）。 */
  decideChangeProposal: (proposalId: string, body: DecideChangeProposalRequest) =>
    request<ChangeProposalDto>(`/api/v2/change-proposals/${encodeURIComponent(proposalId)}/decisions`, { method: "POST", body }),

  // ── 多 Agent（ADR-0014）：本机 Agent 的列表、检测、登录与设置；会话级模型选项按 Agent 取。
  /** 不等检测：没检测完的标 checking，轮询补上。 */
  listLocalAgents: () => request<AgentListDto>("/api/v1/agents?wait=false"),
  /** 等各家检测完再回（开工对话框要据此决定问不问选哪家）。 */
  listLocalAgentsDetected: () => request<AgentListDto>("/api/v1/agents"),
  recheckAgent: (agentId: string) =>
    request<AgentDto>(`/api/v1/agents/${encodeURIComponent(agentId)}/recheck`, { method: "POST", body: {} }),
  loginAgent: (agentId: string) =>
    request<AgentLoginResultDto>(`/api/v1/agents/${encodeURIComponent(agentId)}/login`, { method: "POST", body: {} }),
  /** 一家的状态（有缓存用缓存，没有就检测一次；不强制重测）。 */
  agentStatus: (agentId: string) => request<AgentDto>(`/api/v1/agents/${encodeURIComponent(agentId)}`),
  /** 各家 Agent 的版本与升级状态（ADR-0035）；refresh = 在后台重查最新版本（打开设置页时）。 */
  agentUpdates: (refresh = false) => request<AgentUpdatesDto>(`/api/v1/agents/updates${refresh ? "?refresh=true" : ""}`),
  /** 开始升级（立即返回，job 为 running）；正在升级时回进行中的那一次。 */
  upgradeAgent: (agentId: string) =>
    request<AgentUpdateDto>(`/api/v1/agents/${encodeURIComponent(agentId)}/upgrade`, { method: "POST", body: {} }),
  agentUpgradeStatus: (agentId: string) => request<AgentUpdateDto>(`/api/v1/agents/${encodeURIComponent(agentId)}/upgrade`),
  agentSettings: () => request<AgentSettingsDto>("/api/v1/settings/agents"),
  updateAgentSettings: (body: UpdateAgentSettingsRequest) =>
    request<AgentSettingsDto>("/api/v1/settings/agents", { method: "PUT", body }),
  /** SuDuo 保管的 Key（A2）：只写；读回只有 agentSettings 里的掩码。 */
  setAgentKey: (agentId: string, key: string) =>
    request<AgentSettingsDto>(`/api/v1/settings/agents/${encodeURIComponent(agentId)}/key`, { method: "PUT", body: { key } satisfies SetAgentKeyRequest }),
  deleteAgentKey: (agentId: string) =>
    request<AgentSettingsDto>(`/api/v1/settings/agents/${encodeURIComponent(agentId)}/key`, { method: "DELETE" }),
  /** 用当前接入检测：SuDuo 保管的 Key 时拉一次模型列表（不发对话请求），否则重新检测。 */
  checkAgentAccess: (agentId: string) =>
    request<AgentAccessCheckDto>(`/api/v1/settings/agents/${encodeURIComponent(agentId)}/check`, { method: "POST", body: {} }),
  /** 某家 Agent 可选的模型，另带来源（agent / cached / fallback / none，A4）。 */
  agentModels: (agentId: string) => request<AgentModelsResponse>(`/api/v1/agents/${encodeURIComponent(agentId)}/models`),
  /** 分工组合（分工组合需求 R1）：本机保存的「主理 + 执行」组合与默认分工。 */
  workModePresets: () => request<WorkModePresetsDto>("/api/v1/settings/work-mode-presets"),
  createWorkModePreset: (body: SaveWorkModePresetRequest) =>
    request<WorkModePresetsDto>("/api/v1/settings/work-mode-presets", { method: "POST", body }),
  updateWorkModePreset: (presetId: string, body: SaveWorkModePresetRequest) =>
    request<WorkModePresetsDto>(`/api/v1/settings/work-mode-presets/${encodeURIComponent(presetId)}`, { method: "PUT", body }),
  deleteWorkModePreset: (presetId: string) =>
    request<WorkModePresetsDto>(`/api/v1/settings/work-mode-presets/${encodeURIComponent(presetId)}`, { method: "DELETE" }),
  setDefaultWorkMode: (body: SetDefaultWorkModeRequest) =>
    request<WorkModePresetsDto>("/api/v1/settings/work-mode-default", { method: "PUT", body }),

  /** pr3 建的全局状态投影 SSE；pr10 的顶部状态条订阅它。EventSource 带不了请求头，界面语言放在地址上。 */
  codexStatusUrl: () => withLocaleParam("/api/v1/codex/status"),

  // ── pr11 的 MCP 后端；pr12 界面只消费这些，不在前端自建替代实现（R3）。
  listMcpServers: () =>
    request<{ items: McpServerDto[]; statusAvailable: boolean }>("/api/v1/mcp/servers"),

  createMcpServer: (body: {
    name: string;
    transport:
      | { type: "stdio"; command: string; args?: string[]; envVars?: string[] }
      | { type: "http"; url: string; bearerTokenEnvVar?: string | null };
    enabled?: boolean;
  }) =>
    request<{ server: McpServerDto; atomic: boolean; message: string }>(
      "/api/v1/mcp/servers",
      { method: "POST", body },
    ),

  updateMcpServer: (
    name: string,
    body: {
      transport?:
        | { type: "stdio"; command: string; args?: string[]; envVars?: string[] }
        | { type: "http"; url: string; bearerTokenEnvVar?: string | null };
      enabled?: boolean;
      envVars?: string[];
    },
  ) =>
    request<{ server: McpServerDto; atomic: boolean; message: string }>(
      `/api/v1/mcp/servers/${encodeURIComponent(name)}`,
      { method: "PATCH", body },
    ),

  removeMcpServer: (name: string) =>
    request<{ removed: true }>(`/api/v1/mcp/servers/${encodeURIComponent(name)}`, {
      method: "DELETE",
    }),

  /** 返回授权 URL 交前端打开——内网无浏览器的机器上用户可自行复制。 */
  loginMcpServer: (name: string) =>
    request<{ authorizationUrl: string }>(
      `/api/v1/mcp/servers/${encodeURIComponent(name)}/login`,
      { method: "POST", body: {} },
    ),

  logoutMcpServer: (name: string) =>
    request(`/api/v1/mcp/servers/${encodeURIComponent(name)}/logout`, {
      method: "POST",
      body: {},
    }),

  /** 测试全部连通性 = reload + 复检。 */
  refreshMcpServers: () =>
    request<{ items: McpServerDto[]; statusAvailable: boolean }>("/api/v1/mcp/refresh", {
      method: "POST",
      body: {},
    }),

  // ── 能力层一期「我的能力」（C1-1 的接口；C1-4 的设置页用）。读回里密钥只有已填 / 掩码。
  listCapabilities: () => request<CapabilityListDto>("/api/v1/capabilities"),

  createMcpCapability: (body: CreateMcpCapabilityRequest) =>
    request<CapabilityDto>("/api/v1/capabilities/mcp", { method: "POST", body }),

  /** 不带的部分不改；密钥字段不带值 = 保留已存的。 */
  updateMcpCapability: (id: string, body: UpdateMcpCapabilityRequest) =>
    request<CapabilityDto>(`/api/v1/capabilities/mcp/${encodeURIComponent(id)}`, { method: "PUT", body }),

  removeMcpCapability: (id: string) =>
    request<void>(`/api/v1/capabilities/mcp/${encodeURIComponent(id)}`, { method: "DELETE", expectedStatus: 204 }),

  /** 连不上不是接口错误：200 + ok = false 并带原因。 */
  testMcpCapability: (id: string) =>
    request<McpCapabilityTestDto>(`/api/v1/capabilities/mcp/${encodeURIComponent(id)}/test`, { method: "POST", body: {} }),

  installSkillCapability: (body: InstallSkillCapabilityRequest) =>
    request<CapabilityDto>("/api/v1/capabilities/skills", { method: "POST", body }),

  /** 都删掉了回 204（这里给 null）；留下了安装目录时回 200 + 那个目录（记录照删，不是错误）。 */
  removeSkillCapability: async (id: string): Promise<CapabilityRemoveResultDto | null> =>
    (await request<CapabilityRemoveResultDto | undefined>(`/api/v1/capabilities/skills/${encodeURIComponent(id)}`, {
      method: "DELETE",
      expectedStatus: 204,
    })) ?? null,

  /** 整组替换单独设置；空数组 = 回到对所有项目启用。 */
  setCapabilityProjects: (id: string, body: UpdateCapabilityProjectsRequest) =>
    request<CapabilityDto>(`/api/v1/capabilities/${encodeURIComponent(id)}/projects`, { method: "PUT", body }),

  /** pr9：设置页内嵌自检卡片用的 JSON 读取（HTML /doctor 页仍保留）。 */
  runDoctor: () => request<DoctorResultDto>("/api/v1/doctor"),

  updateSettings: (body: UpdateSettingsRequest) =>
    request<SettingsDto>("/api/v1/settings", { method: "PATCH", body }),

  globalSkills: () =>
    request<{ items: SkillDto[]; root: string }>("/api/v1/skills/global"),

  installSkill: (body: InstallSkillRequest) =>
    request<{ skill: SkillDto }>("/api/v1/skills/install", {
      method: "POST",
      body,
    }),

  removeSkill: (path: string) =>
    request("/api/v1/skills/remove", {
      method: "POST",
      body: { path },
      expectedStatus: 204,
    }),

  skillCatalog: (projectId: string) =>
    request<SkillCatalogResponse>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/skills/catalog`,
    ),

  setSkillEnabled: (name: string, enabled: boolean) =>
    request("/api/v1/skills/enabled", {
      method: "POST",
      body: { name, enabled },
      expectedStatus: 204,
    }),

  readFile: (projectId: string, path: string, sessionId?: string) =>
    request<FileContentDto>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/files/content?path=${encodeURIComponent(path)}${sessionParam(sessionId)}`,
    ),

  uploadAttachment: (
    projectId: string,
    mediaType: string,
    dataBase64: string,
    fileName?: string,
  ) =>
    request<AttachmentDto>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/attachments`,
      {
        method: "POST",
        body: {
          mediaType,
          dataBase64,
          ...(fileName === undefined ? {} : { fileName }),
        },
      },
    ),

  /** 语音输入能不能用（本机有没有可用的 agy）。 */
  voiceStatus: () => request<VoiceStatusDto>(VOICE_STATUS_PATH),
  /** 语音转写：录音原样上传，方式与词表放请求头（需求：语音输入）。 */
  transcribeVoice: (audio: Blob, options: { mode: VoiceTranscribeMode; terms: readonly string[] }) =>
    requestBinary<VoiceTranscribeResponse>(VOICE_TRANSCRIBE_PATH, audio, {
      "Content-Type": "application/octet-stream",
      "X-SuDuo-Media-Type": audio.type || "audio/mp4",
      "X-SuDuo-Voice-Mode": options.mode,
      "X-SuDuo-Voice-Terms": encodeURIComponent(JSON.stringify(options.terms)),
    }),

  uploadFileAttachment: (projectId: string, file: File) =>
    requestBinary<AttachmentDto>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/attachments`,
      file,
      {
        "Content-Type": "application/octet-stream",
        "X-SuDuo-Media-Type": file.type || "application/octet-stream",
        ...(file.name ? { "X-SuDuo-File-Name": encodeURIComponent(file.name) } : {}),
      },
    ),

  listSkills: (projectId: string) =>
    request<ListSkillsResponse>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/skills`,
    ),

  listChanges: (sessionId: string) =>
    request<WorkspaceChanges>(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/changes`,
    ),

  diff: (sessionId: string, path: string) =>
    request<WorkspaceDiff>(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/diff?path=${encodeURIComponent(path)}`,
    ),

  // ── 项目聊天房间与共享 Agent（需求 suduo-v2-rooms-shared-agent-001）。
  // 浏览器只访问本机 /api/v2/*，本机服务一比一转发远程同名 /v2/* 端点；/agents/self 是本机专有。

  /**
   * 项目的全部讨论（`targets=all`：项目讨论、需求讨论与外部讨论，需求看板接入 Lark X5）：列表在前端按当前看板筛，
   * 侧栏未读因此两个看板都算（R14）。老云端不认这个参数，照旧只回项目讨论与需求讨论。
   */
  listProjectRooms: (projectId: string, options: { signal?: AbortSignal } = {}) =>
    request<ListRoomsResponse>(
      `/api/v2/projects/${encodeURIComponent(projectId)}/rooms?targets=all`,
      options.signal === undefined ? {} : { signal: options.signal },
    ),

  /** 外部条目（Lark 的一行）上的讨论（X5）。 */
  listExternalItemRooms: (externalItemId: string, options: { signal?: AbortSignal } = {}) =>
    request<ListRoomsResponse>(
      `/api/v2/external-items/${encodeURIComponent(externalItemId)}/rooms`,
      options.signal === undefined ? {} : { signal: options.signal },
    ),

  /** 在 Lark 的一行下建讨论（X5）：本机先建立或合并外部条目，再在云端建；换表后旧表的行带上它自己的 base / table。 */
  createLarkRecordRoom: (projectId: string, recordId: string, body: CreateExternalItemRoomRequest & { baseToken?: string; tableId?: string }) =>
    request<RoomDto>(`/api/v2/projects/${encodeURIComponent(projectId)}/lark/records/${encodeURIComponent(recordId)}/rooms`, {
      method: "POST",
      body,
    }),

  listRequirementRooms: (requirementId: string, options: { signal?: AbortSignal } = {}) =>
    request<ListRoomsResponse>(
      `/api/v2/requirements/${encodeURIComponent(requirementId)}/rooms`,
      options.signal === undefined ? {} : { signal: options.signal },
    ),

  createRequirementRoom: (requirementId: string, body: CreateRequirementRoomRequest) =>
    request<RoomDto>(`/api/v2/requirements/${encodeURIComponent(requirementId)}/rooms`, {
      method: "POST",
      body,
    }),

  getRoom: (roomId: string, options: { signal?: AbortSignal } = {}) =>
    request<RoomDto>(
      `/api/v2/rooms/${encodeURIComponent(roomId)}`,
      options.signal === undefined ? {} : { signal: options.signal },
    ),

  /** 改名、归档 / 取消归档（默认房间不能改名）。 */
  updateRoom: (roomId: string, body: UpdateRoomRequest) =>
    request<RoomDto>(`/api/v2/rooms/${encodeURIComponent(roomId)}`, { method: "PATCH", body }),

  listRoomMembers: (roomId: string, options: { signal?: AbortSignal } = {}) =>
    request<ListRoomMembersResponse>(
      `/api/v2/rooms/${encodeURIComponent(roomId)}/members`,
      options.signal === undefined ? {} : { signal: options.signal },
    ),

  /** 加入（不带 userIds）或拉人。 */
  addRoomMembers: (roomId: string, body: AddRoomMembersRequest = {}) =>
    request<AddRoomMembersResponse>(`/api/v2/rooms/${encodeURIComponent(roomId)}/members`, { method: "POST", body }),

  /** 记已读：只会前进，回退按「位置不变」处理；返回记完后的「我的视角」（未读、@ 未读）。 */
  markRoomRead: (roomId: string, upToSeq: number) =>
    request<RoomViewerStateDto | undefined>(`/api/v2/rooms/${encodeURIComponent(roomId)}/read`, {
      method: "POST",
      body: { upToSeq },
    }),

  listRoomMessages: (
    roomId: string,
    query: ListRoomMessagesQuery = {},
    options: { signal?: AbortSignal } = {},
  ) =>
    request<ListRoomMessagesResponse>(
      `/api/v2/rooms/${encodeURIComponent(roomId)}/messages${queryString({
        after: query.after,
        before: query.before,
        threadRootId: query.threadRootId,
        limit: query.limit,
      })}`,
      options.signal === undefined ? {} : { signal: options.signal },
    ),

  /**
   * 发消息（新消息 201，按 clientId 合并的重试 200，都返回那条消息）：
   * 重试一律带同一个 clientId，服务端按 (room, clientId) 合并返回已有那条（ADR-0004 合并）。
   * Idempotency-Key 每次随机：本机服务会把失败也记在幂等键下，沿用会让重试永远拿到旧的失败。
   */
  sendRoomMessage: (roomId: string, body: SendRoomMessageRequest) =>
    request<RoomMessageDto>(`/api/v2/rooms/${encodeURIComponent(roomId)}/messages`, {
      method: "POST",
      body,
    }),

  uploadRoomFile: (
    roomId: string,
    file: File,
    onProgress: (percent: number) => void,
    signal?: AbortSignal,
  ) => uploadRoomFile(roomId, file, onProgress, signal),

  /** 评论文件上传（点发送时才传，需求附件评论文件与优先级 R7）：带进度，可取消。 */
  uploadCommentFile: (
    requirementId: string,
    file: File,
    onProgress: (percent: number) => void,
    signal?: AbortSignal,
  ) =>
    uploadFileWithProgress<CommentFileDto>(
      `/api/v2/requirements/${encodeURIComponent(requirementId)}/comment-files`,
      file,
      onProgress,
      signal,
    ),

  /** 评论文件地址：inline = 浏览器里直接看（图片、视频、PDF、文本），否则下载。 */
  commentFileUrl: (fileId: string, disposition: "inline" | "attachment" = "attachment") =>
    `/api/v2/comment-files/${encodeURIComponent(fileId)}/content${disposition === "inline" ? "?disposition=inline" : ""}`,

  /** 评论文件的元数据（发评论被拒时用来查文件是否已随别的评论发出）。 */
  getCommentFile: (fileId: string) => request<CommentFileDto>(`/api/v2/comment-files/${encodeURIComponent(fileId)}`),

  /** 把评论里的文件复制成需求的新附件。 */
  saveCommentFileAsAttachment: (fileId: string) =>
    request<AttachmentMutationResponse>(`/api/v2/comment-files/${encodeURIComponent(fileId)}/save-as-attachment`, {
      method: "POST",
    }),

  /** 房间文件地址：inline = 浏览器里直接看（图片、视频），否则下载。视频播放靠 Range 分段。 */
  roomFileUrl: (fileId: string, disposition: "inline" | "attachment" = "attachment") =>
    `/api/v2/room-files/${encodeURIComponent(fileId)}/content${disposition === "inline" ? "?disposition=inline" : ""}`,

  listAgents: (options: { signal?: AbortSignal } = {}) =>
    request<ListAgentsResponse>(
      "/api/v2/agents",
      options.signal === undefined ? {} : { signal: options.signal },
    ),

  /** 本机 Agent 的登记状态（本机服务专有，不经远程转发）。 */
  getSelfAgent: (options: { signal?: AbortSignal } = {}) =>
    request<LocalAgentStateDto>(
      "/api/v2/agents/self",
      options.signal === undefined ? {} : { signal: options.signal },
    ),

  /** 共享 Codex 以外的一家本机 Agent（多 Agent S6）：本机服务登记它并返回它在云端的 Agent。 */
  addAgentKind: (kind: string) =>
    request<RoomAgentDto>("/api/v2/agents/self/kinds", { method: "POST", body: { kind } }),

  /** 不再在讨论里提供这一家本机 Agent（本机服务停止登记与心跳）。 */
  removeAgentKind: (kind: string) =>
    request<void>(`/api/v2/agents/self/kinds/${encodeURIComponent(kind)}`, { method: "DELETE" }),

  listRoomShares: (roomId: string, options: { signal?: AbortSignal } = {}) =>
    request<ListAgentSharesResponse>(
      `/api/v2/rooms/${encodeURIComponent(roomId)}/shares`,
      options.signal === undefined ? {} : { signal: options.signal },
    ),

  /** 开启共享；已开着时按新时长改（合并，不报错）。 */
  openAgentShare: (roomId: string, body: OpenAgentShareRequest) =>
    request<AgentShareDto>(`/api/v2/rooms/${encodeURIComponent(roomId)}/shares`, {
      method: "POST",
      body,
    }),

  closeAgentShare: (shareId: string) =>
    request<unknown>(`/api/v2/agent-shares/${encodeURIComponent(shareId)}/close`, {
      method: "POST",
      body: {},
    }),

  listShareRequests: (roomId: string, options: { signal?: AbortSignal } = {}) =>
    request<ListAgentShareRequestsResponse>(
      `/api/v2/rooms/${encodeURIComponent(roomId)}/share-requests`,
      options.signal === undefined ? {} : { signal: options.signal },
    ),

  /** 申请共享（重复申请合并成同一条）。 */
  requestAgentShare: (roomId: string, agentId: string) =>
    request<AgentShareRequestDto>(`/api/v2/rooms/${encodeURIComponent(roomId)}/share-requests`, {
      method: "POST",
      body: { agentId },
    }),

  resolveShareRequest: (requestId: string, body: ResolveAgentShareRequestRequest) =>
    request<unknown>(`/api/v2/share-requests/${encodeURIComponent(requestId)}/resolve`, {
      method: "POST",
      body,
    }),

  // ───── 共享会话（讨论与会话互通 S1）：云端列表走代理，开 / 改 / 关与「我的会话」走本机接口 ─────

  /** 共享到这个讨论的会话（别人只看到列出的，自己的未列出共享也在里面）。 */
  listRoomSessionShares: (roomId: string, options: { signal?: AbortSignal } = {}) =>
    request<ListSessionSharesResponse>(
      `/api/v2/rooms/${encodeURIComponent(roomId)}/session-shares`,
      options.signal === undefined ? {} : { signal: options.signal },
    ),

  /** 按 ID 取讨论里的单条消息。 */
  getRoomMessage: (roomId: string, messageId: string, options: { signal?: AbortSignal } = {}) =>
    request<RoomMessageDto>(
      `/api/v2/rooms/${encodeURIComponent(roomId)}/messages/${encodeURIComponent(messageId)}`,
      options.signal === undefined ? {} : { signal: options.signal },
    ),

  /** 这台电脑上、讨论所在项目里的主会话，带它在这个讨论里的共享状态（@ 面板「我的会话」、共享面板用）。 */
  listMyRoomSessions: (roomId: string, options: { signal?: AbortSignal } = {}) =>
    request<ListMyRoomSessionsResponse>(
      `/api/v1/rooms/${encodeURIComponent(roomId)}/my-sessions`,
      options.signal === undefined ? {} : { signal: options.signal },
    ),

  /** 主人 @ 自己的会话前取可用的共享 ID：已共享的直接用，没共享的建一个不列出的。 */
  mentionSessionTarget: (roomId: string, sessionId: string) =>
    request<MentionSessionTargetResponse>(
      `/api/v1/rooms/${encodeURIComponent(roomId)}/my-sessions/${encodeURIComponent(sessionId)}/mention`,
      { method: "POST", body: {} },
    ),

  /** 一个会话共享到了哪些讨论。 */
  listSessionRoomShares: (sessionId: string, options: { signal?: AbortSignal } = {}) =>
    request<ListLocalSessionSharesResponse>(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/room-shares`,
      options.signal === undefined ? {} : { signal: options.signal },
    ),

  /** 把会话共享到讨论；同一讨论已有共享时按新的名字、时长更新并重新打开（合并，不报错）。 */
  shareSessionToRoom: (sessionId: string, body: ShareSessionToRoomRequest) =>
    request<LocalSessionShareDto>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/room-shares`, {
      method: "POST",
      body,
    }),

  /** 改共享会话的名字、时长或是否列出（id 用本机记录 ID 或云端共享 ID 都行）。 */
  updateSessionRoomShare: (id: string, body: UpdateLocalSessionShareRequest) =>
    request<LocalSessionShareDto>(`/api/v1/room-shares/${encodeURIComponent(id)}`, { method: "PATCH", body }),

  /** 关闭共享会话（id 用本机记录 ID 或云端共享 ID 都行）。 */
  closeSessionRoomShare: (id: string, body: CloseLocalSessionShareRequest = {}) =>
    request<LocalSessionShareDto>(`/api/v1/room-shares/${encodeURIComponent(id)}/close`, { method: "POST", body }),

  // ───── 会话内容分享到讨论（讨论与会话互通 S3）：预览与发布走本机，取全文与撤回走云端代理 ─────

  /** 预览要分享到讨论的会话内容（换相对路径、扫疑似密钥、校验大小上限）。 */
  previewRoomShare: (
    sessionId: string,
    body: RoomSharePreviewRequest,
    options: { signal?: AbortSignal } = {},
  ) =>
    request<RoomSharePreviewDto>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/room-share/preview`, {
      method: "POST",
      body,
      idempotent: false,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    }),

  /**
   * 把预览过的会话内容发到讨论：重试一律带同一个 clientId，云端按 (room, clientId) 合并返回已有那条（ADR-0004 合并）。
   * Idempotency-Key 每次随机（同 sendRoomMessage）：本机服务会把失败也记在幂等键下，沿用会让重试永远拿到旧的失败。
   */
  publishRoomShare: (sessionId: string, body: PublishRoomShareRequest) =>
    request<PublishRoomShareCardResponse>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/room-share/publish`, {
      method: "POST",
      body,
    }),

  /** 取讨论里分享卡片的全文（项目成员都能取）。 */
  getRoomShareCard: (cardId: string, options: { signal?: AbortSignal } = {}) =>
    request<RoomShareCardDto>(
      `/api/v2/room-share-cards/${encodeURIComponent(cardId)}`,
      options.signal === undefined ? {} : { signal: options.signal },
    ),

  /** 撤回讨论里的分享卡片（项目成员都能撤回）。 */
  retractRoomShareCard: (cardId: string) =>
    request<RoomShareCardDto>(`/api/v2/room-share-cards/${encodeURIComponent(cardId)}/retract`, {
      method: "POST",
      body: {},
    }),

  getAgentRun: (runId: string, options: { signal?: AbortSignal } = {}) =>
    request<AgentRunDetailDto>(
      `/api/v2/agent-runs/${encodeURIComponent(runId)}`,
      options.signal === undefined ? {} : { signal: options.signal },
    ),

  /** 停止：触发人或 Agent 所有者。 */
  stopAgentRun: (runId: string) =>
    request<AgentRunSummaryDto>(`/api/v2/agent-runs/${encodeURIComponent(runId)}/stop`, {
      method: "POST",
      body: {},
    }),

  /** 重试：触发人；复用同一个任务行。 */
  retryAgentRun: (runId: string) =>
    request<AgentRunSummaryDto>(`/api/v2/agent-runs/${encodeURIComponent(runId)}/retry`, {
      method: "POST",
      body: {},
    }),
};

/** 房间文件上传（multipart 单文件 `file`），XHR 拿上传进度；取消抛 AbortError。 */
function uploadRoomFile(
  roomId: string,
  file: File,
  onProgress: (percent: number) => void,
  signal?: AbortSignal,
): Promise<RoomFileDto> {
  return uploadFileWithProgress<RoomFileDto>(`/api/v2/rooms/${encodeURIComponent(roomId)}/files`, file, onProgress, signal);
}

/** 房间文件与评论文件共用：multipart 单文件上传，带进度，可取消；上限同为 300 MiB。 */
function uploadFileWithProgress<T>(
  url: string,
  file: File,
  onProgress: (percent: number) => void,
  signal?: AbortSignal,
): Promise<T> {
  if (isRemote() && file.size > REMOTE_UPLOAD_LIMIT_BYTES) {
    return Promise.reject(new ApiClientError(413, "ROOM_FILE_TOO_LARGE", uploadText().remoteTooLarge));
  }
  if (file.size > ROOM_FILE_MAX_BYTES) {
    return Promise.reject(new ApiClientError(413, "ROOM_FILE_TOO_LARGE", uploadText().tooLarge));
  }
  if (signal?.aborted === true) return Promise.reject(uploadAbortError());
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", url);
    request.setRequestHeader("Accept", "application/json");
    request.setRequestHeader(LOCALE_HEADER, currentLocale());
    request.setRequestHeader("X-Attachment-Size", String(file.size));
    request.setRequestHeader("Idempotency-Key", crypto.randomUUID());
    request.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(Math.min(99, Math.round((event.loaded / event.total) * 100)));
      }
    };
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      trackInflight(-1);
    };
    request.onload = () => {
      finish();
      const payload = parseJsonRecord(request.responseText);
      if (request.status >= 200 && request.status < 300) {
        onProgress(100);
        resolve(payload as unknown as T);
        return;
      }
      const error = payload?.["error"];
      const details = error && typeof error === "object" && !Array.isArray(error)
        ? error as Record<string, unknown>
        : null;
      noteUnauthorized(request.status, typeof details?.["code"] === "string" ? details["code"] : null);
      reject(
        new ApiClientError(
          request.status,
          typeof details?.["code"] === "string" ? details["code"] : "HTTP_ERROR",
          typeof details?.["message"] === "string" ? details["message"] : `HTTP ${String(request.status)}`,
        ),
      );
    };
    request.onerror = () => {
      finish();
      reject(new ApiClientError(0, "NETWORK_ERROR", uploadText().fileInterrupted));
    };
    request.onabort = () => {
      finish();
      reject(signal?.aborted === true ? uploadAbortError() : new ApiClientError(0, "NETWORK_ERROR", uploadText().fileCancelled));
    };
    signal?.addEventListener("abort", () => request.abort(), { once: true });
    const form = new FormData();
    form.append("file", file, file.name);
    trackInflight(1);
    request.send(form);
  });
}

function queryString(
  query: Record<string, string | number | boolean | undefined>,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) {
      search.set(key, String(value));
    }
  }
  const rendered = search.toString();
  return rendered === "" ? "" : `?${rendered}`;
}

function uploadRequirementAttachment(
  requirementId: string,
  file: File,
  idempotencyKey: string,
  onProgress: (percent: number) => void,
  signal?: AbortSignal,
): Promise<AttachmentMutationResponse> {
  if (isRemote() && file.size > REMOTE_UPLOAD_LIMIT_BYTES) {
    return Promise.reject(
      new ApiClientError(413, "ATTACHMENT_TOO_LARGE", uploadText().remoteTooLarge),
    );
  }
  if (file.size > REQUIREMENT_ATTACHMENT_MAX_BYTES) {
    return Promise.reject(
      new ApiClientError(413, "ATTACHMENT_TOO_LARGE", uploadText().tooLarge),
    );
  }
  if (signal?.aborted === true) return Promise.reject(uploadAbortError());
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open(
      "POST",
      `/api/v2/requirements/${encodeURIComponent(requirementId)}/attachments`,
    );
    request.setRequestHeader("Accept", "application/json");
    request.setRequestHeader(LOCALE_HEADER, currentLocale());
    request.setRequestHeader("X-Attachment-Size", String(file.size));
    request.setRequestHeader("Idempotency-Key", idempotencyKey);
    request.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(Math.min(99, Math.round((event.loaded / event.total) * 100)));
      }
    };
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      trackInflight(-1);
    };
    request.onload = () => {
      finish();
      const payload = parseJsonRecord(request.responseText);
      if (request.status >= 200 && request.status < 300) {
        onProgress(100);
        resolve(payload as unknown as AttachmentMutationResponse);
        return;
      }
      const error = payload?.["error"];
      const details = error && typeof error === "object" && !Array.isArray(error)
        ? error as Record<string, unknown>
        : null;
      noteUnauthorized(request.status, typeof details?.["code"] === "string" ? details["code"] : null);
      reject(
        new ApiClientError(
          request.status,
          typeof details?.["code"] === "string" ? details["code"] : "HTTP_ERROR",
          typeof details?.["message"] === "string"
            ? details["message"]
            : `HTTP ${String(request.status)}`,
        ),
      );
    };
    request.onerror = () => {
      finish();
      reject(new ApiClientError(0, "NETWORK_ERROR", uploadText().attachmentInterrupted));
    };
    request.onabort = () => {
      finish();
      reject(
        signal?.aborted === true
          ? uploadAbortError()
          : new ApiClientError(0, "NETWORK_ERROR", uploadText().attachmentCancelled),
      );
    };
    signal?.addEventListener("abort", () => request.abort(), { once: true });
    const form = new FormData();
    form.append("file", file, file.name);
    trackInflight(1);
    request.send(form);
  });
}

/** 单个附件的上限（与需求服务一致）。 */
export const REQUIREMENT_ATTACHMENT_MAX_BYTES = 314_572_800;

/** 用户主动取消上传：与 fetch 被中止一致，抛 AbortError，调用方据此区分「取消」和「失败」。 */
function uploadAbortError(): DOMException {
  return new DOMException(uploadText().cancelled, "AbortError");
}

/** 上传在本地就失败时的说明：按出错那一刻的界面语言取。 */
function uploadText() {
  return messagesFor(currentLocale()).workbench.upload;
}

function parseJsonRecord(value: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  idempotent?: boolean;
  expectedStatus?: number;
  headers?: Record<string, string>;
  /** 取消在途请求；pr7 切项目时用它掐掉各列的并发拉取。纯追加，不影响既有调用方。 */
  signal?: AbortSignal;
}

async function request<T = unknown>(
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = {
    Accept: "application/json",
    // 本机服务按它生成错误与提示，并记下当前界面语言供后台任务使用（中英双语技术设计 §4.1）。
    [LOCALE_HEADER]: currentLocale(),
    ...options.headers,
  };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  // 调用方传入稳定 key（如不可逆评论）时必须原样保留，不能每次重试换 key。
  if (
    method !== "GET" && options.idempotent !== false &&
    !Object.keys(headers).some((name) => name.toLowerCase() === "idempotency-key")
  ) {
    headers["Idempotency-Key"] = crypto.randomUUID();
  }
  trackInflight(1);
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      headers,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.body === undefined
        ? {}
        : { body: JSON.stringify(options.body) }),
    });
  } catch (cause) {
    markRequestNetworkFailure(cause);
    throw cause;
  } finally {
    trackInflight(-1);
  }
  const expected = options.expectedStatus;
  if (!response.ok && response.status !== expected) {
    const payload = await response.json().catch(() => null) as {
      error?: { code?: string; message?: string; details?: Record<string, unknown> };
    } | null;
    noteHttpErrorResponse(response.status, payload);
    // 本机接口要口令（ADR-0026）：整页切到「请从 SuDuo 启动入口打开」。
    noteUnauthorized(response.status, payload?.error?.code);
    throw new ApiClientError(
      response.status,
      payload?.error?.code ?? "HTTP_ERROR",
      payload?.error?.message ?? `HTTP ${String(response.status)}`,
      payload?.error?.details,
    );
  }
  markRequestReachedServer();
  if (response.status === 204) {
    return undefined as T;
  }
  return response.json() as Promise<T>;
}

async function requestBinary<T = unknown>(
  path: string,
  body: Blob,
  extraHeaders: Record<string, string>,
): Promise<T> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    [LOCALE_HEADER]: currentLocale(),
    "Idempotency-Key": crypto.randomUUID(),
    ...extraHeaders,
  };
  trackInflight(1);
  let response: Response;
  try {
    response = await fetch(path, {
      method: "POST",
      headers,
      body,
    });
  } catch (cause) {
    markRequestNetworkFailure(cause);
    throw cause;
  } finally {
    trackInflight(-1);
  }
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as {
      error?: { code?: string; message?: string; details?: Record<string, unknown> };
    } | null;
    noteHttpErrorResponse(response.status, payload);
    noteUnauthorized(response.status, payload?.error?.code);
    throw new ApiClientError(
      response.status,
      payload?.error?.code ?? "HTTP_ERROR",
      payload?.error?.message ?? `HTTP ${String(response.status)}`,
      payload?.error?.details,
    );
  }
  markRequestReachedServer();
  return response.json() as Promise<T>;
}
