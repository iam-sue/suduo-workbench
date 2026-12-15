import {
  REQUIREMENT_PRIORITIES,
  REQUIREMENT_PRIORITY_FILTER_NONE,
  REQUIREMENT_STATUSES,
} from "@suduo/cloud-contracts";
import {
  DELEGATION_ISSUE_CATEGORIES,
  DELEGATION_TASK_TYPES,
  DELEGATION_VERDICTS,
  REVIEW_FOCUSES,
  REVIEW_SEVERITIES,
  KNOWLEDGE_DOC_TYPES,
  PROJECT_MEMORY_TYPES,
  SUDUO_DOCS_TOOL_NAMES,
  SUDUO_LARK_TOOL_NAMES,
  SUDUO_MEMORY_TOOL_NAMES,
  SUDUO_OPS_TOOL_NAMES,
  SUDUO_WRITE_TOOL_NAMES,
  isSuDuoLarkToolName,
  isSuDuoDocsToolName,
  isSuDuoMemoryToolName,
  isSuDuoMemoryWriteToolName,
  isSuDuoOpsExecToolName,
  isSuDuoOpsToolName,
  isSuDuoOpsWriteToolName,
  isSuDuoLarkCommentCreateToolName,
  isSuDuoLarkWriteToolName,
  type ActiveSuDuoToolName,
  type Locale,
  type RuntimeToolSpec,
  type SuDuoLarkToolName,
  type SuDuoDocsToolName,
  type SuDuoMemoryToolName,
  type SuDuoOpsToolName,
} from "@suduo/client-contracts";
import { messagesFor, type ServerMessages } from "../../i18n/messages/index.js";

/**
 * 会话工具清单（ADR-0008）。说明按 Codex「代码模式」写：工具在 exec 里以
 * `await tools.<名字>(参数)` 调用，返回值是字符串，要用 `text()` / `image()` 交回给自己。
 * 实测不写清返回格式时，模型会先把图片 data URL 当文字打印、再调第二次。
 */

/** 在 exec 里查看「第一行说明 + 每行一个 data:image 地址」结果的示例代码（与语言无关）。 */
function viewSnippet(tool: string, argument: string): string {
  return (
    `const r = String(await tools.${tool}({${argument}})); const [head, ...rest] = r.split("\\n"); text(head); ` +
    'const imgs = rest.filter((u) => u.startsWith("data:image/")); for (const u of imgs) image(u); if (imgs.length === 0) text(rest.join("\\n")); '
  );
}

/** 需求与笔记工具的定义，说明按字典。 */
function requirementSpecs(d: ServerMessages["toolSpec"]): Record<ActiveSuDuoToolName, RuntimeToolSpec> {
  const textReturn = (description: string, name: ActiveSuDuoToolName) => description + d.textReturn(name);
  const numberParam = { type: "string", description: d.numberParam };
  return {
    suduo_requirement_get: {
      name: "suduo_requirement_get",
      description: textReturn(d.requirementGet, "suduo_requirement_get"),
      inputSchema: {
        type: "object",
        properties: { number: numberParam },
        additionalProperties: false,
      },
    },
    suduo_requirement_list: {
      name: "suduo_requirement_list",
      description: textReturn(d.requirementList.description, "suduo_requirement_list"),
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: d.requirementList.query },
          status: { type: "string", enum: [...REQUIREMENT_STATUSES], description: d.requirementList.status },
          priority: { type: "string", enum: [...REQUIREMENT_PRIORITIES, REQUIREMENT_PRIORITY_FILTER_NONE], description: d.requirementList.priority },
          assignee: { type: "string", description: d.requirementList.assignee },
          limit: { type: "integer", minimum: 1, maximum: 50, description: d.requirementList.limit },
          cursor: { type: "string", description: d.requirementList.cursor },
        },
        additionalProperties: false,
      },
    },
    suduo_requirement_create: {
      name: "suduo_requirement_create",
      description: textReturn(d.requirementCreate.description, "suduo_requirement_create"),
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string", description: d.requirementCreate.title },
          summary: { type: "string", description: d.requirementCreate.summary },
          status: { type: "string", enum: [...REQUIREMENT_STATUSES], description: d.requirementCreate.status },
          priority: { type: "string", enum: [...REQUIREMENT_PRIORITIES], description: d.requirementCreate.priority },
          assignee: { type: "string", description: d.requirementCreate.assignee },
        },
        required: ["title"],
        additionalProperties: false,
      },
    },
    suduo_requirement_comments: {
      name: "suduo_requirement_comments",
      description: textReturn(d.requirementComments.description, "suduo_requirement_comments"),
      inputSchema: {
        type: "object",
        properties: {
          number: numberParam,
          cursor: { type: "string", description: d.requirementComments.cursor },
        },
        additionalProperties: false,
      },
    },
    suduo_requirement_attachments: {
      name: "suduo_requirement_attachments",
      description: textReturn(d.requirementAttachments, "suduo_requirement_attachments"),
      inputSchema: {
        type: "object",
        properties: { number: numberParam },
        additionalProperties: false,
      },
    },
    suduo_attachment_view: {
      name: "suduo_attachment_view",
      description: d.attachmentView.description(viewSnippet("suduo_attachment_view", "attachmentId")),
      inputSchema: {
        type: "object",
        properties: {
          attachmentId: { type: "string", description: d.attachmentView.attachmentId },
          number: numberParam,
        },
        required: ["attachmentId"],
        additionalProperties: false,
      },
    },
    suduo_notes_read: {
      name: "suduo_notes_read",
      description: textReturn(d.notesRead, "suduo_notes_read"),
      inputSchema: {
        type: "object",
        properties: { number: numberParam },
        additionalProperties: false,
      },
    },
    suduo_notes_save: {
      name: "suduo_notes_save",
      description: textReturn(d.notesSave.description, "suduo_notes_save"),
      inputSchema: {
        type: "object",
        properties: {
          content: { type: "string", description: d.notesSave.content },
          number: numberParam,
        },
        required: ["content"],
        additionalProperties: false,
      },
    },
    suduo_comment_submit: {
      name: "suduo_comment_submit",
      description: d.commentSubmit.description,
      inputSchema: {
        type: "object",
        properties: {
          body: { type: "string", description: d.commentSubmit.body },
        },
        required: ["body"],
        additionalProperties: false,
      },
    },
  };
}

/**
 * 会话里的 Lark 工具（需求看板接入 Lark X4；技术设计 K3、K13、七）：有 Lark 看板的项目里的需求会话、项目会话、
 * 从 Lark 行开的会话都挂（建会话时定下）；只作用于接入的那张表。写工具调用前确认（ADR-0020），删除每次都问（K11）。
 */
function larkSpecs(locale: Locale): Record<SuDuoLarkToolName, RuntimeToolSpec> {
  const d = messagesFor(locale).toolSpec;
  const spec = messagesFor(locale).larkTools.spec;
  const recordId = (description: string) => ({ type: "string", description });
  const fieldMap = (description: string) => ({ type: "object", description, additionalProperties: true });
  return {
    suduo_lark_record_get: {
      name: "suduo_lark_record_get",
      description: spec.recordGet.description + d.textReturn("suduo_lark_record_get"),
      inputSchema: { type: "object", properties: { record_id: recordId(spec.recordGet.recordId) }, additionalProperties: false },
    },
    suduo_lark_record_search: {
      name: "suduo_lark_record_search",
      description: spec.recordSearch.description + d.textReturn("suduo_lark_record_search"),
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: spec.recordSearch.query },
          field_equals: { type: "object", description: spec.recordSearch.fieldEquals, additionalProperties: { type: "string" } },
          limit: { type: "integer", minimum: 1, maximum: 50, description: spec.recordSearch.limit },
        },
        additionalProperties: false,
      },
    },
    suduo_lark_fields: {
      name: "suduo_lark_fields",
      description: spec.fields.description + d.textReturn("suduo_lark_fields"),
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    suduo_lark_doc_read: {
      name: "suduo_lark_doc_read",
      description: spec.docRead.description + d.textReturn("suduo_lark_doc_read"),
      inputSchema: { type: "object", properties: { url: { type: "string", description: spec.docRead.url } }, required: ["url"], additionalProperties: false },
    },
    suduo_lark_comment_list: {
      name: "suduo_lark_comment_list",
      description: spec.commentList.description + d.textReturn("suduo_lark_comment_list"),
      inputSchema: {
        type: "object",
        properties: {
          record_id: recordId(spec.commentList.recordId),
          include_solved: { type: "boolean", description: spec.commentList.includeSolved },
          limit: { type: "integer", minimum: 1, maximum: 50, description: spec.commentList.limit },
        },
        additionalProperties: false,
      },
    },
    suduo_lark_comment_create: {
      name: "suduo_lark_comment_create",
      description: spec.commentCreate.description + d.textReturn("suduo_lark_comment_create"),
      inputSchema: {
        type: "object",
        properties: {
          record_id: recordId(spec.commentCreate.recordId),
          text: { type: "string", description: spec.commentCreate.text },
          reply_to: { type: "string", description: spec.commentCreate.replyTo },
        },
        required: ["text"],
        additionalProperties: false,
      },
    },
    suduo_lark_record_update: {
      name: "suduo_lark_record_update",
      description: spec.recordUpdate.description + d.textReturn("suduo_lark_record_update"),
      inputSchema: {
        type: "object",
        properties: { record_id: recordId(spec.recordUpdate.recordId), fields: fieldMap(spec.recordUpdate.fields) },
        required: ["fields"],
        additionalProperties: false,
      },
    },
    suduo_lark_record_create: {
      name: "suduo_lark_record_create",
      description: spec.recordCreate.description + d.textReturn("suduo_lark_record_create"),
      inputSchema: { type: "object", properties: { fields: fieldMap(spec.recordCreate.fields) }, required: ["fields"], additionalProperties: false },
    },
    suduo_lark_record_delete: {
      name: "suduo_lark_record_delete",
      description: spec.recordDelete.description + d.textReturn("suduo_lark_record_delete"),
      inputSchema: { type: "object", properties: { record_id: recordId(spec.recordDelete.recordId) }, required: ["record_id"], additionalProperties: false },
    },
  };
}

/**
 * 会话里的运维工具（团队运维账号 4.4，技术设计 K16）：本会话项目里有分配给我的账号时在需求会话、项目会话、从 Lark 行开的会话上加
 * （建会话时向云端查一次定下）；账号只是参数。评审会话、并行试做去掉写的两个（reviewerDropsTool / trialDropsTool）。
 */
function opsSpecs(locale: Locale): Record<SuDuoOpsToolName, RuntimeToolSpec> {
  const d = messagesFor(locale).toolSpec;
  const spec = messagesFor(locale).opsTools.spec;
  const account = (description: string) => ({ type: "string", description });
  return {
    suduo_ops_accounts: {
      name: "suduo_ops_accounts",
      description: spec.accounts.description + d.textReturn("suduo_ops_accounts"),
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    suduo_mysql_query: {
      name: "suduo_mysql_query",
      description: spec.mysqlQuery.description + d.textReturn("suduo_mysql_query"),
      inputSchema: {
        type: "object",
        properties: {
          account: account(spec.mysqlQuery.account),
          sql: { type: "string", description: spec.mysqlQuery.sql },
          maxRows: { type: "integer", minimum: 1, maximum: 1000, description: spec.mysqlQuery.maxRows },
        },
        required: ["account", "sql"],
        additionalProperties: false,
      },
    },
    suduo_mysql_execute: {
      name: "suduo_mysql_execute",
      description: spec.mysqlExecute.description + d.textReturn("suduo_mysql_execute"),
      inputSchema: {
        type: "object",
        properties: { account: account(spec.mysqlExecute.account), sql: { type: "string", description: spec.mysqlExecute.sql } },
        required: ["account", "sql"],
        additionalProperties: false,
      },
    },
    suduo_ssh_exec: {
      name: "suduo_ssh_exec",
      description: spec.sshExec.description + d.textReturn("suduo_ssh_exec"),
      inputSchema: {
        type: "object",
        properties: {
          account: account(spec.sshExec.account),
          command: { type: "string", description: spec.sshExec.command },
          timeoutSec: { type: "integer", minimum: 1, maximum: 600, description: spec.sshExec.timeoutSec },
        },
        required: ["account", "command"],
        additionalProperties: false,
      },
    },
  };
}

export const OPS_TOOL_NAMES: readonly SuDuoOpsToolName[] = SUDUO_OPS_TOOL_NAMES;

export function isOpsToolName(name: string): name is SuDuoOpsToolName {
  return isSuDuoOpsToolName(name);
}

/** 执行类运维工具（查询、执行、SSH）：确认按参数里的账号逐次决定（OpsConsentPolicy）。 */
export function isOpsExecTool(name: string): boolean {
  return isSuDuoOpsExecToolName(name);
}

/** 写类运维工具（MySQL 执行、SSH 命令）。 */
export function isOpsWriteTool(name: string): boolean {
  return isSuDuoOpsWriteToolName(name);
}

/** 建需求（「会话里查需求与建需求」4.2）。 */
export const REQUIREMENT_CREATE_TOOL_NAME = "suduo_requirement_create";

export function isRequirementCreateTool(name: string): name is typeof REQUIREMENT_CREATE_TOOL_NAME {
  return name === REQUIREMENT_CREATE_TOOL_NAME;
}

/**
 * 讨论里的改动提案（需求看板接入 Lark X6；需求 4.8、R11，ADR-0022，技术设计七「SuDuo 工具」）：只在外部讨论的房间任务上挂。
 * 判为只读——它只写 SuDuo 自己的提案（云端），不写 Lark；房间任务固定只读档，标成写会被拒（先例 suduo_handoff_submit / suduo_review_submit）。
 * 名字不在契约的 SuDuoToolName 里（与房间工具一样）。
 */
export const CHANGE_PROPOSE_TOOL_NAME = "suduo_change_propose";

export function isChangeProposeToolName(name: string): name is typeof CHANGE_PROPOSE_TOOL_NAME {
  return name === CHANGE_PROPOSE_TOOL_NAME;
}

function changeProposeSpec(locale: Locale): RuntimeToolSpec {
  const d = messagesFor(locale).toolSpec;
  const spec = messagesFor(locale).larkTools.spec.changePropose;
  return {
    name: CHANGE_PROPOSE_TOOL_NAME,
    description: spec.description + d.textReturn(CHANGE_PROPOSE_TOOL_NAME),
    inputSchema: {
      type: "object",
      properties: {
        operation: { type: "string", enum: ["update", "create", "delete"], description: spec.operation },
        record_id: { type: "string", description: spec.recordId },
        fields: { type: "object", description: spec.fields, additionalProperties: true },
      },
      required: ["operation"],
      additionalProperties: false,
    },
  };
}

export const LARK_TOOL_NAMES: readonly SuDuoLarkToolName[] = SUDUO_LARK_TOOL_NAMES;

export function isLarkToolName(name: string): name is SuDuoLarkToolName {
  return isSuDuoLarkToolName(name);
}

/** 房间工具（房间任务会话专用，需求「项目聊天房间与共享 Agent」4.8 按需层）。名字不在契约的 SuDuoToolName 里。 */
export const ROOM_TOOL_NAMES = ["suduo_room_history", "suduo_room_search", "suduo_room_file_view"] as const;
export type RoomToolName = (typeof ROOM_TOOL_NAMES)[number];

function roomSpecs(d: ServerMessages["toolSpec"]): Record<RoomToolName, RuntimeToolSpec> {
  return {
    suduo_room_history: {
      name: "suduo_room_history",
      description: d.roomHistory.description + d.textReturn("suduo_room_history"),
      inputSchema: {
        type: "object",
        properties: {
          beforeSeq: { type: "integer", minimum: 1, description: d.roomHistory.beforeSeq },
          limit: { type: "integer", minimum: 1, maximum: 50, description: d.roomLimit },
          cardId: { type: "string", description: d.roomHistory.cardId },
        },
        additionalProperties: false,
      },
    },
    suduo_room_search: {
      name: "suduo_room_search",
      description: d.roomSearch.description + d.textReturn("suduo_room_search"),
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: d.roomSearch.query },
          limit: { type: "integer", minimum: 1, maximum: 50, description: d.roomLimit },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
    suduo_room_file_view: {
      name: "suduo_room_file_view",
      description: d.roomFileView.description(viewSnippet("suduo_room_file_view", "fileId")),
      inputSchema: {
        type: "object",
        properties: {
          fileId: { type: "string", description: d.roomFileView.fileId },
        },
        required: ["fileId"],
        additionalProperties: false,
      },
    },
  };
}

/**
 * 跨会话读取（多 Agent 协作 S7，技术设计 2.9）：主会话（需求会话、项目会话）有；房间任务没有（R10）。
 * 名字不在契约的 SuDuoToolName 里（与房间工具一样）。
 */
export const SESSION_TOOL_NAMES = ["suduo_session_list", "suduo_session_read"] as const;
export type SessionToolName = (typeof SESSION_TOOL_NAMES)[number];

function sessionSpecs(locale: Locale, d: ServerMessages["toolSpec"]): Record<SessionToolName, RuntimeToolSpec> {
  const spec = messagesFor(locale).sessionContext.spec;
  return {
    suduo_session_list: {
      name: "suduo_session_list",
      description: spec.list.description + d.textReturn("suduo_session_list"),
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: spec.list.query },
          scope: { type: "string", enum: ["project", "all"], description: spec.list.scope },
          limit: { type: "integer", minimum: 1, maximum: 50, description: spec.list.limit },
        },
        additionalProperties: false,
      },
    },
    suduo_session_read: {
      name: "suduo_session_read",
      description: spec.read.description + d.textReturn("suduo_session_read"),
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string", description: spec.read.sessionId },
          view: { type: "string", enum: ["summary", "conversation", "turns", "turn", "changes"], description: spec.read.view },
          turn: { type: "integer", minimum: 1, description: spec.read.turn },
          rounds: { type: "integer", minimum: 1, maximum: 10, description: spec.read.rounds },
          page: { type: "integer", minimum: 1, description: spec.read.page },
        },
        required: ["sessionId"],
        additionalProperties: false,
      },
    },
  };
}

export function isSessionToolName(name: string): name is SessionToolName {
  return (SESSION_TOOL_NAMES as readonly string[]).includes(name);
}

/**
 * 跨会话读讨论（讨论与会话互通 S2，技术设计 6.2）：需求会话、项目会话、外部看板会话有；房间任务没有。
 * 名字不在契约的 SuDuoToolName 里（与房间工具、跨会话读取工具一样）。
 */
export const ROOM_READ_TOOL_NAME = "suduo_room_read";

export function isRoomReadToolName(name: string): name is typeof ROOM_READ_TOOL_NAME {
  return name === ROOM_READ_TOOL_NAME;
}

function roomReadSpec(locale: Locale, d: ServerMessages["toolSpec"]): RuntimeToolSpec {
  const spec = messagesFor(locale).roomRead.spec;
  return {
    name: ROOM_READ_TOOL_NAME,
    description: spec.description + d.textReturn(ROOM_READ_TOOL_NAME),
    inputSchema: {
      type: "object",
      properties: {
        handle: { type: "string", description: spec.handle },
        view: { type: "string", enum: ["recent", "thread", "message", "around", "file", "card"], description: spec.view },
        fileId: { type: "string", description: spec.fileId },
        cardId: { type: "string", description: spec.cardId },
        before: { type: "integer", minimum: 1, description: spec.before },
        after: { type: "integer", minimum: 1, description: spec.after },
        limit: { type: "integer", minimum: 1, maximum: 50, description: spec.limit },
        withRuns: { type: "boolean", description: spec.withRuns },
      },
      required: ["handle"],
      additionalProperties: false,
    },
  };
}

/**
 * 委派（多 Agent 协作 S8，技术设计 2.9 / 2.10）：只有主会话有（深度 1，R2）；委派出来的子会话建线程时去掉，
 * 调用时也按会话关系拒绝。
 */
export const DELEGATION_TOOL_NAMES = [
  "suduo_agent_list",
  "suduo_delegate_start",
  "suduo_delegate_wait",
  "suduo_delegate_send",
  "suduo_delegate_cancel",
  // 主理与执行（ADR-0029）：下验收结论、读画像。
  "suduo_delegate_verdict",
  "suduo_agent_profile_read",
  // 主理 Agent 更新画像（第三步，需求 4.9）。
  "suduo_agent_profile_update",
  // 统筹多个委派（7.1 D13）。
  "suduo_delegate_list",
  // 读一次委派实际改了什么（ADR-0030：独立目录的改动不在发起会话的目录里）。
  "suduo_delegate_diff",
] as const;
export type DelegationToolName = (typeof DELEGATION_TOOL_NAMES)[number];

/** 交回（主理与执行 4.2）：只挂在委派的子会话上（建子会话与重建线程时加，不属于任何 scope）。 */
export const DELEGATE_SUBMIT_TOOL_NAME = "suduo_delegate_submit";

export function isDelegationToolName(name: string): name is DelegationToolName {
  return (DELEGATION_TOOL_NAMES as readonly string[]).includes(name);
}

function delegationSpecs(locale: Locale, d: ServerMessages["toolSpec"]): Record<DelegationToolName, RuntimeToolSpec> {
  const spec = messagesFor(locale).delegation.spec;
  const more = messagesFor(locale).acceptance.spec;
  const id = { type: "string", description: spec.wait.delegationId };
  const strings = (description: string) => ({ type: "array", items: { type: "string" }, description });
  return {
    suduo_agent_list: {
      name: "suduo_agent_list",
      description: spec.agentList + d.textReturn("suduo_agent_list"),
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    suduo_delegate_start: {
      name: "suduo_delegate_start",
      description: spec.start.description + d.textReturn("suduo_delegate_start"),
      inputSchema: {
        type: "object",
        properties: {
          agentId: { type: "string", description: spec.start.agentId },
          task: { type: "string", description: spec.start.task },
          files: { type: "array", items: { type: "string" }, description: spec.start.files },
          autoHandback: { type: "boolean", description: spec.start.autoHandback },
          taskType: { type: "string", enum: [...DELEGATION_TASK_TYPES], description: more.start.taskType },
          scope: strings(more.start.scope),
          notDo: strings(more.start.notDo),
          acceptance: strings(more.start.acceptance),
          verify: strings(more.start.verify),
          references: strings(more.start.references),
          redoOf: { type: "string", description: more.start.redoOf },
          trial: { type: "boolean", description: more.start.trial },
          workspace: { type: "string", enum: ["isolated", "shared"], description: more.startWorkspace },
          model: { type: "string", description: more.startModel },
          reasoningEffort: { type: "string", description: more.startEffort },
        },
        required: ["agentId", "task"],
        additionalProperties: false,
      },
    },
    suduo_delegate_wait: {
      name: "suduo_delegate_wait",
      description: spec.wait.description + d.textReturn("suduo_delegate_wait"),
      inputSchema: {
        type: "object",
        properties: { delegationId: id, maxSeconds: { type: "integer", minimum: 1, maximum: 600, description: spec.wait.maxSeconds } },
        required: ["delegationId"],
        additionalProperties: false,
      },
    },
    suduo_delegate_send: {
      name: "suduo_delegate_send",
      description: spec.send.description + d.textReturn("suduo_delegate_send"),
      inputSchema: {
        type: "object",
        properties: { delegationId: id, message: { type: "string", description: spec.send.message } },
        required: ["delegationId", "message"],
        additionalProperties: false,
      },
    },
    suduo_delegate_verdict: {
      name: "suduo_delegate_verdict",
      description: more.verdict.description + d.textReturn("suduo_delegate_verdict"),
      inputSchema: {
        type: "object",
        properties: {
          delegationId: { type: "string", description: more.verdict.delegationId },
          verdict: { type: "string", enum: [...DELEGATION_VERDICTS], description: more.verdict.verdict },
          issues: {
            type: "array",
            description: more.verdict.issues,
            items: {
              type: "object",
              properties: {
                category: { type: "string", enum: [...DELEGATION_ISSUE_CATEGORIES], description: more.verdict.category },
                file: { type: "string", description: more.verdict.file },
                line: { type: "string", description: more.verdict.line },
                problem: { type: "string", description: more.verdict.problem },
                suggestion: { type: "string", description: more.verdict.suggestion },
              },
              required: ["category", "problem"],
              additionalProperties: false,
            },
          },
          note: { type: "string", description: more.verdict.note },
          merge: { type: "boolean", description: more.verdictMerge },
        },
        required: ["delegationId", "verdict"],
        additionalProperties: false,
      },
    },
    suduo_agent_profile_read: {
      name: "suduo_agent_profile_read",
      description: more.profileRead.description + d.textReturn("suduo_agent_profile_read"),
      inputSchema: { type: "object", properties: { agentId: { type: "string", description: more.profileRead.agentId } }, required: ["agentId"], additionalProperties: false },
    },
    suduo_agent_profile_update: {
      name: "suduo_agent_profile_update",
      description: more.profileUpdate.description + d.textReturn("suduo_agent_profile_update"),
      inputSchema: {
        type: "object",
        properties: {
          agentId: { type: "string", description: more.profileUpdate.agentId },
          action: { type: "string", enum: ["add", "update", "retire", "set_tier"], description: more.profileUpdate.action },
          entryId: { type: "string", description: more.profileUpdate.entryId },
          kind: { type: "string", enum: ["notice", "observation"], description: more.profileUpdate.kind },
          content: { type: "string", description: more.profileUpdate.content },
          taskType: { type: "string", enum: [...DELEGATION_TASK_TYPES], description: more.profileUpdate.taskType },
          tier: { type: "string", enum: ["none", "strict", "normal", "free"], description: more.profileUpdate.tier },
          evidence: { type: "array", items: { type: "string" }, description: more.profileUpdate.evidence },
          categories: { type: "array", items: { type: "string", enum: [...DELEGATION_ISSUE_CATEGORIES] }, description: more.profileUpdate.categories },
          scope: { type: "string", enum: ["all", "project"], description: more.profileUpdate.scope },
          reason: { type: "string", description: more.profileUpdate.reason },
        },
        required: ["agentId", "action"],
        additionalProperties: false,
      },
    },
    suduo_delegate_diff: {
      name: "suduo_delegate_diff",
      description: more.diff.description + d.textReturn("suduo_delegate_diff"),
      inputSchema: {
        type: "object",
        properties: { delegationId: { type: "string", description: more.diff.delegationId }, file: { type: "string", description: more.diff.file } },
        required: ["delegationId"],
        additionalProperties: false,
      },
    },
    suduo_delegate_list: {
      name: "suduo_delegate_list",
      description: more.list + d.textReturn("suduo_delegate_list"),
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    suduo_delegate_cancel: {
      name: "suduo_delegate_cancel",
      description: spec.cancel.description + d.textReturn("suduo_delegate_cancel"),
      inputSchema: { type: "object", properties: { delegationId: id }, required: ["delegationId"], additionalProperties: false },
    },
  };
}

/**
 * 交叉评审（多 Agent 协作 S9，技术设计 2.9 / 2.11）：请求评审只有主会话有；提交评审意见只挂在评审会话上
 * （建评审会话时加上，不属于任何 scope）。
 */
export const REVIEW_TOOL_NAMES = ["suduo_review_request", "suduo_review_submit"] as const;
export type ReviewToolName = (typeof REVIEW_TOOL_NAMES)[number];

export function isReviewToolName(name: string): name is ReviewToolName {
  return (REVIEW_TOOL_NAMES as readonly string[]).includes(name);
}

function reviewSpecs(locale: Locale, d: ServerMessages["toolSpec"]): Record<ReviewToolName, RuntimeToolSpec> {
  const spec = messagesFor(locale).review.spec;
  return {
    suduo_review_request: {
      name: "suduo_review_request",
      description: spec.request.description + d.textReturn("suduo_review_request"),
      inputSchema: {
        type: "object",
        properties: {
          agentId: { type: "string", description: spec.request.agentId },
          focus: { type: "array", items: { type: "string", enum: [...REVIEW_FOCUSES] }, description: spec.request.focus },
          note: { type: "string", description: spec.request.note },
          delegationId: { type: "string", description: spec.request.delegationId },
        },
        required: ["agentId"],
        additionalProperties: false,
      },
    },
    suduo_review_submit: {
      name: "suduo_review_submit",
      description: spec.submit.description + d.textReturn("suduo_review_submit"),
      inputSchema: {
        type: "object",
        properties: {
          findings: {
            type: "array",
            description: spec.submit.findings,
            items: {
              type: "object",
              properties: {
                severity: { type: "string", enum: [...REVIEW_SEVERITIES], description: spec.submit.severity },
                file: { type: "string", description: spec.submit.file },
                line: { type: "integer", minimum: 1, description: spec.submit.line },
                title: { type: "string", description: spec.submit.title },
                detail: { type: "string", description: spec.submit.detail },
                suggestion: { type: "string", description: spec.submit.suggestion },
              },
              required: ["severity", "title", "detail"],
              additionalProperties: false,
            },
          },
          summary: { type: "string", description: spec.submit.summary },
        },
        required: ["findings", "summary"],
        additionalProperties: false,
      },
    },
  };
}

/**
 * 交接包（多 Agent 协作 S11，需求 4.7）：提交交接包草稿（主会话，用户确认后发布到需求）与读需求上同事发布的交接包。
 * 只有需求会话有（交接包挂在需求上）。
 */
export const HANDOFF_TOOL_NAMES = ["suduo_handoff_submit", "suduo_handoff_read"] as const;
export type HandoffToolName = (typeof HANDOFF_TOOL_NAMES)[number];

export function isHandoffToolName(name: string): name is HandoffToolName {
  return (HANDOFF_TOOL_NAMES as readonly string[]).includes(name);
}

function handoffSpecs(locale: Locale, d: ServerMessages["toolSpec"]): Record<HandoffToolName, RuntimeToolSpec> {
  const spec = messagesFor(locale).sharedDraft.spec;
  const list = (description: string) => ({ type: "array", items: { type: "string" }, description });
  return {
    suduo_handoff_submit: {
      name: "suduo_handoff_submit",
      description: spec.submit.description + d.textReturn("suduo_handoff_submit"),
      inputSchema: {
        type: "object",
        properties: {
          summary: { type: "string", description: spec.submit.summary },
          decisions: list(spec.submit.decisions),
          todo: list(spec.submit.todo),
          risks: list(spec.submit.risks),
          branch: { type: "string", description: spec.submit.branch },
          files: list(spec.submit.files),
        },
        required: ["summary"],
        additionalProperties: false,
      },
    },
    suduo_handoff_read: {
      name: "suduo_handoff_read",
      description: spec.read.description + d.textReturn("suduo_handoff_read"),
      inputSchema: {
        type: "object",
        properties: { id: { type: "string", description: spec.read.id } },
        additionalProperties: false,
      },
    },
  };
}

/**
 * 项目记忆工具（ADR-0028；需求「项目记忆、知识库与工作方式」4.1.2、「项目记忆收口」M10–M11）：项目的「使用记忆」开着时，
 * 需求会话、项目会话、从 Lark 行开的会话挂四个（列、读、记、删）；它们的委派子会话、评审会话、并行试做的版本只留读的两个（R7）；
 * 讨论里的任务（三种 room scope）只挂读的两个（M10、M11）。只动本机的记忆，不确认、直接执行（R2）。
 */
export const MEMORY_TOOL_NAMES: readonly SuDuoMemoryToolName[] = SUDUO_MEMORY_TOOL_NAMES;

export function isMemoryToolName(name: string): name is SuDuoMemoryToolName {
  return isSuDuoMemoryToolName(name);
}

/** 改记忆的两个（记一条、删一条）：只有主线会话挂。 */
export function isMemoryWriteTool(name: string): boolean {
  return isSuDuoMemoryWriteToolName(name);
}

/** 只读的两个记忆工具（列、读）：讨论里的任务只挂这两个（M10、M11）。 */
export const MEMORY_READ_TOOL_NAMES: readonly SuDuoMemoryToolName[] = MEMORY_TOOL_NAMES.filter((name) => !isMemoryWriteTool(name));

function memorySpecs(locale: Locale): Record<SuDuoMemoryToolName, RuntimeToolSpec> {
  const d = messagesFor(locale).toolSpec;
  const spec = messagesFor(locale).memory.spec;
  const type = (description: string) => ({ type: "string", enum: [...PROJECT_MEMORY_TYPES], description });
  return {
    suduo_memory_list: {
      name: "suduo_memory_list",
      description: spec.list.description + d.textReturn("suduo_memory_list"),
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: spec.list.query },
          type: type(spec.list.type),
          requirement: { type: "string", description: spec.list.requirement },
          limit: { type: "integer", minimum: 1, maximum: 100, description: spec.list.limit },
        },
        additionalProperties: false,
      },
    },
    suduo_memory_read: {
      name: "suduo_memory_read",
      description: spec.read.description + d.textReturn("suduo_memory_read"),
      inputSchema: { type: "object", properties: { name: { type: "string", description: spec.read.name } }, required: ["name"], additionalProperties: false },
    },
    suduo_memory_save: {
      name: "suduo_memory_save",
      description: spec.save.description + d.textReturn("suduo_memory_save"),
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: spec.save.name },
          description: { type: "string", description: spec.save.memoryDescription },
          type: type(spec.save.type),
          content: { type: "string", description: spec.save.content },
          requirement: { type: "string", description: spec.save.requirement },
        },
        required: ["name", "description", "type", "content"],
        additionalProperties: false,
      },
    },
    suduo_memory_delete: {
      name: "suduo_memory_delete",
      description: spec.remove.description + d.textReturn("suduo_memory_delete"),
      inputSchema: { type: "object", properties: { name: { type: "string", description: spec.remove.name } }, required: ["name"], additionalProperties: false },
    },
  };
}

/**
 * 知识库工具（需求「项目记忆、知识库与工作方式」K2-2，KS1–KS9）：项目有知识库且「使用知识库」开着时，需求会话、项目会话、
 * 从 Lark 行开的会话挂三个（搜、看大纲、按章节读）；都只读，所以委派子会话、评审会话、并行试做的版本照样有；讨论里的任务不挂。
 */
export const DOCS_TOOL_NAMES: readonly SuDuoDocsToolName[] = SUDUO_DOCS_TOOL_NAMES;

export function isDocsToolName(name: string): name is SuDuoDocsToolName {
  return isSuDuoDocsToolName(name);
}

function docsSpecs(locale: Locale): Record<SuDuoDocsToolName, RuntimeToolSpec> {
  const d = messagesFor(locale).toolSpec;
  const spec = messagesFor(locale).knowledge.spec;
  const path = (description: string) => ({ type: "string", description });
  return {
    suduo_docs_search: {
      name: "suduo_docs_search",
      description: spec.search.description + d.textReturn("suduo_docs_search"),
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: spec.search.query },
          scope: { type: "string", enum: ["active", "all"], description: spec.search.scope },
          type: { type: "string", enum: KNOWLEDGE_DOC_TYPES.filter((type) => type !== "other"), description: spec.search.type },
          requirement: { type: "string", description: spec.search.requirement },
          limit: { type: "integer", minimum: 1, maximum: 20, description: spec.search.limit },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
    suduo_docs_outline: {
      name: "suduo_docs_outline",
      description: spec.outline.description + d.textReturn("suduo_docs_outline"),
      inputSchema: { type: "object", properties: { path: path(spec.outline.path) }, required: ["path"], additionalProperties: false },
    },
    suduo_docs_check: {
      name: "suduo_docs_check",
      description: messagesFor(locale).knowledge.check.description + d.textReturn("suduo_docs_check"),
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    suduo_docs_read: {
      name: "suduo_docs_read",
      description: spec.read.description + d.textReturn("suduo_docs_read"),
      inputSchema: {
        type: "object",
        // section 只声明成字符串（序号也写成字符串）：有的 Agent 后端不支持联合类型，整份工具清单会被拒。服务端数字也照收。
        properties: { path: path(spec.read.path), section: { type: "string", description: spec.read.section } },
        required: ["path"],
        additionalProperties: false,
      },
    },
  };
}

/**
 * 委派出来的子会话不挂的工具（技术设计 2.9）：委派与请求评审（深度 1，R2）、发评论（评论由发起会话去发）、建需求（同发评论，
 * 「会话里查需求与建需求」R3）、提交交接包（交接由主线做）。Lark 写工具保留（技术设计 K13：权限不高于发起会话，写照样确认）。
 * 建子会话与线程重建时都用它。
 */
export function delegateChildDropsTool(name: string): boolean {
  return (
    isDelegationToolName(name) ||
    isReviewToolName(name) ||
    name === "suduo_comment_submit" ||
    name === REQUIREMENT_CREATE_TOOL_NAME ||
    name === "suduo_handoff_submit" ||
    // 项目记忆只读（R7）：子任务里值得记的事写在结论里，由发起的会话去记。
    isMemoryWriteTool(name)
  );
}

/** 评审会话不挂的工具（技术设计 2.9）：结论笔记、对外写、委派与请求评审、提交交接包；另加 `review_submit`。 */
export function reviewerDropsTool(name: string): boolean {
  // 运维工具只留列账号与查询（团队运维账号 4.4：评审会话只读，K16）。
  return isDelegationToolName(name) || isReviewToolName(name) || isWriteTool(name) || isOpsWriteTool(name) || name === "suduo_notes_save" || name === "suduo_handoff_submit" || isMemoryWriteTool(name);
}

/**
 * 并行试做的一版不挂的工具（技术设计 2.9；S10）：委派与请求评审（R2）、对外写工具（含 Lark 的写与删：多版并行不应同时写同一行，
 * R17）、提交交接包；结论笔记也不给（它在自己的 worktree 里，删了就没了；结论记在主线上）。
 */
export function trialDropsTool(name: string): boolean {
  // 运维的写（MySQL 执行、SSH 命令）同对外写：多版并行不应同时改同一个库、同一台服务器（R17 的同一理由）。
  return isDelegationToolName(name) || isReviewToolName(name) || isWriteTool(name) || isOpsWriteTool(name) || name === "suduo_notes_save" || name === "suduo_handoff_submit" || isMemoryWriteTool(name);
}

/** 委派的子会话的工具（建子会话时加在 scope 的工具之外）：交回单（主理与执行 4.2）。 */
export function delegateSubmitSpec(locale: Locale): RuntimeToolSpec {
  const t = messagesFor(locale);
  const spec = t.acceptance.spec.submit;
  const strings = (description: string) => ({ type: "array", items: { type: "string" }, description });
  return {
    name: DELEGATE_SUBMIT_TOOL_NAME,
    description: spec.description + t.toolSpec.textReturn(DELEGATE_SUBMIT_TOOL_NAME),
    inputSchema: {
      type: "object",
      properties: {
        summary: { type: "string", description: spec.summary },
        criteria: {
          type: "array",
          description: spec.criteria,
          items: {
            type: "object",
            properties: {
              index: { type: "integer", minimum: 1, description: spec.index },
              status: { type: "string", enum: ["done", "partial", "not_done"], description: spec.status },
              evidence: { type: "string", description: spec.evidence },
            },
            required: ["index", "status"],
            additionalProperties: false,
          },
        },
        notDone: strings(spec.notDone),
        deviations: strings(spec.deviations),
        assumptions: strings(spec.assumptions),
        commands: {
          type: "array",
          description: spec.commands,
          items: {
            type: "object",
            properties: { command: { type: "string", description: spec.command }, passed: { type: "boolean", description: spec.passed } },
            required: ["command", "passed"],
            additionalProperties: false,
          },
        },
      },
      required: ["summary"],
      additionalProperties: false,
    },
  };
}

/** 评审会话的工具（建评审会话时加在 scope 的工具之外）。 */
export function reviewSubmitSpec(locale: Locale): RuntimeToolSpec {
  return reviewSpecs(locale, messagesFor(locale).toolSpec).suduo_review_submit;
}

/** 只读与本机笔记工具：需求会话和项目会话都有。 */
const READ_TOOLS: ActiveSuDuoToolName[] = [
  "suduo_requirement_get",
  "suduo_requirement_list",
  "suduo_requirement_comments",
  "suduo_requirement_attachments",
  "suduo_attachment_view",
  "suduo_notes_read",
  "suduo_notes_save",
];

/**
 * 对外写工具：发评论（只挂在需求会话上，目标需求只从会话派生）、建需求（需求会话、项目会话、从 Lark 行开的会话；
 * 建在会话所属项目）与 Lark 的写工具（按项目有没有 Lark 看板挂）。
 */
const WRITE_TOOLS: readonly string[] = [...SUDUO_WRITE_TOOL_NAMES];

/**
 * 需求房间里的需求只读工具（ADR-0009）：不含结论笔记（所有者私有）与对外写工具
 * （共享 Agent 只问答与规划，不发评论）。
 */
const ROOM_REQUIREMENT_TOOLS: ActiveSuDuoToolName[] = [
  "suduo_requirement_get",
  "suduo_requirement_comments",
  "suduo_requirement_attachments",
  "suduo_attachment_view",
];

/**
 * 外部讨论（挂在 Lark 的一行上，X5）里的只读工具（需求 4.7、R11，ADR-0022 读的有限例外，技术设计 K12）：
 * 读这一行（suduo_requirement_get 不给编号）、这一行的评论（suduo_lark_comment_list 只认这一行，Lark 行评论需求 D4）
 * 与这一行链接字段里的 Lark 文档（suduo_lark_doc_read 只认这些链接），
 * 以及提出改动提案（suduo_change_propose，X6：只存 SuDuo 自己的提案，由讨论里的人确认后以他们自己的 Lark 身份写入）。
 * 不挂 Lark 的写工具、找行与看字段（房间不借用所有者的第三方凭据，能力层 R7）。
 */
const ROOM_EXTERNAL_TOOLS: string[] = ["suduo_requirement_get", "suduo_lark_doc_read", "suduo_lark_comment_list", CHANGE_PROPOSE_TOOL_NAME];

/**
 * requirement = 需求会话；project = 项目会话；external = 从外部看板（Lark）的一行开的会话（X4）：需求只读工具（不带编号时
 * 指这一行）、笔记、会话读取、委派、请求评审、交接包（X5）与 Lark 工具，不挂发评论；三者都有查需求与建需求（建在 SuDuo 看板）；
 * room = 房间任务会话（项目默认房间）：只有房间工具；room_requirement = 需求房间的房间任务会话：房间工具 + 需求只读工具；
 * room_external = 外部讨论的房间任务会话（X5 / X6）：房间工具 + 读这一行与它链接的 Lark 文档 + 提出改动提案。
 */
export type SessionToolScope = "requirement" | "project" | "external" | "room" | "room_requirement" | "room_external";

/**
 * 工具定义按会话的语言给出（建线程时下发，之后不变）。`lark`：项目接了 Lark 看板时在需求会话、项目会话上加 Lark 工具
 * （K13；从 Lark 行开的会话本来就有）。`ops`：本会话项目里有分配给我的运维账号时在需求会话、项目会话、从 Lark 行开的会话上加
 * 运维工具（团队运维账号 K16）；房间三种 scope 不加。`memory`：项目的「使用记忆」开着时在这三种会话上加四个项目记忆工具
 * （ADR-0028，R7、R10），三种房间 scope 只加读的两个（列、读；M10、M11）。`docs`：项目有知识库且「使用知识库」开着时在这三种会话上加知识库工具（K2-2，KS8）；房间不加。
 */
export function sessionToolSpecs(
  scope: SessionToolScope,
  locale: Locale,
  options: { lark?: boolean; ops?: boolean; memory?: boolean; docs?: boolean } = {},
): RuntimeToolSpec[] {
  const d = messagesFor(locale).toolSpec;
  const larks = larkSpecs(locale);
  const specs = requirementSpecs(d);
  const rooms = roomSpecs(d);
  const sessions = sessionSpecs(locale, d);
  const delegations = delegationSpecs(locale, d);
  const reviews = reviewSpecs(locale, d);
  const handoffs = handoffSpecs(locale, d);
  const ops = opsSpecs(locale);
  const base = options.lark === true && (scope === "requirement" || scope === "project") ? [...sessionToolNames(scope), ...LARK_TOOL_NAMES] : sessionToolNames(scope);
  const withOps = options.ops === true && opsScope(scope) ? [...base, ...OPS_TOOL_NAMES] : base;
  const withMemory =
    options.memory !== true
      ? withOps
      : memoryScope(scope)
        ? [...withOps, ...MEMORY_TOOL_NAMES]
        : roomScope(scope)
          ? [...withOps, ...MEMORY_READ_TOOL_NAMES]
          : withOps;
  const names = options.docs === true && docsScope(scope) ? [...withMemory, ...DOCS_TOOL_NAMES] : withMemory;
  const memories = memorySpecs(locale);
  const documents = docsSpecs(locale);
  const roomRead = roomReadSpec(locale, d);
  return names.map((name) =>
    isChangeProposeToolName(name)
      ? changeProposeSpec(locale)
      : isRoomReadToolName(name)
      ? roomRead
      : isDocsToolName(name)
      ? documents[name]
      : isMemoryToolName(name)
      ? memories[name]
      : isOpsToolName(name)
      ? ops[name]
      : isLarkToolName(name)
      ? larks[name]
      : isRoomToolName(name)
      ? rooms[name]
      : isSessionToolName(name)
        ? sessions[name]
        : isDelegationToolName(name)
          ? delegations[name]
          : isReviewToolName(name)
            ? reviews[name]
            : isHandoffToolName(name)
              ? handoffs[name]
              : specs[name as ActiveSuDuoToolName],
  );
}

/** 某个 scope 下挂了哪些工具（调度时据此拒绝清单外的调用）。 */
export function sessionToolNames(scope: SessionToolScope): string[] {
  switch (scope) {
    case "requirement":
      return [...READ_TOOLS, "suduo_comment_submit", REQUIREMENT_CREATE_TOOL_NAME, ...SESSION_TOOL_NAMES, ROOM_READ_TOOL_NAME, ...DELEGATION_TOOL_NAMES, "suduo_review_request", ...HANDOFF_TOOL_NAMES];
    case "project":
      return [...READ_TOOLS, REQUIREMENT_CREATE_TOOL_NAME, ...SESSION_TOOL_NAMES, ROOM_READ_TOOL_NAME, ...DELEGATION_TOOL_NAMES, "suduo_review_request"];
    case "external":
      return [...READ_TOOLS, REQUIREMENT_CREATE_TOOL_NAME, ...SESSION_TOOL_NAMES, ROOM_READ_TOOL_NAME, ...DELEGATION_TOOL_NAMES, "suduo_review_request", ...HANDOFF_TOOL_NAMES, ...LARK_TOOL_NAMES];
    case "room":
      return [...ROOM_TOOL_NAMES];
    case "room_requirement":
      return [...ROOM_TOOL_NAMES, ...ROOM_REQUIREMENT_TOOLS];
    case "room_external":
      return [...ROOM_TOOL_NAMES, ...ROOM_EXTERNAL_TOOLS];
  }
}

/** 能挂知识库工具的 scope（K2-2）：需求会话、项目会话、从 Lark 行开的会话（含它们的委派子会话、评审会话、试做版本）。 */
export function docsScope(scope: SessionToolScope): boolean {
  return scope === "requirement" || scope === "project" || scope === "external";
}

/** 能挂全部四个项目记忆工具的 scope（R7）：需求会话、项目会话、从 Lark 行开的会话（含它们的委派子会话、评审会话、试做版本，只读）；讨论里的任务（三种 room scope）只挂读的两个（M10、M11）。 */
export function memoryScope(scope: SessionToolScope): boolean {
  return scope === "requirement" || scope === "project" || scope === "external";
}

/** 三种讨论任务 scope：挂项目记忆时只挂读的两个（列、读；M10、M11）。 */
export function roomScope(scope: SessionToolScope): boolean {
  return scope === "room" || scope === "room_requirement" || scope === "room_external";
}

/** 能挂运维工具的 scope（K16）：需求会话、项目会话、从 Lark 行开的会话（含它们的委派子会话、评审会话）。 */
export function opsScope(scope: SessionToolScope): boolean {
  return scope === "requirement" || scope === "project" || scope === "external";
}

export function isRoomToolName(name: string): name is RoomToolName {
  return (ROOM_TOOL_NAMES as readonly string[]).includes(name);
}

/** 对外写工具（发评论与 Lark 的写工具）：调用前确认（ADR-0020）。 */
export function isWriteTool(name: string): boolean {
  return WRITE_TOOLS.includes(name);
}

/** 发评论（只有它走需求的发评论卡与草稿语义）。 */
export function isCommentTool(name: string): name is "suduo_comment_submit" {
  return name === "suduo_comment_submit";
}

/** Lark 的写工具（改字段、新建、删除、发评论）。 */
export function isLarkWriteTool(name: string): boolean {
  return isSuDuoLarkWriteToolName(name);
}

/** Lark 发评论 / 回复评论（Lark 行评论需求 4.1）：确认卡与执行都和改行的写工具分开。 */
export function isLarkCommentCreateTool(name: string): boolean {
  return isSuDuoLarkCommentCreateToolName(name);
}

/**
 * SuDuo 自带工具的只读 / 写（能力层一期 C1-2，D-T11「SuDuo 自带工具按固定清单」）：对外写工具（发评论、Lark 的写与删）是写，
 * 其余（读需求、本机笔记、会话读取、委派、评审、交接包草稿、讨论里的改动提案等）按只读——它们要么只读，要么只动本机 / SuDuo
 * 自己的数据、有自己的确认流程（改动提案由讨论里的人确认后才写 Lark），与 C1-2 之前一样直接执行。下发清单时据此标 `readOnlyHint`。
 */
export function suDuoToolRisk(internal: string): "read" | "write" {
  // 运维的三个执行工具一律标写（K17）：让三家 Agent 都在调用前来问，SuDuo 再按参数里的账号决定放行、出卡还是拒绝。
  return isWriteTool(internal) || isOpsExecTool(internal) ? "write" : "read";
}

/** 经 SuDuo 本机 MCP 工具服务（ADR-0015）下发时去掉的前缀：各家 Agent 会自己加服务名前缀（S0 实测）。 */
const MCP_TOOL_PREFIX = "suduo_";

/** 内部工具名 → MCP 工具名（suduo_requirement_get → requirement_get）。 */
export function mcpToolName(internal: string): string {
  return internal.startsWith(MCP_TOOL_PREFIX) ? internal.slice(MCP_TOOL_PREFIX.length) : internal;
}

/** MCP 工具名 → 内部工具名。 */
export function internalToolName(mcpName: string): string {
  return MCP_TOOL_PREFIX + mcpName;
}

const KNOWN_TOOL_NAMES = new Set<string>([
  ...READ_TOOLS,
  ...WRITE_TOOLS,
  ...ROOM_TOOL_NAMES,
  ...SESSION_TOOL_NAMES,
  ROOM_READ_TOOL_NAME,
  ...DELEGATION_TOOL_NAMES,
  ...REVIEW_TOOL_NAMES,
  ...HANDOFF_TOOL_NAMES,
  ...LARK_TOOL_NAMES,
  ...OPS_TOOL_NAMES,
  ...MEMORY_TOOL_NAMES,
  ...DOCS_TOOL_NAMES,
  CHANGE_PROPOSE_TOOL_NAME,
  DELEGATE_SUBMIT_TOOL_NAME,
]);

/** 说明与回复文字里提到的 SuDuo 工具名换成 MCP 名（只换认识的工具名，其余原样）。 */
export function mcpToolText(text: string): string {
  return text.replace(/\bsuduo_[a-z_]+/g, (name) => (KNOWN_TOOL_NAMES.has(name) ? mcpToolName(name) : name));
}

/**
 * 经 MCP 下发的工具定义：不用代码模式的写法（去掉返回格式那一句、查看类与发评论换成 MCP 版说明），
 * 工具名与说明里提到的工具名都去掉 suduo_ 前缀。参数与 schema 不变。按建线程时定下的工具清单给出，
 * 不认识的名字跳过。
 */
export function mcpToolSpecsFor(toolNames: readonly string[], locale: Locale): RuntimeToolSpec[] {
  const d = messagesFor(locale).toolSpec;
  const specs = requirementSpecs(d);
  const rooms = roomSpecs(d);
  const sessions = sessionSpecs(locale, d);
  const delegations = delegationSpecs(locale, d);
  const reviews = reviewSpecs(locale, d);
  const handoffs = handoffSpecs(locale, d);
  const larks = larkSpecs(locale);
  const ops = opsSpecs(locale);
  const memories = memorySpecs(locale);
  const documents = docsSpecs(locale);
  const roomRead = roomReadSpec(locale, d);
  return toolNames.flatMap((name): RuntimeToolSpec[] => {
    const spec = isChangeProposeToolName(name)
      ? changeProposeSpec(locale)
      : isRoomReadToolName(name)
      ? roomRead
      : isDocsToolName(name)
      ? documents[name]
      : isMemoryToolName(name)
      ? memories[name]
      : name === DELEGATE_SUBMIT_TOOL_NAME
      ? // 委派的子会话另加的交回工具（主理与执行 4.2）：不属于任何 scope，这里要单独认（真实链路测出：授予了却没下发）。
        delegateSubmitSpec(locale)
      : isOpsToolName(name)
      ? ops[name]
      : isLarkToolName(name)
      ? larks[name]
      : isRoomToolName(name)
      ? rooms[name]
      : isSessionToolName(name)
        ? sessions[name]
        : isDelegationToolName(name)
          ? delegations[name]
          : isReviewToolName(name)
            ? reviews[name]
          : isHandoffToolName(name)
            ? handoffs[name]
          : KNOWN_TOOL_NAMES.has(name)
          ? specs[name as ActiveSuDuoToolName]
          : undefined;
    if (spec === undefined) return [];
    let description = spec.description.replace(d.textReturn(spec.name), "");
    if (spec.name === "suduo_attachment_view") description = d.mcp.attachmentView;
    if (spec.name === "suduo_room_file_view") description = d.mcp.roomFileView;
    if (spec.name === "suduo_comment_submit") description = d.mcp.commentSubmit;
    return [
      {
        name: mcpToolName(spec.name),
        description: mcpToolText(description).trim(),
        inputSchema: JSON.parse(mcpToolText(JSON.stringify(spec.inputSchema))) as RuntimeToolSpec["inputSchema"],
      },
    ];
  });
}

/** 某个范围的 MCP 工具定义。 */
export function mcpToolSpecs(scope: SessionToolScope, locale: Locale): RuntimeToolSpec[] {
  return mcpToolSpecsFor(sessionToolNames(scope), locale);
}
