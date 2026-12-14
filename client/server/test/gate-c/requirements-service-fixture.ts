import { createServer, type Server, type ServerResponse } from "node:http";
import {
  REQUIREMENT_ASSIGNEE_FILTER_ME,
  REQUIREMENT_ASSIGNEE_FILTER_NONE,
  REQUIREMENT_PRIORITIES,
  REQUIREMENT_PRIORITY_FILTER_NONE,
  REQUIREMENT_STATUSES,
  CLOUD_FEATURES,
  parseRequirementNumberQuery,
  parseRequirementPriorityFilter,
  requirementPriorityRank,
  type ArtifactVersionDetailDto,
  type ArtifactVersionDto,
  type AttachmentDto,
  type AttachmentMutationResponse,
  type AuditEntryDto,
  type AuthSessionDto,
  type CommentDto,
  type CurrentUserDto,
  type ListArtifactVersionsResponse,
  type ListAttachmentsResponse,
  type ListAuditResponse,
  type ListCommentsResponse,
  type ListProjectsResponse,
  type ListProjectMembersResponse,
  type ProjectMemberDto,
  type ProjectRole,
  type ListRequirementActivityResponse,
  type ListRequirementsByIdsResponse,
  type ListRequirementsResponse,
  type ListRoomsResponse,
  type ListUsersResponse,
  type ProjectDto,
  type ProjectStatsResponse,
  type RequirementActivityChangeDto,
  type RequirementActivityEntryDto,
  type RequirementDetailDto,
  type RequirementDto,
  type RequirementPriority,
  type RequirementStatus,
  type RequirementsEventDto,
  type RequirementsEventType,
  type RoomEventDto,
  type UserSummaryDto,
} from "@suduo/cloud-contracts";
import { createCollabFixture, type CollabFixture } from "./collab-fixture.js";
import {
  UUID,
  fixtureUuid,
  json,
  notFound,
  remoteUnavailable,
  requestJson,
  validationError,
} from "./fixture-http.js";
import { GATE_C_LARK_HUMAN_TEXTS } from "./lark-fixture.js";
import { createOpsFixture } from "./ops-fixture.js";

/**
 * 远程 requirements-v2 契约要求资源 id 为 UUID。可读含义留在键名和标题中，
 * 不能用测试专用短字符串绕过真实 BFF 的 safeSegment / schema 校验。
 */
/** 假云端没有实现的功能：不在 /v2/health 里声明，界面据此隐藏入口。 */
const GATE_C_UNSUPPORTED_FEATURES: ReadonlySet<string> = new Set([
  "ai_collab_v1",
  "project_invitations_v1",
  "account_security_v1",
]);
/** 讨论与会话互通功能标志：由 enableRoomSessionBridge / disableRoomSessionBridge 控制开关。 */
const GATE_C_BRIDGE_FEATURES: ReadonlySet<string> = new Set(["session_shares_v1", "room_share_cards_v1"]);

export const GATE_C_FIXTURE_IDS = {
  project: "10000000-0000-4000-8000-000000000001",
  reqDraft1: "10000000-0000-4000-8000-000000000002",
  reqDraft2: "10000000-0000-4000-8000-000000000003",
  reqRefinement1: "10000000-0000-4000-8000-000000000004",
  reqPatchFailure: "10000000-0000-4000-8000-000000000005",
  reqHold1: "10000000-0000-4000-8000-000000000006",
  attachment1: "10000000-0000-4000-8000-000000000007",
  attachment2: "10000000-0000-4000-8000-000000000008",
  commentOrdinary: "10000000-0000-4000-8000-000000000009",
  artifactVersion1: "10000000-0000-4000-8000-000000000010",
  artifactFile1: "10000000-0000-4000-8000-000000000011",
  commentArtifact1: "10000000-0000-4000-8000-000000000012",
  auditStatusChange: "10000000-0000-4000-8000-000000000013",
  /** 登录用户（负责人筛选「我负责的」）。 */
  userMe: "10000000-0000-4000-8000-000000000014",
  /** 另一位成员：负责人筛选与「别人刚改了它」的主语。 */
  userTeammate: "10000000-0000-4000-8000-000000000015",
  /** 项目默认讨论房间（英文冒烟在这里发消息）。 */
  projectRoom: "10000000-0000-4000-8000-000000000016",
  /** 房间里预置的一条同事消息。 */
  roomWelcomeMessage: "10000000-0000-4000-8000-000000000017",
  /** 已注册、不在项目里的人：项目成员步骤把他加进来、改角色、再移出（项目成员与角色 M2）。 */
  userNewcomer: "10000000-0000-4000-8000-000000000018",
} as const;

/** 需求编号：与远程服务一致，项目内按创建顺序从 1 编号。 */
export const GATE_C_FIXTURE_NUMBERS = {
  reqDraft1: 1,
  reqDraft2: 2,
  reqRefinement1: 3,
  reqPatchFailure: 4,
  reqHold1: 5,
} as const;

/** 假云端的当前用户（gate-c 里点按、确认写入的就是他）。 */
export const GATE_C_FIXTURE_ME_NAME = "Gate C 用户";
const me: UserSummaryDto = { id: GATE_C_FIXTURE_IDS.userMe, displayName: GATE_C_FIXTURE_ME_NAME };
const teammate: UserSummaryDto = { id: GATE_C_FIXTURE_IDS.userTeammate, displayName: "Gate C 同事" };
/** 项目成员与角色（M2）：已注册、但不在项目里的人（项目成员步骤加他进来）。 */
export const GATE_C_FIXTURE_NEWCOMER_NAME = "Gate C 新同事";
const newcomer: UserSummaryDto = { id: GATE_C_FIXTURE_IDS.userNewcomer, displayName: GATE_C_FIXTURE_NEWCOMER_NAME };
/** 项目成员（默认讨论、负责人与拉人的候选）：我（管理员）与同事（成员）。 */
const users: readonly UserSummaryDto[] = [me, teammate];
/** 全站注册的人（「添加成员」从这里搜）。 */
const registeredUsers: readonly UserSummaryDto[] = [me, teammate, newcomer];
/** 新同事的登录名：项目成员步骤按登录名搜他（「添加成员」按显示名或登录名搜）。 */
export const GATE_C_FIXTURE_NEWCOMER_LOGIN = "gate-c-newcomer";
const LOGIN_NAMES: Readonly<Record<string, string>> = {
  [me.id]: "gate-c-user",
  [teammate.id]: "gate-c-teammate",
  [newcomer.id]: GATE_C_FIXTURE_NEWCOMER_LOGIN,
};

const currentUser: CurrentUserDto = {
  ...me,
  loginName: "gate-c-user",
  createdAt: "2026-01-01T00:00:00.000Z",
};

const project: ProjectDto = {
  id: GATE_C_FIXTURE_IDS.project,
  name: "Gate C 远程项目",
  isArchived: false,
  createdBy: me,
  updatedBy: me,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  version: 1,
};

const CREATED_AT = "2026-08-17T00:00:00.000Z";
const MATERIALS_AT = "2026-08-23T00:00:00.000Z";
/** 预置的历史确认版的发布时间（确认版停用前）。 */
const HISTORY_PUBLISHED_AT = "2026-08-24T00:00:00.000Z";
/** 夹具里唯一一条评论（普通评论）的时间：详情页显示出它后，已读位置应记到这里。 */
export const GATE_C_FIXTURE_COMMENT_AT = MATERIALS_AT;

const PUBLISH_MATERIAL_NAME = "发布材料.txt";
/** 确认版停用前那一版的发布说明（人写的内容，英文界面原样显示）。 */
export const GATE_C_HISTORY_PUBLISH_NOTE = "历史发布说明";
const DELETABLE_MATERIAL_NAME = "待删除材料.txt";
/** 两份预置文本附件的内容（字节数与附件记录里的 sizeBytes 一致）。 */
const FIXTURE_ATTACHMENT_BODIES: Readonly<Record<string, string>> = {
  [GATE_C_FIXTURE_IDS.attachment1]: "release material 1",
  [GATE_C_FIXTURE_IDS.attachment2]: "delete me later.",
};
const ORDINARY_COMMENT_BODY = "这是一条普通评论，应继续按普通评论显示。";
const ROOM_WELCOME_BODY = "欢迎来到项目讨论：这条消息是 Gate C 夹具预置的。";
const ROOM_WELCOME_AT = "2026-08-23T08:00:00.000Z";
/** 房间消息里 @ 所有人的兜底文字（与远程服务一致，英文）。 */
const MENTION_ALL_LABEL = "everyone";

export interface RequirementsServiceFixture {
  origin: string;
  projectId: string;
  /** 仅让工作台/概览依赖的远程读模型返回 503，验证 BFF 分块降级。 */
  setRemoteFailure(enabled: boolean): void;
  /** 模拟会话创建后的远程内容变更，用于端到端验证材料漂移。 */
  changeRequirement(id: string, patch: Partial<Pick<FixtureRequirement, "title" | "status">>): void;
  /** 恢复为夹具启动时记录，避免一个步骤污染后续步骤的版本基线。 */
  restoreRequirement(id: string): void;
  /** 当前账号在这条需求上记下的已读位置（详情页显示出评论后经 BFF 写入）；没记过为 undefined。 */
  readMarkOf(requirementId: string): string | undefined;
  /** 项目讨论房间里所有消息的正文（按序号）：验证界面发出的消息经 BFF 到了远程。 */
  roomMessageBodies(): string[];
  /**
   * 打开外部看板（Lark）与本机 Agent 登记（需求看板接入 Lark X7）：之后健康检查声明 `external_board_v1`，
   * 外部看板、外部条目、外部讨论、Agent 与任务、改动提案的接口可用。默认关着，之前的步骤看到的界面不变。
   */
  enableExternalBoard(): void;
  /**
   * 打开 / 关闭讨论与会话互通（共享会话、会话 @、讨论分享卡片）：打开后健康检查声明 `session_shares_v1` 和
   * `room_share_cards_v1`，对应路由与 Agent 登记可用；关回后不再声明，避免影响后续步骤。
   */
  enableRoomSessionBridge(): void;
  disableRoomSessionBridge(): void;
  /** 外部看板与讨论互通这一部分的现状（步骤核对用；见 collab-fixture.ts）。 */
  collab: Pick<
    CollabFixture,
    "externalBoard" | "externalItems" | "changeProposals" | "agents" | "agentRuns" | "sessionShares" | "shareCards" | "externalRoomMessages"
  >;
  /** 运维账号还剩几个（「运维账号」步骤收尾核对删干净了）。 */
  opsAccountCount(): number;
  close(): Promise<void>;
}

/**
 * 看板夹具数据。
 *
 * 刻意把三条需求放在 draft、其余状态各一条：旧实现「单游标拉一页再前端
 * filter」在这种分布下会让部分列**假空**，看板改为七列各自请求后才不会。
 * `reqPatchFailure` 专用于失败分支——PATCH 一律 503，且同一时刻同事已把它
 * 移到第三列 in_testing（见 PATCH 分支）。
 */
interface FixtureRequirement {
  id: string;
  number: number;
  title: string;
  summary: string;
  status: RequirementStatus;
  assignee: UserSummaryDto | null;
  priority: RequirementPriority | null;
  version: number;
  updatedBy: UserSummaryDto;
  updatedAt: string;
}

interface RequirementPatch {
  title?: string;
  summary?: string;
  status?: RequirementStatus;
  assignee?: UserSummaryDto | null;
  priority?: RequirementPriority | null;
}

interface FixtureArtifactVersion extends ArtifactVersionDetailDto {
  note: string | null;
}

/** PATCH 失败需求的真实状态在「第三列」——既不是原列也不是拖拽目标列。 */
const PATCH_FAILURE_ACTUAL_STATUS: RequirementStatus = "in_testing";

function initialRequirements(): Map<string, FixtureRequirement> {
  const seed = (
    id: string,
    number: number,
    title: string,
    status: RequirementStatus,
    assignee: UserSummaryDto | null,
  ): [string, FixtureRequirement] => [
    id,
    {
      id,
      number,
      title,
      summary: "",
      status,
      assignee,
      priority: null,
      version: 1,
      updatedBy: me,
      updatedAt: CREATED_AT,
    },
  ];
  return new Map([
    seed(GATE_C_FIXTURE_IDS.reqDraft1, GATE_C_FIXTURE_NUMBERS.reqDraft1, "看板草稿一", "draft", me),
    seed(GATE_C_FIXTURE_IDS.reqDraft2, GATE_C_FIXTURE_NUMBERS.reqDraft2, "看板草稿二", "draft", null),
    seed(
      GATE_C_FIXTURE_IDS.reqRefinement1,
      GATE_C_FIXTURE_NUMBERS.reqRefinement1,
      "正在梳理的需求",
      "in_refinement",
      teammate,
    ),
    seed(
      GATE_C_FIXTURE_IDS.reqPatchFailure,
      GATE_C_FIXTURE_NUMBERS.reqPatchFailure,
      "PATCH 真实失败需求",
      "draft",
      null,
    ),
    seed(GATE_C_FIXTURE_IDS.reqHold1, GATE_C_FIXTURE_NUMBERS.reqHold1, "暂缓中的需求", "on_hold", null),
  ]);
}

/**
 * 夹具里的人写内容与演示数据：项目名、人名、需求标题、材料名、评论、讨论消息，以及假 Lark 表里的内容
 * （表名、字段名、选项、行标题等，见 lark-fixture.ts）。
 * 只有系统生成的文字随界面语言变，这些原样显示（中英双语需求的用户原则）；
 * 英文冒烟检查「英文界面里有没有漏翻的中文」时，把它们当成允许出现的中文。
 */
export const GATE_C_FIXTURE_HUMAN_TEXTS: readonly string[] = [
  project.name,
  ...registeredUsers.map((user) => user.displayName),
  ...[...initialRequirements().values()].map((requirement) => requirement.title),
  PUBLISH_MATERIAL_NAME,
  DELETABLE_MATERIAL_NAME,
  ORDINARY_COMMENT_BODY,
  GATE_C_HISTORY_PUBLISH_NOTE,
  ROOM_WELCOME_BODY,
  ...GATE_C_LARK_HUMAN_TEXTS,
];

export async function startRequirementsServiceFixture(): Promise<RequirementsServiceFixture> {
  const eventClients = new Set<ServerResponse>();
  const requirements = initialRequirements();
  const initial = new Map([...requirements.entries()].map(([id, item]) => [id, { ...item }]));
  const targetRequirementId = GATE_C_FIXTURE_IDS.reqDraft1;
  const attachments = new Map<string, AttachmentDto>([
    [
      GATE_C_FIXTURE_IDS.attachment1,
      {
        id: GATE_C_FIXTURE_IDS.attachment1,
        requirementId: targetRequirementId,
        fileName: PUBLISH_MATERIAL_NAME,
        contentType: "text/plain",
        sizeBytes: 18,
        sha256: "a".repeat(64),
        uploadedBy: me,
        createdAt: MATERIALS_AT,
      },
    ],
    [
      GATE_C_FIXTURE_IDS.attachment2,
      {
        id: GATE_C_FIXTURE_IDS.attachment2,
        requirementId: targetRequirementId,
        fileName: DELETABLE_MATERIAL_NAME,
        contentType: "text/plain",
        sizeBytes: 16,
        sha256: "b".repeat(64),
        uploadedBy: me,
        createdAt: MATERIALS_AT,
      },
    ],
  ]);
  const artifactVersions: FixtureArtifactVersion[] = [];
  const comments: CommentDto[] = [
    {
      id: GATE_C_FIXTURE_IDS.commentOrdinary,
      requirementId: targetRequirementId,
      artifactVersionId: null,
      body: ORDINARY_COMMENT_BODY,
      author: me,
      createdAt: MATERIALS_AT,
    },
  ];

  // ---------- 活动时间线（与远程服务一致：只收录 REQUIREMENT_ACTIVITY_ACTIONS） ----------
  const activity: RequirementActivityEntryDto[] = [];
  let activitySequence = 0;
  const record = (
    entry: Omit<
      RequirementActivityEntryDto,
      "id" | "changes" | "comment" | "attachment" | "artifactVersion"
    > &
      Partial<
        Pick<
          RequirementActivityEntryDto,
          "changes" | "comment" | "attachment" | "artifactVersion"
        >
      >,
  ): void => {
    activity.push({
      id: fixtureUuid(500 + ++activitySequence),
      changes: [],
      comment: null,
      attachment: null,
      artifactVersion: null,
      ...entry,
    });
  };
  for (const requirement of requirements.values()) {
    record({
      requirementId: requirement.id,
      actor: me,
      action: "requirement.created",
      resourceType: "requirement",
      resourceId: requirement.id,
      createdAt: CREATED_AT,
    });
  }
  for (const attachment of attachments.values()) {
    record({
      requirementId: attachment.requirementId,
      actor: attachment.uploadedBy,
      action: "attachment.created",
      resourceType: "attachment",
      resourceId: attachment.id,
      attachment: { id: attachment.id, fileName: attachment.fileName },
      createdAt: attachment.createdAt,
    });
  }
  for (const comment of comments) {
    record({
      requirementId: comment.requirementId,
      actor: comment.author,
      action: "comment.created",
      resourceType: "comment",
      resourceId: comment.id,
      comment: { id: comment.id, body: comment.body },
      createdAt: comment.createdAt,
    });
  }

  // 确认版停用前发布过的一版（只读历史）：版本、发布说明评论（并入发布条目，不单独成条）与活动。
  {
    const publishMaterial = attachments.get(GATE_C_FIXTURE_IDS.attachment1)!;
    const historyNote = GATE_C_HISTORY_PUBLISH_NOTE;
    artifactVersions.push({
      id: GATE_C_FIXTURE_IDS.artifactVersion1,
      requirementId: targetRequirementId,
      versionNumber: 1,
      publishedBy: me,
      publishedAt: HISTORY_PUBLISHED_AT,
      fileCount: 1,
      note: historyNote,
      files: [
        {
          id: GATE_C_FIXTURE_IDS.artifactFile1,
          artifactVersionId: GATE_C_FIXTURE_IDS.artifactVersion1,
          attachmentId: publishMaterial.id,
          fileName: publishMaterial.fileName,
          sizeBytes: publishMaterial.sizeBytes,
          sha256: publishMaterial.sha256,
        },
      ],
    });
    comments.push({
      id: GATE_C_FIXTURE_IDS.commentArtifact1,
      requirementId: targetRequirementId,
      artifactVersionId: GATE_C_FIXTURE_IDS.artifactVersion1,
      body: historyNote,
      author: me,
      createdAt: HISTORY_PUBLISHED_AT,
    });
    record({
      requirementId: targetRequirementId,
      actor: me,
      action: "artifact_version.published",
      resourceType: "artifact_version",
      resourceId: GATE_C_FIXTURE_IDS.artifactVersion1,
      artifactVersion: { id: GATE_C_FIXTURE_IDS.artifactVersion1, versionNumber: 1, fileCount: 1, note: historyNote },
      createdAt: HISTORY_PUBLISHED_AT,
    });
  }

  // ---------- 项目成员（项目成员与角色 M2）：我是管理员、同事是成员；新同事已注册、不在项目里 ----------
  interface FixtureMember {
    role: ProjectRole;
    addedBy: UserSummaryDto | null;
    addedAt: string;
    updatedAt: string;
  }
  const members = new Map<string, FixtureMember>([
    [me.id, { role: "admin", addedBy: null, addedAt: CREATED_AT, updatedAt: CREATED_AT }],
    [teammate.id, { role: "member", addedBy: null, addedAt: CREATED_AT, updatedAt: CREATED_AT }],
  ]);
  const memberAudit: AuditEntryDto[] = [];
  const memberDto = (userId: string, entry: FixtureMember): ProjectMemberDto => ({
    userId,
    loginName: LOGIN_NAMES[userId] ?? userId,
    displayName: registeredUsers.find((user) => user.id === userId)?.displayName ?? userId,
    role: entry.role,
    addedBy: entry.addedBy,
    addedAt: entry.addedAt,
    updatedAt: entry.updatedAt,
  });
  const listMembers = (): ProjectMemberDto[] =>
    [...members.entries()]
      .map(([userId, entry]) => memberDto(userId, entry))
      .toSorted((left, right) => (left.role === right.role ? left.addedAt.localeCompare(right.addedAt) : left.role === "admin" ? -1 : 1));
  const adminCount = () => [...members.values()].filter((entry) => entry.role === "admin").length;
  /** 与云端同形：带「我的角色」（新云端总是返回）。 */
  const projectDto = (): ProjectDto => ({ ...project, ...(members.has(me.id) ? { myRole: members.get(me.id)!.role } : {}) });
  const recordMember = (action: string, userId: string, before: FixtureMember | null, after: FixtureMember | null) => {
    const name = registeredUsers.find((user) => user.id === userId)?.displayName ?? userId;
    memberAudit.unshift({
      id: fixtureUuid(900 + memberAudit.length),
      actor: me,
      resourceType: "project_member",
      resourceId: userId,
      action: action as AuditEntryDto["action"],
      before: before === null ? null : { userId, displayName: name, role: before.role },
      after: after === null ? null : { userId, displayName: name, role: after.role },
      createdAt: new Date().toISOString(),
    });
  };
  const lastAdmin = (response: ServerResponse) =>
    json(response, 409, { error: { code: "PROJECT_LAST_ADMIN", message: "A project needs at least one admin. Make someone else an admin first" } });

  let eventSequence = 0;
  let remoteFailure = false;
  const readMarks = new Map<string, string>();

  const writeEvent = (frame: string) => {
    for (const client of eventClients) client.write(frame);
  };
  /** 需求事件（无名事件）：需求、评论等，以及外部看板的 `external_board.changed` / `external_item.changed`。 */
  const publish = (fields: Omit<RequirementsEventDto, "id" | "projectId" | "occurredAt">) => {
    const event: RequirementsEventDto = {
      id: fixtureUuid(100 + ++eventSequence),
      projectId: project.id,
      ...fields,
      occurredAt: new Date().toISOString(),
    };
    writeEvent(`data: ${JSON.stringify(event)}\n\n`);
  };

  // ---------- 团队运维账号（ops-fixture.ts）：我是管理员；分配只给项目成员；移出成员时取消他的分配 ----------
  const ops = createOpsFixture({
    projectId: project.id,
    me,
    isMember: (userId) => members.has(userId),
    meIsAdmin: () => members.get(me.id)?.role === "admin",
    userOf: (userId) => registeredUsers.find((user) => user.id === userId) ?? null,
    emitChanged: () => publish({ type: "ops_accounts.changed" }),
  });

  // ---------- 讨论、Agent 与外部看板（collab-fixture.ts）：项目默认房间一直在；外部看板由 Lark 步骤打开 ----------
  let roomEventSequence = 0;
  const collab = createCollabFixture({
    project,
    me,
    users,
    projectRoom: {
      id: GATE_C_FIXTURE_IDS.projectRoom,
      createdAt: CREATED_AT,
      welcome: { id: GATE_C_FIXTURE_IDS.roomWelcomeMessage, author: teammate, body: ROOM_WELCOME_BODY, createdAt: ROOM_WELCOME_AT },
    },
    mentionAllLabel: MENTION_ALL_LABEL,
    emitRequirementsEvent: (event) => publish(event),
    // 房间事件：SSE 事件名 room，id 是单调递增的序号（本机服务断线重连时据此补发）。
    emitRoomEvent: (event) => {
      const dto: RoomEventDto = { ...event, id: (roomEventSequence += 1), occurredAt: new Date().toISOString() };
      writeEvent(`event: room\nid: ${String(dto.id)}\ndata: ${JSON.stringify(dto)}\n\n`);
    },
    requirementRef: (requirementId) => {
      const found = requirements.get(requirementId);
      return found === undefined ? null : { id: found.id, number: found.number };
    },
  });

  const listAttachments = (requirementId: string): AttachmentDto[] =>
    [...attachments.values()].filter((attachment) => attachment.requirementId === requirementId);
  const toDto = (item: FixtureRequirement): RequirementDto => ({
    id: item.id,
    projectId: project.id,
    number: item.number,
    title: item.title,
    summary: item.summary,
    status: item.status,
    assignee: item.assignee,
    priority: item.priority,
    commentCount: comments.filter((comment) => comment.requirementId === item.id).length,
    attachmentCount: listAttachments(item.id).length,
    createdBy: me,
    updatedBy: item.updatedBy,
    createdAt: CREATED_AT,
    updatedAt: item.updatedAt,
    version: item.version,
  });
  const toDetail = (item: FixtureRequirement): RequirementDetailDto => ({
    ...toDto(item),
    project: {
      id: project.id,
      name: project.name,
      isArchived: project.isArchived,
      version: project.version,
    },
  });
  const artifactSummary = (version: FixtureArtifactVersion): ArtifactVersionDto => ({
    id: version.id,
    requirementId: version.requirementId,
    versionNumber: version.versionNumber,
    publishedBy: version.publishedBy,
    publishedAt: version.publishedAt,
    fileCount: version.fileCount,
  });
  const artifactDetail = (version: FixtureArtifactVersion): ArtifactVersionDetailDto => ({
    ...artifactSummary(version),
    files: version.files,
  });
  const emit = (type: RequirementsEventType, requirementId: string, requirementVersion: number) =>
    publish({ type, requirementId, requirementVersion });

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    // 与远程服务同形的健康检查：设置页「需求服务 · 测试连接」与诊断页用它判断连通。
    if (request.method === "GET" && url.pathname === "/v2/health") {
      return json(response, 200, {
        service: "suduo-requirements-service",
        status: "ok",
        // 假云端没有 AI 协作的路由（共享对象、规范、协作记录）：不声明 ai_collab_v1，界面据此隐藏入口。
        // 讨论与会话互通（session_shares_v1、room_share_cards_v1）默认关着，由 enableRoomSessionBridge() 打开、disableRoomSessionBridge() 关回。
        // 外部看板（external_board_v1）等 Lark 步骤打开后才声明（collab-fixture.ts），之前的步骤看到的界面不变。
        features: CLOUD_FEATURES.filter(
          (feature) =>
            !GATE_C_UNSUPPORTED_FEATURES.has(feature) &&
            (feature !== "external_board_v1" || collab.externalBoardEnabled()) &&
            (!GATE_C_BRIDGE_FEATURES.has(feature) || collab.roomSessionBridgeEnabled()),
        ),
        database: { status: "ok", schemaVersion: 0 },
        uptimeMs: 1,
      });
    }
    if (request.method === "POST" && url.pathname === "/v2/auth/login") {
      return json<AuthSessionDto>(response, 200, {
        accessToken: "gate-c-fixture-token",
        tokenType: "Bearer",
        expiresAt: "2030-01-01T00:00:00.000Z",
        user: currentUser,
      });
    }
    if (request.method === "GET" && url.pathname === "/v2/auth/me") {
      return json<CurrentUserDto>(response, 200, currentUser);
    }
    if (request.method === "GET" && url.pathname === "/v2/users") {
      return json<ListUsersResponse>(response, 200, {
        items: registeredUsers.map((user) => ({ ...user, loginName: LOGIN_NAMES[user.id] ?? user.id })).toSorted(
          (left, right) =>
            left.displayName.localeCompare(right.displayName) || left.id.localeCompare(right.id),
        ),
      });
    }
    if (request.method === "GET" && url.pathname === "/v2/projects") {
      return json<ListProjectsResponse>(response, 200, { items: members.has(me.id) ? [projectDto()] : [], nextCursor: null });
    }
    if (request.method === "GET" && url.pathname === `/v2/projects/${project.id}`) {
      return json<ProjectDto>(response, 200, projectDto());
    }
    // 项目成员（项目成员与角色 4.1，与云端同形）：名单；加人（新加入 201 / 已是成员改角色 200）、改角色、移除；最后一位管理员 409。
    if (url.pathname === `/v2/projects/${project.id}/members`) {
      if (request.method === "GET") return json<ListProjectMembersResponse>(response, 200, { items: listMembers() });
      if (request.method === "POST") {
        const body = (await requestJson(request)) as { userId?: unknown; role?: unknown };
        const userId = typeof body.userId === "string" ? body.userId : "";
        const role = body.role === "admin" || body.role === "member" ? body.role : null;
        if (role === null) return validationError(response);
        if (!registeredUsers.some((user) => user.id === userId)) return notFound(response);
        const before = members.get(userId) ?? null;
        if (before !== null && before.role === "admin" && role === "member" && adminCount() === 1) return lastAdmin(response);
        const now = new Date().toISOString();
        const after: FixtureMember = before === null ? { role, addedBy: me, addedAt: now, updatedAt: now } : { ...before, role, updatedAt: now };
        members.set(userId, after);
        if (before === null) recordMember("project_member.added", userId, null, after);
        else if (before.role !== role) recordMember("project_member.role_changed", userId, before, after);
        publish({ type: "project.members_changed", userId });
        return json<ProjectMemberDto>(response, before === null ? 201 : 200, memberDto(userId, after));
      }
    }
    const memberMatch = /^\/v2\/projects\/([^/]+)\/members\/([^/]+)$/u.exec(url.pathname);
    if (memberMatch?.[1] === project.id && memberMatch[2] !== undefined) {
      const userId = decodeURIComponent(memberMatch[2]);
      const before = members.get(userId);
      if (before === undefined) return notFound(response);
      if (request.method === "PATCH") {
        const body = (await requestJson(request)) as { role?: unknown };
        const role = body.role === "admin" || body.role === "member" ? body.role : null;
        if (role === null) return validationError(response);
        if (before.role === "admin" && role === "member" && adminCount() === 1) return lastAdmin(response);
        const after: FixtureMember = { ...before, role, updatedAt: new Date().toISOString() };
        members.set(userId, after);
        if (before.role !== role) recordMember("project_member.role_changed", userId, before, after);
        publish({ type: "project.members_changed", userId });
        return json<ProjectMemberDto>(response, 200, memberDto(userId, after));
      }
      if (request.method === "DELETE") {
        if (before.role === "admin" && adminCount() === 1) return lastAdmin(response);
        members.delete(userId);
        recordMember(userId === me.id ? "project_member.left" : "project_member.removed", userId, before, null);
        publish({ type: "project.members_changed", userId });
        ops.onMemberRemoved(userId);
        response.statusCode = 204;
        return response.end();
      }
    }
    // 团队运维账号（与云端同形）：账号、分配、取凭据、使用记录、传输情况。
    if (await ops.handle(request, response, url)) return;
    if (
      request.method === "GET" &&
      url.pathname === `/v2/projects/${project.id}/requirements`
    ) {
      return listRequirements(url, response);
    }
    const byNumberMatch = /^\/v2\/projects\/([^/]+)\/requirements\/by-number\/(\d+)$/u.exec(
      url.pathname,
    );
    if (request.method === "GET" && byNumberMatch?.[1] && byNumberMatch[2]) {
      const number = Number(byNumberMatch[2]);
      const found = decodeURIComponent(byNumberMatch[1]) === project.id
        ? [...requirements.values()].find((item) => item.number === number)
        : undefined;
      return found
        ? json<RequirementDetailDto>(response, 200, toDetail(found))
        : notFound(response);
    }
    if (request.method === "GET" && url.pathname === `/v2/projects/${project.id}/stats`) {
      if (remoteFailure) return remoteUnavailable(response);
      const statusCounts = Object.fromEntries(
        REQUIREMENT_STATUSES.map((status) => [status, 0]),
      ) as Record<RequirementStatus, number>;
      for (const requirement of requirements.values()) {
        statusCounts[requirement.status] += 1;
      }
      const stale = requirements.get(GATE_C_FIXTURE_IDS.reqDraft1);
      return json<ProjectStatsResponse>(response, 200, {
        statusCounts,
        staleTotal: stale === undefined ? 0 : 1,
        staleRequirements: stale === undefined ? [] : [{
          id: stale.id,
          number: stale.number,
          title: stale.title,
          status: stale.status,
          staleDays: 16,
          level: "notice",
          lastUpdatedBy: me,
          updatedAt: CREATED_AT,
        }],
        transitions: [
          { date: "2026-08-23", count: 1, byStatus: { in_development: 1 } },
          { date: "2026-08-24", count: 2, byStatus: { in_testing: 1, completed: 1 } },
        ],
      });
    }
    if (request.method === "GET" && url.pathname === "/v2/requirements") {
      if (remoteFailure) return remoteUnavailable(response);
      const ids = (url.searchParams.get("ids") ?? "").split(",").filter(Boolean);
      return json<ListRequirementsByIdsResponse>(response, 200, {
        items: ids
          .map((id) => requirements.get(id))
          .filter((item): item is FixtureRequirement => item !== undefined)
          .map(toDto),
      });
    }
    const activityMatch = /^\/v2\/requirements\/([^/]+)\/activity$/u.exec(url.pathname);
    if (request.method === "GET" && activityMatch?.[1]) {
      const requirementId = decodeURIComponent(activityMatch[1]);
      if (!requirements.has(requirementId)) return notFound(response);
      // 最新在前；夹具条目少，一页返回。
      return json<ListRequirementActivityResponse>(response, 200, {
        items: activity
          .filter((entry) => entry.requirementId === requirementId)
          .toSorted(
            (left, right) =>
              right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id),
          ),
        nextCursor: null,
      });
    }
    const attachmentsMatch = /^\/v2\/requirements\/([^/]+)\/attachments$/u.exec(url.pathname);
    if (request.method === "GET" && attachmentsMatch?.[1]) {
      const requirementId = decodeURIComponent(attachmentsMatch[1]);
      const found = requirements.get(requirementId);
      if (!found) return notFound(response);
      return json<ListAttachmentsResponse>(response, 200, {
        items: listAttachments(requirementId),
        requirementVersion: found.version,
      });
    }
    const versionsMatch = /^\/v2\/requirements\/([^/]+)\/artifact-versions$/u.exec(
      url.pathname,
    );
    if (request.method === "GET" && versionsMatch?.[1]) {
      const requirementId = decodeURIComponent(versionsMatch[1]);
      return json<ListArtifactVersionsResponse>(response, 200, {
        items: artifactVersions
          .filter((artifactVersion) => artifactVersion.requirementId === requirementId)
          .toSorted((left, right) => right.versionNumber - left.versionNumber)
          .map(artifactSummary),
      });
    }
    const commentsMatch = /^\/v2\/requirements\/([^/]+)\/comments$/u.exec(url.pathname);
    if (request.method === "GET" && commentsMatch?.[1]) {
      const requirementId = decodeURIComponent(commentsMatch[1]);
      return json<ListCommentsResponse>(response, 200, {
        items: comments.filter((comment) => comment.requirementId === requirementId),
        nextCursor: null,
      });
    }
    if (request.method === "POST" && commentsMatch?.[1]) {
      // 与远程服务一致：发评论写一条活动并广播 comment.created（跨窗口实时验证用它）。
      const requirementId = decodeURIComponent(commentsMatch[1]);
      const requirement = requirements.get(requirementId);
      if (!requirement) return notFound(response);
      const body = await requestJson(request) as { body?: unknown };
      if (typeof body.body !== "string" || body.body.trim() === "") return validationError(response);
      const createdAt = new Date().toISOString();
      const comment: CommentDto = {
        id: fixtureUuid(600 + comments.length),
        requirementId,
        artifactVersionId: null,
        body: body.body.trim(),
        author: me,
        createdAt,
      };
      comments.unshift(comment);
      record({
        requirementId,
        actor: me,
        action: "comment.created",
        resourceType: "comment",
        resourceId: comment.id,
        comment: { id: comment.id, body: comment.body },
        createdAt,
      });
      json<CommentDto>(response, 201, comment);
      emit("comment.created", requirementId, requirement.version);
      return;
    }
    const readMatch = /^\/v2\/requirements\/([^/]+)\/read$/u.exec(url.pathname);
    if (request.method === "PUT" && readMatch?.[1]) {
      const requirementId = decodeURIComponent(readMatch[1]);
      if (!requirements.has(requirementId)) return notFound(response);
      const body = await requestJson(request);
      const upTo = typeof body === "object" && body !== null ? (body as { upTo?: unknown }).upTo : undefined;
      if (upTo !== undefined && (typeof upTo !== "string" || Number.isNaN(Date.parse(upTo)))) return validationError(response);
      // 与需求服务一致：不晚于此刻、只往前走。
      const now = Date.now();
      const next = Math.min(upTo === undefined ? now : Date.parse(upTo), now);
      const previous = readMarks.get(requirementId);
      if (previous === undefined || Date.parse(previous) < next) readMarks.set(requirementId, new Date(next).toISOString());
      response.writeHead(204);
      response.end();
      return;
    }
    const artifactMatch = /^\/v2\/artifact-versions\/([^/]+)$/u.exec(url.pathname);
    if (request.method === "GET" && artifactMatch?.[1]) {
      const artifactVersion = artifactVersions.find(
        (item) => item.id === decodeURIComponent(artifactMatch[1] ?? ""),
      );
      return artifactVersion
        ? json<ArtifactVersionDetailDto>(response, 200, artifactDetail(artifactVersion))
        : notFound(response);
    }
    const attachmentDeleteMatch = /^\/v2\/attachments\/([^/]+)\/content$/u.exec(
      url.pathname,
    );
    // 取附件内容（文件查看器在手机上点附件名直接看文本）：两份预置的文本附件按声明的大小给内容。
    if (request.method === "GET" && attachmentDeleteMatch?.[1]) {
      const attachment = attachments.get(decodeURIComponent(attachmentDeleteMatch[1]));
      const body = attachment === undefined ? undefined : FIXTURE_ATTACHMENT_BODIES[attachment.id];
      if (attachment === undefined || body === undefined) return notFound(response);
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8", "content-length": String(Buffer.byteLength(body)) });
      response.end(body);
      return;
    }
    if (request.method === "DELETE" && attachmentDeleteMatch?.[1]) {
      const attachment = attachments.get(decodeURIComponent(attachmentDeleteMatch[1]));
      const requirement = attachment ? requirements.get(attachment.requirementId) : undefined;
      if (!attachment || !requirement) return notFound(response);
      attachments.delete(attachment.id);
      record({
        requirementId: requirement.id,
        actor: me,
        action: "attachment.deleted",
        resourceType: "attachment",
        resourceId: attachment.id,
        attachment: { id: attachment.id, fileName: attachment.fileName },
        createdAt: new Date().toISOString(),
      });
      return json<AttachmentMutationResponse>(response, 200, {
        attachment,
        requirementVersion: requirement.version,
      });
    }
    if (request.method === "GET" && url.pathname === "/v2/audit") {
      if (remoteFailure) return remoteUnavailable(response);
      const belongsToProject = url.searchParams.get("projectId") === project.id;
      // 成员变动只在带 resourceType=project_member 时返回（与云端一致）。
      if (url.searchParams.get("resourceType") === "project_member") {
        return json<ListAuditResponse>(response, 200, { items: belongsToProject ? memberAudit : [], nextCursor: null });
      }
      const entry: AuditEntryDto = {
        id: GATE_C_FIXTURE_IDS.auditStatusChange,
        actor: me,
        resourceType: "requirement",
        resourceId: GATE_C_FIXTURE_IDS.reqDraft1,
        action: "requirement.status_changed",
        before: { status: "draft" },
        after: { status: "in_development" },
        createdAt: "2026-08-24T10:00:00.000Z",
      };
      return json<ListAuditResponse>(response, 200, {
        items: belongsToProject ? [entry] : [],
        nextCursor: null,
      });
    }
    const requirementMatch = /^\/v2\/requirements\/([^/]+)$/u.exec(url.pathname);
    if (request.method === "GET" && requirementMatch?.[1]) {
      const found = requirements.get(decodeURIComponent(requirementMatch[1]));
      return found ? json<RequirementDetailDto>(response, 200, toDetail(found)) : notFound(response);
    }
    if (request.method === "PATCH" && requirementMatch?.[1]) {
      const found = requirements.get(decodeURIComponent(requirementMatch[1]));
      if (!found) return notFound(response);
      if (found.id === GATE_C_FIXTURE_IDS.reqPatchFailure) {
        // 写入真实失败（依赖不可用），而同一时刻同事已把它移到第三列：
        // 前端回滚后重新拉取，应按真实状态落位，而不是回弹原列或停在拖拽目标列。
        // 刻意不广播 SSE——要验证的是前端失败后自己的回查，不是实时事件。
        if (found.status !== PATCH_FAILURE_ACTUAL_STATUS) {
          applyChange(found, teammate, { status: PATCH_FAILURE_ACTUAL_STATUS });
          found.version = 9;
        }
        return json(response, 503, {
          error: { code: "DEPENDENCY_UNAVAILABLE", message: "fixture PATCH dependency unavailable" },
        });
      }
      const body = await requestJson(request) as {
        title?: unknown;
        summary?: unknown;
        status?: unknown;
        assigneeId?: unknown;
        priority?: unknown;
      };
      const patch: RequirementPatch = {};
      if (body.title !== undefined) {
        if (typeof body.title !== "string" || body.title.trim() === "") return validationError(response);
        patch.title = body.title;
      }
      if (body.summary !== undefined) {
        if (typeof body.summary !== "string") return validationError(response);
        patch.summary = body.summary;
      }
      if (body.status !== undefined) {
        if (!isRequirementStatus(body.status)) return validationError(response);
        patch.status = body.status;
      }
      if (body.assigneeId !== undefined) {
        const assignee = body.assigneeId === null
          ? null
          : users.find((candidate) => candidate.id === body.assigneeId);
        if (assignee === undefined) return validationError(response);
        patch.assignee = assignee;
      }
      if (body.priority !== undefined) {
        if (body.priority !== null && !(REQUIREMENT_PRIORITIES as readonly unknown[]).includes(body.priority)) {
          return validationError(response);
        }
        patch.priority = body.priority as RequirementPriority | null;
      }
      if (Object.keys(patch).length === 0) return validationError(response);
      // 刻意不广播 requirement.changed：带外修改要能让另一个窗口保持旧数据。
      applyChange(found, me, patch);
      return json<RequirementDto>(response, 200, toDto(found));
    }
    const requirementRoomsMatch = /^\/v2\/requirements\/([^/]+)\/rooms$/u.exec(url.pathname);
    if (request.method === "GET" && requirementRoomsMatch?.[1]) {
      // 需求下没有讨论（建需求讨论不在 gate-c 范围内）。
      if (!requirements.has(decodeURIComponent(requirementRoomsMatch[1]))) return notFound(response);
      return json<ListRoomsResponse>(response, 200, { items: [] });
    }
    if (request.method === "GET" && url.pathname === "/v2/events") {
      response.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      response.write("retry: 10000\n\n");
      eventClients.add(response);
      request.once("close", () => eventClients.delete(response));
      return;
    }
    // 讨论（项目默认房间与外部讨论）、Agent 与任务、外部看板（打开之前与改动前一样：只有项目默认房间，Agent 登记 404）。
    if (await collab.handle(request, response, url)) return;
    notFound(response);
  });

  /** 列表：状态、搜索（标题 / 描述，形如编号时同时按编号）、负责人、优先级；按更新时间倒序，`sort=priority` 时先按优先级。 */
  function listRequirements(url: URL, response: ServerResponse): void {
    const status = url.searchParams.get("status");
    if (status !== null && !isRequirementStatus(status)) return validationError(response);
    const search = url.searchParams.get("search");
    if (search !== null && search.trim() === "") return validationError(response);
    const assignee = url.searchParams.get("assignee");
    let assigneeId: string | null | undefined;
    if (assignee === REQUIREMENT_ASSIGNEE_FILTER_ME) assigneeId = me.id;
    else if (assignee === REQUIREMENT_ASSIGNEE_FILTER_NONE) assigneeId = null;
    else if (assignee !== null) {
      if (!UUID.test(assignee)) return validationError(response);
      assigneeId = assignee;
    }
    const priorityParam = url.searchParams.get("priority");
    const priorities = priorityParam === null ? null : parseRequirementPriorityFilter(priorityParam);
    if (priorityParam !== null && priorities === null) return validationError(response);
    const sort = url.searchParams.get("sort");
    if (sort !== null && sort !== "updated" && sort !== "priority") return validationError(response);
    const needle = search?.trim().toLowerCase();
    const number = search === null ? null : parseRequirementNumberQuery(search);
    const matched = [...requirements.values()]
      .filter((item) => status === null || item.status === status)
      .filter(
        (item) =>
          needle === undefined ||
          item.title.toLowerCase().includes(needle) ||
          item.summary.toLowerCase().includes(needle) ||
          item.number === number,
      )
      .filter((item) => assigneeId === undefined || (item.assignee?.id ?? null) === assigneeId)
      .filter(
        (item) =>
          priorities === null ||
          priorities.includes(item.priority ?? REQUIREMENT_PRIORITY_FILTER_NONE),
      )
      .toSorted(
        (left, right) =>
          (sort === "priority" ? requirementPriorityRank(right.priority) - requirementPriorityRank(left.priority) : 0) ||
          right.updatedAt.localeCompare(left.updatedAt) ||
          right.id.localeCompare(left.id),
      );
    const offset = Number(url.searchParams.get("cursor") ?? "0");
    const limit = Number(url.searchParams.get("limit") ?? "50");
    const page = matched.slice(offset, offset + limit);
    json<ListRequirementsResponse>(response, 200, {
      items: page.map(toDto),
      nextCursor: offset + limit < matched.length ? String(offset + limit) : null,
    });
  }

  /** 与远程服务一致：正文版本只随标题 / 描述 / 状态的实际变化递增，改负责人、优先级不递增；每项变化记一条活动。 */
  function applyChange(
    requirement: FixtureRequirement,
    actor: UserSummaryDto,
    patch: RequirementPatch,
  ): void {
    const at = new Date().toISOString();
    const edits: RequirementActivityChangeDto[] = [];
    if (patch.title !== undefined && patch.title !== requirement.title) {
      edits.push({ field: "title", from: requirement.title, to: patch.title });
      requirement.title = patch.title;
    }
    if (patch.summary !== undefined && patch.summary !== requirement.summary) {
      edits.push({ field: "summary", from: requirement.summary, to: patch.summary });
      requirement.summary = patch.summary;
    }
    const base = {
      requirementId: requirement.id,
      actor,
      resourceType: "requirement" as const,
      resourceId: requirement.id,
      createdAt: at,
    };
    if (edits.length > 0) record({ ...base, action: "requirement.updated", changes: edits });
    let bodyChanged = edits.length > 0;
    if (patch.status !== undefined && patch.status !== requirement.status) {
      record({
        ...base,
        action: "requirement.status_changed",
        changes: [{ field: "status", from: requirement.status, to: patch.status }],
      });
      requirement.status = patch.status;
      bodyChanged = true;
    }
    if (patch.assignee !== undefined && (patch.assignee?.id ?? null) !== (requirement.assignee?.id ?? null)) {
      record({
        ...base,
        action: "requirement.assignee_changed",
        changes: [{ field: "assignee", from: requirement.assignee, to: patch.assignee }],
      });
      requirement.assignee = patch.assignee;
    }
    if (patch.priority !== undefined && patch.priority !== requirement.priority) {
      record({
        ...base,
        action: "requirement.priority_changed",
        changes: [{ field: "priority", from: requirement.priority, to: patch.priority }],
      });
      requirement.priority = patch.priority;
    }
    if (bodyChanged) requirement.version += 1;
    requirement.updatedBy = actor;
    requirement.updatedAt = at;
  }

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    await closeServer(server, eventClients);
    throw new Error("requirements fixture did not receive a TCP port");
  }
  return {
    origin: `http://127.0.0.1:${String(address.port)}`,
    projectId: project.id,
    setRemoteFailure(enabled) {
      remoteFailure = enabled;
    },
    changeRequirement(id, patch) {
      const current = requirements.get(id);
      if (!current) throw new Error(`fixture requirement not found: ${id}`);
      requirements.set(id, {
        ...current,
        ...patch,
        version: current.version + 1,
        updatedAt: new Date().toISOString(),
      });
    },
    restoreRequirement(id) {
      const snapshot = initial.get(id);
      if (!snapshot) throw new Error(`fixture initial requirement not found: ${id}`);
      requirements.set(id, { ...snapshot });
    },
    readMarkOf: (requirementId) => readMarks.get(requirementId),
    roomMessageBodies: () => collab.projectRoomMessageBodies(),
    enableExternalBoard: () => collab.enableExternalBoard(),
    enableRoomSessionBridge: () => collab.enableRoomSessionBridge(),
    disableRoomSessionBridge: () => collab.disableRoomSessionBridge(),
    collab,
    opsAccountCount: () => ops.accountCount(),
    close: () => closeServer(server, eventClients),
  };
}

function isRequirementStatus(value: unknown): value is RequirementStatus {
  return typeof value === "string" && (REQUIREMENT_STATUSES as readonly string[]).includes(value);
}

async function closeServer(server: Server, eventClients: Set<ServerResponse>): Promise<void> {
  for (const response of eventClients) response.end();
  eventClients.clear();
  await new Promise<void>((resolveClose, rejectClose) => {
    server.close((error) => (error ? rejectClose(error) : resolveClose()));
  });
}
