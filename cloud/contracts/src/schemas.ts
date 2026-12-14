import {
  AUDIT_RESOURCE_TYPES,
} from "./collaboration.js";
import { REQUIREMENT_COMMENT_MAX_FILES, REQUIREMENTS_ARTIFACT_VERSION_FETCH_FILE_LIMIT } from "./limits.js";
import {
  REQUIREMENT_ASSIGNEE_FILTER_ME,
  REQUIREMENT_ASSIGNEE_FILTER_NONE,
  REQUIREMENT_NUMBER_MAX,
} from "./requirements.js";
import {
  REQUIREMENT_PRIORITIES,
  REQUIREMENT_PRIORITY_FILTER_NONE,
  REQUIREMENT_SORTS,
} from "./priority.js";
import { AI_ACTIVITY_VALUE_PATTERN, PROJECT_AI_RULES_MAX_BYTES, SHARED_ITEM_KINDS, SHARED_ITEM_TITLE_MAX } from "./ai-collab.js";
import {
  EXTERNAL_COLUMN_NAME_MAX,
  EXTERNAL_FIELD_MAPPING_LIST_MAX,
  EXTERNAL_ITEM_TITLE_INPUT_MAX,
  EXTERNAL_SITES,
  EXTERNAL_SOURCES,
  EXTERNAL_TABLE_NAME_MAX,
  EXTERNAL_TOKEN_PATTERN,
  EXTERNAL_URL_MAX,
  EXTERNAL_WRITE_FIELD_NAME_MAX,
  EXTERNAL_WRITE_MAX_FIELDS,
  EXTERNAL_WRITE_OPERATIONS,
  EXTERNAL_WRITE_ORIGIN_KINDS,
} from "./external-boards.js";
import {
  OPS_ACCOUNT_KINDS,
  OPS_ACCOUNT_NAME_MAX,
  OPS_ACCOUNT_NOTE_MAX,
  OPS_ASSIGNEES_MAX,
  OPS_CREDENTIAL_PURPOSES,
  OPS_ENVIRONMENTS,
  OPS_TOOL_PATTERN,
  OPS_USAGE_FINAL_STATUSES,
  OPS_USAGE_UNEXECUTED_STATUSES,
} from "./ops-accounts.js";
import { INVITE_LINK_CODE_PATTERN } from "./invitations.js";
import { PROJECT_PLAYBOOKS, PROJECT_ROLES } from "./projects.js";
import { AGENT_KIND_PATTERN } from "./rooms.js";
import { PROJECT_STATS_WINDOWS } from "./stats.js";
import { REQUIREMENT_STATUSES } from "./status.js";

const cursorProperties = {
  cursor: { type: "string", minLength: 1, maxLength: 1024 },
  limit: { type: "integer", minimum: 1, maximum: 100 },
} as const;

const UUID_PATTERN =
  "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";

/**
 * 用户 id 或 null（清空）。用类型联合而不是 anyOf：服务端 ajv 开启了类型强转，
 * anyOf 的首个分支会先把 null 强转成空串。
 */
const nullableUuid = {
  type: ["string", "null"],
  format: "uuid",
} as const;

/** 优先级或 null（清空）。同 nullableUuid，用类型联合。 */
const nullablePriority = {
  type: ["string", "null"],
  enum: [...REQUIREMENT_PRIORITIES, null],
} as const;

/** 外部系统的标识（base token、table / view / record id、字段 id）。 */
const externalToken = { type: "string", pattern: EXTERNAL_TOKEN_PATTERN } as const;

/** 外部字段 id 或 null（不对应）。同 nullableUuid，用类型联合。 */
const nullableExternalToken = { type: ["string", "null"], pattern: EXTERNAL_TOKEN_PATTERN } as const;

/** 外部表 / 行的链接：只收 http(s)。链接域名与站点是否相符由本机解析链接时说明（技术设计 K14）。 */
const externalUrl = { type: "string", minLength: 1, maxLength: EXTERNAL_URL_MAX, pattern: "^https?://" } as const;

/** 分列的选项名（团队自己起的，原样存）：只挡空的与明显太长的。 */
const externalColumnNameList = {
  type: "array",
  maxItems: EXTERNAL_FIELD_MAPPING_LIST_MAX,
  items: { type: "string", minLength: 1, maxLength: EXTERNAL_COLUMN_NAME_MAX },
} as const;

const externalFieldList = {
  type: "array",
  maxItems: EXTERNAL_FIELD_MAPPING_LIST_MAX,
  items: externalToken,
} as const;

/**
 * 运维账号的公共字段。连接信息与凭据只要求是对象：按类型（与 SSH 的认证方式）由服务端用 `validateOpsConnection` /
 * `validateOpsSecret` 校验，不认得的字段报错而不是悄悄去掉（免得把密码误放进连接信息里明文存下）。
 */
const opsAccountFields = {
  name: { type: "string", minLength: 1, maxLength: OPS_ACCOUNT_NAME_MAX },
  note: { type: "string", maxLength: OPS_ACCOUNT_NOTE_MAX },
  environment: { type: "string", enum: OPS_ENVIRONMENTS },
  readOnly: { type: "boolean" },
  connection: { type: "object" },
  secret: { type: "object" },
} as const;

/** 使用记录里的会话：标题超长由服务端截断（80 字），这里只挡明显不对的。 */
const opsUsageSession = {
  type: "object",
  additionalProperties: false,
  required: ["localSessionId", "title", "agent"],
  properties: {
    localSessionId: { type: "string", minLength: 1, maxLength: 200 },
    title: { type: "string", maxLength: 2_000 },
    agent: { type: "string", pattern: AGENT_KIND_PATTERN },
    requirementNumber: { type: "integer", minimum: 1, maximum: REQUIREMENT_NUMBER_MAX },
    externalItemId: { type: "string", format: "uuid" },
  },
} as const;

const opsTool = { type: "string", pattern: OPS_TOOL_PATTERN } as const;
/** 语句或命令：超过 4000 字由服务端截断后记录（不拒绝）。 */
const opsStatement = { type: "string" } as const;
const opsDurationMs = { type: "integer", minimum: 0, maximum: 2_147_483_647 } as const;
/** 报错说明：超长由服务端截断。 */
const opsError = { type: "string" } as const;

const PRIORITY_FILTER_VALUE = `(?:${[...REQUIREMENT_PRIORITIES, REQUIREMENT_PRIORITY_FILTER_NONE].join("|")})`;

export const REQUIREMENTS_V2_SCHEMAS = {
  register: {
    type: "object",
    additionalProperties: false,
    required: ["loginName", "displayName", "password"],
    properties: {
      loginName: {
        type: "string",
        minLength: 3,
        maxLength: 64,
        pattern: "^[A-Za-z0-9._-]+$",
      },
      displayName: { type: "string", minLength: 1, maxLength: 80 },
      password: { type: "string", minLength: 8, maxLength: 128 },
    },
  },
  login: {
    type: "object",
    additionalProperties: false,
    required: ["loginName", "password"],
    properties: {
      loginName: { type: "string", minLength: 3, maxLength: 64 },
      password: { type: "string", minLength: 1, maxLength: 128 },
    },
  },
  createProject: {
    type: "object",
    additionalProperties: false,
    required: ["name"],
    properties: {
      name: { type: "string", minLength: 1, maxLength: 120 },
    },
  },
  updateProject: {
    type: "object",
    additionalProperties: false,
    anyOf: [{ required: ["name"] }, { required: ["isArchived"] }, { required: ["playbook"] }],
    properties: {
      name: { type: "string", minLength: 1, maxLength: 120 },
      isArchived: { type: "boolean" },
      playbook: { type: "string", enum: PROJECT_PLAYBOOKS },
    },
  },
  createRequirement: {
    type: "object",
    additionalProperties: false,
    required: ["title"],
    properties: {
      title: { type: "string", minLength: 1, maxLength: 200 },
      summary: { type: "string", minLength: 0, maxLength: 4000 },
      status: { type: "string", enum: REQUIREMENT_STATUSES },
      assigneeId: nullableUuid,
      priority: nullablePriority,
    },
  },
  updateRequirement: {
    type: "object",
    additionalProperties: false,
    anyOf: [
      { required: ["title"] },
      { required: ["summary"] },
      { required: ["status"] },
      { required: ["assigneeId"] },
      { required: ["priority"] },
    ],
    properties: {
      title: { type: "string", minLength: 1, maxLength: 200 },
      summary: { type: "string", minLength: 0, maxLength: 4000 },
      status: { type: "string", enum: REQUIREMENT_STATUSES },
      assigneeId: nullableUuid,
      priority: nullablePriority,
    },
  },
  createComment: {
    type: "object",
    additionalProperties: false,
    anyOf: [{ required: ["body"] }, { required: ["fileIds"] }],
    properties: {
      // 只带文件时正文可以为空；正文和文件都没有由服务端拒绝。
      body: { type: "string", minLength: 0, maxLength: 4000 },
      fileIds: {
        type: "array",
        minItems: 1,
        maxItems: REQUIREMENT_COMMENT_MAX_FILES,
        items: { type: "string", format: "uuid" },
      },
    },
  },
  commentFileContentQuery: {
    type: "object",
    additionalProperties: false,
    properties: {
      disposition: { type: "string", enum: ["inline", "attachment"] },
    },
  },
  publishArtifactVersion: {
    type: "object",
    additionalProperties: false,
    required: ["operationKey", "attachmentIds"],
    properties: {
      operationKey: { type: "string", minLength: 1, maxLength: 200 },
      attachmentIds: {
        type: "array",
        minItems: 1,
        maxItems: REQUIREMENTS_ARTIFACT_VERSION_FETCH_FILE_LIMIT,
        items: { type: "string", format: "uuid" },
      },
      note: { type: "string", maxLength: 4000 },
    },
  },
  listProjects: {
    type: "object",
    additionalProperties: false,
    properties: {
      ...cursorProperties,
      includeArchived: { type: "boolean" },
    },
  },
  listRequirements: {
    type: "object",
    additionalProperties: false,
    properties: {
      ...cursorProperties,
      status: { type: "string", enum: REQUIREMENT_STATUSES },
      search: { type: "string", minLength: 1, maxLength: 200 },
      assignee: {
        type: "string",
        pattern: `^(?:${REQUIREMENT_ASSIGNEE_FILTER_ME}|${REQUIREMENT_ASSIGNEE_FILTER_NONE}|${UUID_PATTERN})$`,
      },
      creator: {
        type: "string",
        pattern: `^(?:${REQUIREMENT_ASSIGNEE_FILTER_ME}|${UUID_PATTERN})$`,
      },
      priority: {
        type: "string",
        maxLength: 100,
        pattern: `^${PRIORITY_FILTER_VALUE}(?:,${PRIORITY_FILTER_VALUE})*$`,
      },
      sort: { type: "string", enum: REQUIREMENT_SORTS },
    },
  },
  requirementByNumberParams: {
    type: "object",
    additionalProperties: false,
    required: ["projectId", "number"],
    properties: {
      projectId: { type: "string", format: "uuid" },
      number: { type: "integer", minimum: 1, maximum: REQUIREMENT_NUMBER_MAX },
    },
  },
  listRequirementsByIds: {
    type: "object",
    additionalProperties: false,
    required: ["ids"],
    properties: {
      ids: { type: "string", minLength: 1, maxLength: 4096 },
    },
  },
  projectStats: {
    type: "object",
    additionalProperties: false,
    required: ["window", "tz"],
    properties: {
      window: { type: "string", enum: PROJECT_STATS_WINDOWS },
      tz: { type: "string", minLength: 1, maxLength: 100 },
    },
  },
  cursorQuery: {
    type: "object",
    additionalProperties: false,
    properties: cursorProperties,
  },
  listAudit: {
    type: "object",
    additionalProperties: false,
    properties: {
      ...cursorProperties,
      resourceType: { type: "string", enum: AUDIT_RESOURCE_TYPES },
      resourceId: { type: "string", format: "uuid" },
      projectId: { type: "string", format: "uuid" },
    },
  },
  idParams: {
    type: "object",
    additionalProperties: false,
    required: ["id"],
    properties: {
      id: { type: "string", format: "uuid" },
    },
  },
  /** 项目成员（项目成员与角色 4.2）：路径里的项目与成员。 */
  projectMemberParams: {
    type: "object",
    additionalProperties: false,
    required: ["projectId", "userId"],
    properties: {
      projectId: { type: "string", format: "uuid" },
      userId: { type: "string", format: "uuid" },
    },
  },
  addProjectMember: {
    type: "object",
    additionalProperties: false,
    required: ["userId", "role"],
    properties: {
      userId: { type: "string", format: "uuid" },
      role: { type: "string", enum: PROJECT_ROLES },
    },
  },
  updateProjectMember: {
    type: "object",
    additionalProperties: false,
    required: ["role"],
    properties: {
      role: { type: "string", enum: PROJECT_ROLES },
    },
  },
  /** 项目邀请：发站内邀请（管理员）。 */
  createProjectInvitation: {
    type: "object",
    additionalProperties: false,
    required: ["userId", "role"],
    properties: {
      userId: { type: "string", format: "uuid" },
      role: { type: "string", enum: PROJECT_ROLES },
    },
  },
  projectInvitationParams: {
    type: "object",
    additionalProperties: false,
    required: ["projectId", "invitationId"],
    properties: {
      projectId: { type: "string", format: "uuid" },
      invitationId: { type: "string", format: "uuid" },
    },
  },
  myInvitationParams: {
    type: "object",
    additionalProperties: false,
    required: ["invitationId"],
    properties: {
      invitationId: { type: "string", format: "uuid" },
    },
  },
  inviteLinkParams: {
    type: "object",
    additionalProperties: false,
    required: ["code"],
    properties: {
      code: { type: "string", pattern: INVITE_LINK_CODE_PATTERN },
    },
  },
  /** `GET /v2/users`：带 q 或 limit 时搜索分页；都不带为旧行为。 */
  listUsers: {
    type: "object",
    additionalProperties: false,
    properties: {
      ...cursorProperties,
      q: { type: "string", minLength: 1, maxLength: 80 },
    },
  },
  /** 改密码：新密码与注册同口径。 */
  changePassword: {
    type: "object",
    additionalProperties: false,
    required: ["currentPassword", "newPassword"],
    properties: {
      currentPassword: { type: "string", minLength: 1, maxLength: 128 },
      newPassword: { type: "string", minLength: 8, maxLength: 128 },
    },
  },
  /** 运维账号（团队运维账号 4.5）：新建。 */
  createOpsAccount: {
    type: "object",
    additionalProperties: false,
    required: ["kind", "name", "environment", "connection"],
    properties: {
      kind: { type: "string", enum: OPS_ACCOUNT_KINDS },
      ...opsAccountFields,
    },
  },
  /** 修改：至少一项；类型不能改。 */
  updateOpsAccount: {
    type: "object",
    additionalProperties: false,
    minProperties: 1,
    properties: opsAccountFields,
  },
  putOpsAccountAssignments: {
    type: "object",
    additionalProperties: false,
    required: ["userIds"],
    properties: {
      userIds: { type: "array", maxItems: OPS_ASSIGNEES_MAX, items: { type: "string", format: "uuid" } },
    },
  },
  /** 取凭据：execute 时 tool 与 statement 必填（服务端判断）。 */
  opsCredential: {
    type: "object",
    additionalProperties: false,
    required: ["purpose"],
    properties: {
      purpose: { type: "string", enum: OPS_CREDENTIAL_PURPOSES },
      tool: opsTool,
      statement: opsStatement,
      session: opsUsageSession,
    },
  },
  listOpsUsage: {
    type: "object",
    additionalProperties: false,
    properties: {
      ...cursorProperties,
      accountId: { type: "string", format: "uuid" },
      userId: { type: "string", format: "uuid" },
    },
  },
  /** 记一条没有执行的使用记录（本人的）。 */
  recordOpsUsage: {
    type: "object",
    additionalProperties: false,
    required: ["accountId", "tool", "status"],
    properties: {
      accountId: { type: "string", format: "uuid" },
      tool: opsTool,
      statement: opsStatement,
      session: opsUsageSession,
      status: { type: "string", enum: OPS_USAGE_UNEXECUTED_STATUSES },
      durationMs: opsDurationMs,
      error: opsError,
    },
  },
  /** 把 started 的记录补成终态。 */
  finishOpsUsage: {
    type: "object",
    additionalProperties: false,
    required: ["status"],
    properties: {
      status: { type: "string", enum: OPS_USAGE_FINAL_STATUSES },
      durationMs: opsDurationMs,
      rowCount: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      affectedRows: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      exitCode: { type: "integer", minimum: -2_147_483_648, maximum: 2_147_483_647 },
      error: opsError,
    },
  },
  /** 发布需求共享对象：内容的结构与大小由服务端按种类再查。 */
  publishSharedItem: {
    type: "object",
    additionalProperties: false,
    required: ["kind", "title", "content"],
    properties: {
      kind: { type: "string", enum: SHARED_ITEM_KINDS },
      // 标题超长由服务端截断，这里只挡明显不对的（大于上限很多）。
      title: { type: "string", minLength: 1, maxLength: SHARED_ITEM_TITLE_MAX * 4 },
      content: { type: "object" },
      agentId: { type: ["string", "null"], pattern: AGENT_KIND_PATTERN },
      sessionRef: { type: ["string", "null"], minLength: 1, maxLength: 128 },
    },
  },
  /** 保存项目 AI 规范：大小（UTF-8 字节）由服务端查。 */
  saveProjectAiRules: {
    type: "object",
    additionalProperties: false,
    required: ["content"],
    properties: {
      content: { type: "string", maxLength: PROJECT_AI_RULES_MAX_BYTES },
      baseVersion: { type: "integer", minimum: 0 },
    },
  },
  /** 上报一条协作记录（只含元数据）。 */
  recordAiActivity: {
    type: "object",
    additionalProperties: false,
    required: ["localRef", "agentId", "kind", "status"],
    properties: {
      localRef: { type: "string", minLength: 1, maxLength: 128 },
      agentId: { type: "string", pattern: AGENT_KIND_PATTERN },
      kind: { type: "string", pattern: AI_ACTIVITY_VALUE_PATTERN },
      status: { type: "string", pattern: AI_ACTIVITY_VALUE_PATTERN },
      branch: { type: ["string", "null"], maxLength: 255 },
      occurredAt: { type: "string", format: "date-time" },
    },
  },
  /** 接入或修改项目的外部看板（按项目合并写）。 */
  putProjectExternalBoard: {
    type: "object",
    additionalProperties: false,
    required: ["source", "site", "baseToken", "tableId", "url", "tableName", "fieldMapping"],
    properties: {
      source: { type: "string", enum: EXTERNAL_SOURCES },
      site: { type: "string", enum: EXTERNAL_SITES },
      baseToken: externalToken,
      tableId: externalToken,
      viewId: nullableExternalToken,
      url: externalUrl,
      tableName: { type: "string", minLength: 1, maxLength: EXTERNAL_TABLE_NAME_MAX },
      fieldMapping: {
        type: "object",
        additionalProperties: false,
        required: ["title", "column", "priority", "assignee", "tags", "links", "sections"],
        properties: {
          title: externalToken,
          column: externalToken,
          priority: nullableExternalToken,
          assignee: nullableExternalToken,
          tags: externalFieldList,
          links: externalFieldList,
          sections: externalFieldList,
          endedColumns: {
            type: "object",
            additionalProperties: false,
            required: ["done", "cancelled"],
            properties: { done: externalColumnNameList, cancelled: externalColumnNameList },
          },
        },
      },
    },
  },
  /** 外部条目列表：可按表筛。 */
  listExternalItems: {
    type: "object",
    additionalProperties: false,
    properties: {
      baseToken: externalToken,
      tableId: externalToken,
      counts: { type: "string", enum: ["1"] },
    },
  },
  /** 建立或合并外部条目：标题超长由服务端截断，这里只挡明显不对的。 */
  ensureExternalItem: {
    type: "object",
    additionalProperties: false,
    required: ["source", "site", "baseToken", "tableId", "recordId", "url", "title"],
    properties: {
      source: { type: "string", enum: EXTERNAL_SOURCES },
      site: { type: "string", enum: EXTERNAL_SITES },
      baseToken: externalToken,
      tableId: externalToken,
      recordId: externalToken,
      url: externalUrl,
      title: { type: "string", maxLength: EXTERNAL_ITEM_TITLE_INPUT_MAX },
    },
  },
  /** 更新外部条目的标题快照。 */
  updateExternalItem: {
    type: "object",
    additionalProperties: false,
    required: ["title"],
    properties: {
      title: { type: "string", maxLength: EXTERNAL_ITEM_TITLE_INPUT_MAX },
    },
  },
  /** 记一条写入记录：每个字段的新值由服务端截断（不拒绝），字段数超出上限报参数错。 */
  recordExternalWrite: {
    type: "object",
    additionalProperties: false,
    required: ["operation", "recordId", "fields", "larkUser", "origin"],
    properties: {
      operation: { type: "string", enum: EXTERNAL_WRITE_OPERATIONS },
      recordId: externalToken,
      fields: {
        type: "array",
        maxItems: EXTERNAL_WRITE_MAX_FIELDS,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["name", "value"],
          properties: {
            name: { type: "string", minLength: 1, maxLength: EXTERNAL_WRITE_FIELD_NAME_MAX },
            value: { type: "string" },
          },
        },
      },
      larkUser: {
        type: "object",
        additionalProperties: false,
        required: ["openId", "name"],
        properties: {
          openId: { type: "string", minLength: 1, maxLength: 128 },
          name: { type: "string", maxLength: 200 },
        },
      },
      origin: {
        type: "object",
        additionalProperties: false,
        required: ["kind"],
        properties: {
          kind: { type: "string", enum: EXTERNAL_WRITE_ORIGIN_KINDS },
          ref: { type: "string", minLength: 1, maxLength: 128 },
        },
      },
    },
  },
} as const;
