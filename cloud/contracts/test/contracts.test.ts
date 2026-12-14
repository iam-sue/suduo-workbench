import { describe, expect, expectTypeOf, it } from "vitest";
import {
  AUDIT_ACTIONS,
  RECORDED_AUDIT_ACTIONS,
  ROOM_AUDIT_ACTIONS,
  REQUIREMENT_ACTIVITY_ACTIONS,
  REQUIREMENTS_V2_SCHEMAS,
  REQUIREMENT_PRIORITIES,
  REQUIREMENT_COMMENT_MAX_FILES,
  AI_COLLAB_AUDIT_ACTIONS,
  CLOUD_FEATURES,
  EXTERNAL_BOARD_AUDIT_ACTIONS,
  EXTERNAL_ITEM_ACTIVITY_ACTIONS,
  PROJECT_MEMBER_AUDIT_ACTIONS,
  PROJECT_INVITATION_AUDIT_ACTIONS,
  OPS_ACCOUNT_AUDIT_ACTIONS,
  OPS_USAGE_FINAL_STATUSES,
  truncateOpsText,
  validateOpsConnection,
  validateOpsSecret,
  AUDIT_RESOURCE_TYPES,
  PROJECT_ROLES,
  REQUIREMENTS_EVENT_TYPES,
  REQUIREMENTS_V2_ERROR_CODES,
  agentShareClosedFallback,
  EXTERNAL_TOKEN_PATTERN,
  CHANGE_PROPOSAL_MAX_FIELDS,
  REQUIREMENTS_V2_ROOM_SCHEMAS,
  ROOM_EVENT_TYPES,
  ROOM_SHARE_CARD_KINDS,
  changeProposalAppliedFallback,
  changeProposalStatus,
  formatExternalItemNumber,
  formatRequirementNumber,
  parseRequirementNumberQuery,
  parseRequirementPriorityFilter,
  requirementPriorityFromRank,
  requirementPriorityRank,
} from "../src/index.js";
import type {
  FinishOpsUsageResponse,
  OpsAccountAssigneeDto,
  PutOpsAccountAssignmentsResponse,
  CommentDto,
  CommentFileDto,
  CreateCommentRequest,
  CreateRequirementRequest,
  RequirementActivityEntryDto,
  RequirementDto,
  RequirementPriority,
  UpdateProjectRequest,
  UpdateRequirementRequest,
  UserSummaryDto,
  RequirementsEventDto,
  ExternalItemChangedPart,
  ProjectDto,
  ProjectMemberDto,
  ListUsersResponse,
  PublishRoomShareCardRequest,
  RoomMessageDto,
  RoomShareCardContent,
  RoomShareCardDto,
  RoomShareCardSummaryDto,
} from "../src/index.js";

describe("需求编号", () => {
  it("展示为 REQ-<编号>", () => {
    expect(formatRequirementNumber(128)).toBe("REQ-128");
  });

  it("识别纯数字、REQ- 前缀（不分大小写）、空格与 # 形式", () => {
    for (const input of ["128", "REQ-128", "req-128", "Req128", "REQ 128", "#128", " 128 ", "0128"]) {
      expect(parseRequirementNumberQuery(input), input).toBe(128);
    }
  });

  it("非编号形态与越界值返回 null", () => {
    for (const input of ["", "0", "REQ-", "REQ-12a", "登录 128", "1234567890", "-1", "12.5"]) {
      expect(parseRequirementNumberQuery(input), input).toBeNull();
    }
  });
});

describe("需求 DTO 与请求", () => {
  it("需求 DTO 带编号、负责人与计数；评论与附件计数", () => {
    expectTypeOf<RequirementDto["number"]>().toEqualTypeOf<number>();
    expectTypeOf<RequirementDto["assignee"]>().toEqualTypeOf<UserSummaryDto | null>();
    expectTypeOf<RequirementDto["commentCount"]>().toEqualTypeOf<number>();
    expectTypeOf<RequirementDto["attachmentCount"]>().toEqualTypeOf<number>();
  });

  it("创建时描述可省略，创建与更新都可设置或清空负责人", () => {
    expectTypeOf<{ title: string }>().toMatchTypeOf<CreateRequirementRequest>();
    expectTypeOf<{ assigneeId: null }>().toMatchTypeOf<UpdateRequirementRequest>();
    expect(REQUIREMENTS_V2_SCHEMAS.createRequirement.required).toEqual(["title"]);
    expect(REQUIREMENTS_V2_SCHEMAS.createRequirement.properties.summary.minLength).toBe(0);
    expect(REQUIREMENTS_V2_SCHEMAS.updateRequirement.anyOf).toContainEqual({
      required: ["assigneeId"],
    });
  });

  it("项目改名 / 归档不带 expectedVersion，至少提供一个字段", () => {
    expectTypeOf<UpdateProjectRequest>().toEqualTypeOf<{ name?: string; isArchived?: boolean; playbook?: "light" | "docs" }>();
    expect(REQUIREMENTS_V2_SCHEMAS.updateProject).not.toHaveProperty("required");
    expect(Object.keys(REQUIREMENTS_V2_SCHEMAS.updateProject.properties)).toEqual([
      "name",
      "isArchived",
      "playbook",
    ]);
    expect(REQUIREMENTS_V2_SCHEMAS.updateProject.anyOf).toEqual([
      { required: ["name"] },
      { required: ["isArchived"] },
      { required: ["playbook"] },
    ]);
  });

  it("优先级可设置、可清空；更新至少一个字段时可以只改优先级", () => {
    expectTypeOf<RequirementDto["priority"]>().toEqualTypeOf<RequirementPriority | null | undefined>();
    expectTypeOf<{ priority: null }>().toMatchTypeOf<UpdateRequirementRequest>();
    expectTypeOf<{ title: string; priority: "urgent" }>().toMatchTypeOf<CreateRequirementRequest>();
    expect(REQUIREMENTS_V2_SCHEMAS.updateRequirement.anyOf).toContainEqual({ required: ["priority"] });
    expect(REQUIREMENTS_V2_SCHEMAS.createRequirement.properties.priority.enum).toEqual([
      "urgent",
      "high",
      "medium",
      "low",
      null,
    ]);
  });

  it("优先级筛选接受逗号分隔的档位与 none，排序只有 updated / priority", () => {
    const pattern = new RegExp(REQUIREMENTS_V2_SCHEMAS.listRequirements.properties.priority.pattern, "u");
    for (const value of ["urgent", "none", "urgent,high,none", "low,low"]) {
      expect(pattern.test(value), value).toBe(true);
    }
    for (const value of ["", "urgent,", ",high", "critical", "urgent high", "URGENT"]) {
      expect(pattern.test(value), value).toBe(false);
    }
    expect(REQUIREMENTS_V2_SCHEMAS.listRequirements.properties.sort.enum).toEqual(["updated", "priority"]);
    expect(parseRequirementPriorityFilter("urgent,none,urgent")).toEqual(["urgent", "none"]);
    expect(parseRequirementPriorityFilter("urgent,critical")).toBeNull();
  });

  it("优先级排序权重：越急越大，无为 0，可还原", () => {
    expect(REQUIREMENT_PRIORITIES.map(requirementPriorityRank)).toEqual([4, 3, 2, 1]);
    expect(requirementPriorityRank(null)).toBe(0);
    expect(requirementPriorityRank(undefined)).toBe(0);
    for (const priority of REQUIREMENT_PRIORITIES) {
      expect(requirementPriorityFromRank(requirementPriorityRank(priority))).toBe(priority);
    }
    expect(requirementPriorityFromRank(0)).toBeNull();
    expect(requirementPriorityFromRank(9)).toBeNull();
  });

  it("负责人筛选只接受 me、none 或用户 id", () => {
    const pattern = new RegExp(REQUIREMENTS_V2_SCHEMAS.listRequirements.properties.assignee.pattern, "u");
    expect(pattern.test("me")).toBe(true);
    expect(pattern.test("none")).toBe(true);
    expect(pattern.test("7f1c2d3e-0a1b-4c2d-8e3f-123456789abc")).toBe(true);
    expect(pattern.test("someone")).toBe(false);
    expect(pattern.test("me,none")).toBe(false);
  });
});

describe("评论文件", () => {
  it("发评论：正文与文件至少一样，文件至多 10 个；云端声明支持评论文件", () => {
    const schema = REQUIREMENTS_V2_SCHEMAS.createComment;
    expect(schema).not.toHaveProperty("required");
    expect(schema.anyOf).toEqual([{ required: ["body"] }, { required: ["fileIds"] }]);
    expect(schema.properties.body.minLength).toBe(0);
    expect(schema.properties.fileIds.maxItems).toBe(REQUIREMENT_COMMENT_MAX_FILES);
    expect(REQUIREMENT_COMMENT_MAX_FILES).toBe(10);
    expect(CLOUD_FEATURES).toEqual([
      "requirement_priority",
      "comment_files",
      "agent_kinds_v2",
      "ai_collab_v1",
      "external_board_v1",
      "ops_accounts_v1",
      "project_playbook_v1",
      "session_shares_v1",
      "room_share_cards_v1",
      "project_invitations_v1",
      "account_security_v1",
    ]);
    expectTypeOf<{ fileIds: string[] }>().toMatchTypeOf<CreateCommentRequest>();
    expectTypeOf<CommentDto["files"]>().toEqualTypeOf<CommentFileDto[] | undefined>();
  });
});

describe("活动时间线", () => {
  it("收录的动作都是服务端记录的审计动作，且不含下载", () => {
    expect(RECORDED_AUDIT_ACTIONS).toEqual([
      ...AUDIT_ACTIONS,
      "requirement.assignee_changed",
      "requirement.priority_changed",
      ...ROOM_AUDIT_ACTIONS,
      ...AI_COLLAB_AUDIT_ACTIONS,
      ...EXTERNAL_BOARD_AUDIT_ACTIONS,
      ...PROJECT_MEMBER_AUDIT_ACTIONS,
      ...OPS_ACCOUNT_AUDIT_ACTIONS,
      ...PROJECT_INVITATION_AUDIT_ACTIONS,
    ]);
    // 项目邀请的动作同样不进 /v2/audit 的契约动作表与需求活动时间线。
    for (const action of PROJECT_INVITATION_AUDIT_ACTIONS) {
      expect(AUDIT_ACTIONS).not.toContain(action);
      expect(REQUIREMENT_ACTIVITY_ACTIONS).not.toContain(action);
    }
    // 运维账号的动作同样不进需求活动时间线。
    for (const action of OPS_ACCOUNT_AUDIT_ACTIONS) expect(REQUIREMENT_ACTIVITY_ACTIONS).not.toContain(action);
    // 项目成员变动（项目成员与角色 4.8）同房间动作：不进 /v2/audit 的契约动作表（带 resourceType=project_member 时才返回），也不进需求活动时间线。
    for (const action of PROJECT_MEMBER_AUDIT_ACTIONS) {
      expect(AUDIT_ACTIONS).not.toContain(action);
      expect(REQUIREMENT_ACTIVITY_ACTIONS).not.toContain(action);
    }
    expect(AUDIT_RESOURCE_TYPES).toContain("project_member");
    // 外部看板的动作同样不进 /v2/audit 与需求活动时间线；外部条目的 SuDuo 动态只收外部条目自己的动作。
    for (const action of EXTERNAL_BOARD_AUDIT_ACTIONS) {
      expect(AUDIT_ACTIONS).not.toContain(action);
      expect(REQUIREMENT_ACTIVITY_ACTIONS).not.toContain(action);
    }
    for (const action of EXTERNAL_ITEM_ACTIVITY_ACTIONS) {
      expect(EXTERNAL_BOARD_AUDIT_ACTIONS).toContain(action);
      expect(action.startsWith("external_item.") || action.startsWith("change_proposal.")).toBe(true);
    }
    // 改动提案（X6）的四个动作都进外部条目的 SuDuo 动态。
    expect(EXTERNAL_ITEM_ACTIVITY_ACTIONS).toEqual(expect.arrayContaining(["change_proposal.created", "change_proposal.applied", "change_proposal.dismissed", "change_proposal.failed"]));
    // 多 Agent 协作的动作同房间，不进 /v2/audit 的契约动作表，也不进需求活动时间线（在「AI 协作」区看）。
    for (const action of AI_COLLAB_AUDIT_ACTIONS) {
      expect(AUDIT_ACTIONS).not.toContain(action);
      expect(REQUIREMENT_ACTIVITY_ACTIONS).not.toContain(action);
    }
    // 过渡期：负责人变更不进 /v2/audit 的契约动作表，避免旧界面穷举文案表编译失败。
    expect(AUDIT_ACTIONS).not.toContain("requirement.assignee_changed");
    expect(AUDIT_ACTIONS).not.toContain("requirement.priority_changed");
    for (const action of REQUIREMENT_ACTIVITY_ACTIONS) {
      expect(RECORDED_AUDIT_ACTIONS).toContain(action);
    }
    expect(REQUIREMENT_ACTIVITY_ACTIONS).not.toContain("attachment.downloaded");
    expect(REQUIREMENT_ACTIVITY_ACTIONS.some((action) => action.startsWith("project."))).toBe(false);
  });

  it("条目不带审计原始前后值", () => {
    expectTypeOf<RequirementActivityEntryDto>().not.toHaveProperty("before");
    expectTypeOf<RequirementActivityEntryDto>().not.toHaveProperty("after");
  });
});

describe("项目成员与角色", () => {
  it("两档角色；新错误码、成员变动事件、成员 DTO；ProjectDto.myRole 可缺（旧云端不返回）", () => {
    expect(PROJECT_ROLES).toEqual(["admin", "member"]);
    expect(REQUIREMENTS_V2_ERROR_CODES).toEqual(expect.arrayContaining(["PROJECT_ADMIN_REQUIRED", "PROJECT_LAST_ADMIN"]));
    expect(REQUIREMENTS_EVENT_TYPES).toContain("project.members_changed");
    expectTypeOf<ProjectDto["myRole"]>().toEqualTypeOf<"admin" | "member" | undefined>();
    expectTypeOf<RequirementsEventDto["userId"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<ProjectMemberDto>().toHaveProperty("addedBy");
    // 全站用户列表带登录名（「添加成员」搜索）；别处的人员摘要不带。
    expectTypeOf<ListUsersResponse["items"][number]>().toHaveProperty("loginName");
    expectTypeOf<UserSummaryDto>().not.toHaveProperty("loginName");
    expect(REQUIREMENTS_V2_SCHEMAS.addProjectMember.required).toEqual(["userId", "role"]);
    expect(REQUIREMENTS_V2_SCHEMAS.updateProjectMember.properties.role.enum).toEqual(PROJECT_ROLES);
  });

  it("「Agent 已停止共享」的系统消息带英文兜底正文", () => {
    expect(agentShareClosedFallback({ agentId: "a", ownerName: "Alice", deviceName: "Mac", agentKind: "claude-code", reason: "owner_left_project" })).toBe(
      "Alice's Claude Code · Mac is no longer shared here: Alice is no longer a member of this project",
    );
  });
});

describe("外部看板与外部条目", () => {
  it("外部条目短代号按来源加前缀，不占 REQ 编号", () => {
    expect(formatExternalItemNumber("lark", 12)).toBe("LK-12");
    expect(formatRequirementNumber(12)).toBe("REQ-12");
  });

  it("外部标识只收字母、数字、下划线与连字符", () => {
    const pattern = new RegExp(EXTERNAL_TOKEN_PATTERN, "u");
    for (const value of ["bascnCMII2ORej2RItqpZZUNMIe", "tblAbc123", "rec_1-2", "fldXYZ"]) {
      expect(pattern.test(value), value).toBe(true);
    }
    for (const value of ["", "a b", "tbl/1", "x".repeat(129)]) {
      expect(pattern.test(value), value).toBe(false);
    }
  });

  it("接入看板与建立外部条目的请求体都不收多余字段；写入记录至多 50 个字段", () => {
    expect(REQUIREMENTS_V2_SCHEMAS.putProjectExternalBoard.additionalProperties).toBe(false);
    expect(REQUIREMENTS_V2_SCHEMAS.putProjectExternalBoard.properties.fieldMapping.additionalProperties).toBe(false);
    expect(REQUIREMENTS_V2_SCHEMAS.ensureExternalItem.required).toEqual(["source", "site", "baseToken", "tableId", "recordId", "url", "title"]);
    expect(REQUIREMENTS_V2_SCHEMAS.recordExternalWrite.properties.fields.maxItems).toBe(50);
  });

  it("推送事件可带外部条目与变化的那一块（老客户端不认识的事件类型直接忽略）", () => {
    expectTypeOf<RequirementsEventDto["externalItemId"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<RequirementsEventDto["what"]>().toEqualTypeOf<ExternalItemChangedPart | undefined>();
  });
});

describe("改动提案（X6）", () => {
  it("显示状态由决定记录推出：有一次已写入就是已写入；否则取最新一条；没有记录是待确认（K7）", () => {
    expect(changeProposalStatus([])).toBe("pending");
    expect(changeProposalStatus([{ decision: "dismissed" }])).toBe("dismissed");
    expect(changeProposalStatus([{ decision: "failed" }, { decision: "applied" }])).toBe("applied");
    expect(changeProposalStatus([{ decision: "applied" }, { decision: "dismissed" }])).toBe("applied");
    expect(changeProposalStatus([{ decision: "dismissed" }, { decision: "failed" }])).toBe("failed");
  });

  it("系统消息的英文兜底按操作写；推送事件类型里有 room.change_proposal（老客户端不认识的直接忽略）", () => {
    const base = { proposalId: "p", actorName: "Sue", larkUserName: "Sue", fields: ["Progress", "Status"] };
    expect(changeProposalAppliedFallback({ ...base, operation: "update" })).toBe("Sue wrote to Lark · Progress, Status");
    expect(changeProposalAppliedFallback({ ...base, operation: "create" })).toBe("Sue created a row in Lark · Progress, Status");
    expect(changeProposalAppliedFallback({ ...base, operation: "delete", fields: [] })).toBe("Sue deleted a row in Lark");
    expect(ROOM_EVENT_TYPES).toContain("room.change_proposal");
  });

  it("请求体不收多余字段；字段至多 50 个；取值不写类型（不被强转）", () => {
    const create = REQUIREMENTS_V2_ROOM_SCHEMAS.createChangeProposal;
    expect(create.additionalProperties).toBe(false);
    expect(create.properties.fields.maxItems).toBe(CHANGE_PROPOSAL_MAX_FIELDS);
    expect(create.properties.fields.items.properties.value).toEqual({});
    expect(REQUIREMENTS_V2_ROOM_SCHEMAS.decideChangeProposal.required).toEqual(["decision"]);
  });
});

describe("团队运维账号", () => {
  const FINGERPRINT = `SHA256:${"A".repeat(43)}`;

  it("新错误码、事件、功能声明、审计动作与资源类型（审计动作不并入 AUDIT_ACTIONS）", () => {
    expect(REQUIREMENTS_V2_ERROR_CODES).toEqual(
      expect.arrayContaining([
        "OPS_ACCOUNT_NOT_FOUND",
        "OPS_NOT_ASSIGNED",
        "OPS_INSECURE_TRANSPORT",
        "OPS_SECRET_UNREADABLE",
      ]),
    );
    // 补过结果的使用记录再补：不改写、告知（alreadyFinished），不是错误；分配给非成员：跳过并列出（skippedUserIds），不是错误。
    for (const code of ["OPS_USAGE_FINISHED", "OPS_ASSIGNEE_NOT_IN_PROJECT"]) {
      expect(REQUIREMENTS_V2_ERROR_CODES as readonly string[]).not.toContain(code);
    }
    expectTypeOf<FinishOpsUsageResponse["alreadyFinished"]>().toEqualTypeOf<boolean>();
    expectTypeOf<PutOpsAccountAssignmentsResponse["skippedUserIds"]>().toEqualTypeOf<string[]>();
    expectTypeOf<OpsAccountAssigneeDto>().toHaveProperty("useCount");
    expectTypeOf<OpsAccountAssigneeDto["lastUsedAt"]>().toEqualTypeOf<string | null>();
    expect(REQUIREMENTS_EVENT_TYPES).toContain("ops_accounts.changed");
    expect(CLOUD_FEATURES).toContain("ops_accounts_v1");
    expect(AUDIT_RESOURCE_TYPES).toContain("ops_account");
    expect(RECORDED_AUDIT_ACTIONS).toEqual(expect.arrayContaining([...OPS_ACCOUNT_AUDIT_ACTIONS]));
    for (const action of OPS_ACCOUNT_AUDIT_ACTIONS) expect(AUDIT_ACTIONS as readonly string[]).not.toContain(action);
  });

  it("连接信息按类型校验并规整：不认得的字段报错（免得把密码放进连接信息）；指纹去掉末尾的 =；可选项为空时去掉", () => {
    expect(validateOpsConnection("mysql", { host: "10.0.1.20", port: 3306, username: "ro", database: "", tls: "off" })).toEqual({
      ok: true,
      value: { host: "10.0.1.20", port: 3306, username: "ro", tls: "off" },
    });
    expect(validateOpsConnection("ssh", { host: "[::1]", port: 22, username: "deploy", auth: "privateKey", hostKeyFingerprint: `${FINGERPRINT}=` })).toEqual({
      ok: true,
      value: { host: "[::1]", port: 22, username: "deploy", auth: "privateKey", hostKeyFingerprint: FINGERPRINT },
    });
    const leaked = validateOpsConnection("mysql", { host: "h", port: 3306, username: "u", tls: "off", password: "p" });
    expect(leaked).toEqual({ ok: false, issues: [{ path: "connection.password", message: "is not a mysql connection field" }] });
    const bad = validateOpsConnection("ssh", { host: "a b", port: 65_536, username: "", auth: "kbd", hostKeyFingerprint: "SHA256:short" });
    expect(bad.ok ? [] : bad.issues.map((issue) => issue.path)).toEqual([
      "connection.host",
      "connection.port",
      "connection.username",
      "connection.auth",
      "connection.hostKeyFingerprint",
    ]);
    expect(validateOpsConnection("mysql", "host=h").ok).toBe(false);
  });

  it("MySQL 可以固定服务器证书指纹（tlsFingerprint）：写法同 SSH 指纹，去掉末尾 = 与两头空白，空串当没有；格式不对报错", () => {
    expect(validateOpsConnection("mysql", { host: "h", port: 3306, username: "u", tls: "required", tlsFingerprint: ` ${FINGERPRINT}= ` })).toEqual({
      ok: true,
      value: { host: "h", port: 3306, username: "u", tls: "required", tlsFingerprint: FINGERPRINT },
    });
    expect(validateOpsConnection("mysql", { host: "h", port: 3306, username: "u", tls: "off", tlsFingerprint: "" })).toEqual({
      ok: true,
      value: { host: "h", port: 3306, username: "u", tls: "off" },
    });
    const bad = validateOpsConnection("mysql", { host: "h", port: 3306, username: "u", tls: "off", tlsFingerprint: "AB:CD:EF" });
    expect(bad.ok ? [] : bad.issues.map((issue) => issue.path)).toEqual(["connection.tlsFingerprint"]);
    // SSH 账号不认这个字段。
    expect(validateOpsConnection("ssh", { host: "h", port: 22, username: "u", auth: "password", tlsFingerprint: FINGERPRINT }).ok).toBe(false);
  });

  it("凭据按类型与认证方式校验：MySQL 允许空密码；SSH 密码登录要有密码；私钥要像私钥（不是公钥）；空口令去掉；报错不带凭据的值", () => {
    const mysql = { host: "h", port: 3306, username: "u", tls: "off" } as const;
    const sshKey = { host: "h", port: 22, username: "u", auth: "privateKey" } as const;
    const sshPassword = { ...sshKey, auth: "password" } as const;
    expect(validateOpsSecret("mysql", mysql, { password: "" })).toEqual({ ok: true, value: { password: "" } });
    expect(validateOpsSecret("ssh", sshPassword, { password: "" }).ok).toBe(false);
    const key = "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----";
    expect(validateOpsSecret("ssh", sshKey, { privateKey: key, passphrase: "" })).toEqual({ ok: true, value: { privateKey: key } });
    expect(validateOpsSecret("ssh", sshKey, { privateKey: "PuTTY-User-Key-File-3: ssh-ed25519\n..." }).ok).toBe(true);
    const publicKey = validateOpsSecret("ssh", sshKey, { privateKey: "ssh-ed25519 AAAAC3Nz-top-secret me@host" });
    expect(publicKey.ok).toBe(false);
    expect(JSON.stringify(publicKey)).not.toContain("top-secret");
    expect(validateOpsSecret("ssh", sshKey, { password: "p" })).toMatchObject({ ok: false, issues: [{ path: "secret.password" }, { path: "secret.privateKey" }] });
  });

  it("截断按码点；补结果只能是终态；请求体不收多余字段", () => {
    expect(truncateOpsText("😀😀😀", 2)).toBe("😀😀");
    expect(truncateOpsText("abc", 5)).toBe("abc");
    expect(OPS_USAGE_FINAL_STATUSES).not.toContain("started");
    expect(REQUIREMENTS_V2_SCHEMAS.finishOpsUsage.properties.status.enum).toEqual(OPS_USAGE_FINAL_STATUSES);
    expect(REQUIREMENTS_V2_SCHEMAS.recordOpsUsage.properties.status.enum).toEqual(["failed", "rejected", "declined"]);
    expect(REQUIREMENTS_V2_SCHEMAS.createOpsAccount.required).toEqual(["kind", "name", "environment", "connection"]);
    for (const schema of [
      REQUIREMENTS_V2_SCHEMAS.createOpsAccount,
      REQUIREMENTS_V2_SCHEMAS.updateOpsAccount,
      REQUIREMENTS_V2_SCHEMAS.opsCredential,
      REQUIREMENTS_V2_SCHEMAS.recordOpsUsage,
      REQUIREMENTS_V2_SCHEMAS.finishOpsUsage,
    ]) {
      expect(schema.additionalProperties).toBe(false);
    }
  });
});

describe("讨论里的分享卡片", () => {
  it("RoomMessageDto.shareCard 可选；支持 rounds / excerpt 两种；审计与功能标志已登记", () => {
    expect(ROOM_SHARE_CARD_KINDS).toEqual(["rounds", "excerpt"]);
    expect(CLOUD_FEATURES).toContain("room_share_cards_v1");
    expect(AUDIT_RESOURCE_TYPES).toContain("room_share_card");
    expect(ROOM_AUDIT_ACTIONS).toEqual(expect.arrayContaining(["room_share_card.published", "room_share_card.retracted"]));
    expectTypeOf<RoomMessageDto["shareCard"]>().toEqualTypeOf<RoomShareCardSummaryDto | null | undefined>();
    expectTypeOf<RoomShareCardDto["content"]>().toEqualTypeOf<RoomShareCardContent | null>();
    expectTypeOf<PublishRoomShareCardRequest["body"]>().toEqualTypeOf<string>();
    const schema = REQUIREMENTS_V2_ROOM_SCHEMAS.publishRoomShareCard;
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(["clientId", "body", "card"]);
    expect(schema.properties.card.additionalProperties).toBe(false);
    expect(schema.properties.card.required).toEqual([
      "kind",
      "title",
      "content",
      "sessionLabel",
      "agentKind",
      "roundFrom",
      "roundTo",
    ]);
  });
});
