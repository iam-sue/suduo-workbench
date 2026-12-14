import { isProjectMemoryType, normalizeRequirementKey, type ProjectMemoryType } from "@suduo/client-contracts";
import { agentKindName } from "@suduo/cloud-contracts";
import type { ProjectMemoryRecord } from "../../infrastructure/db/repositories/project-memory-repository.js";
import type { SessionRepository } from "../../infrastructure/db/repositories/session-repository.js";
import { ApiError } from "../api-error.js";
import { memorySecretHits, type ProjectMemoryService } from "../memory/project-memory-service.js";
import { failure, formatTime, textResult, toolFormat, verbatimResult, type ToolFormat, type ToolResult } from "./format.js";
import type { ToolSessionContext } from "./requirement-tools.js";

const LIST_DEFAULT = 30;
const LIST_MAX = 100;

/**
 * 会话里的项目记忆工具（ADR-0028；需求「项目记忆、知识库与工作方式」4.1.2）：列、读、记、删。只动本机的记忆，不确认、
 * 直接执行（R2）；项目由会话派生（R1），不接受模型指定别的项目。项目的「使用记忆」关着时四个都回「已关闭」（R10）。
 */
export class MemoryTools {
  /** 各会话最近一次读到（或自己写入）某条记忆时它的更新时间：更新时据此告知「期间被改过」（R5，只告知）。 */
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly deps: {
      memory: ProjectMemoryService;
      sessions: Pick<SessionRepository, "getById">;
      /** 已结束的需求编号（M5、M6）：列表行里据此标「需求已结束」；不传或出错时按空集合。 */
      endedRequirementKeys?(projectId: string): Promise<ReadonlySet<string>>;
    },
  ) {}

  async list(ctx: ToolSessionContext, args: Record<string, unknown>): Promise<ToolResult> {
    const f = toolFormat(ctx.locale);
    const reply = f.t.memory.reply;
    return this.guardAsync(ctx, f, async () => {
      const query = typeof args["query"] === "string" ? args["query"] : "";
      const type = args["type"];
      if (type !== undefined && type !== null && type !== "" && !isProjectMemoryType(type)) return failure(reply.typeInvalid(String(type)));
      const requirement = args["requirement"];
      const requirementKey = requirement === undefined || requirement === null || requirement === "" ? undefined : normalizeRequirementKey(requirement);
      if (requirementKey === null) return failure(f.t.memory.validation.requirementInvalid);
      const limit = clampLimit(args["limit"]);
      const total = this.deps.memory.countLive(ctx.remoteProjectId);
      if (total === 0) return textResult(reply.listEmpty);
      const matched = this.deps.memory.search(ctx.remoteProjectId, {
        ...(query.trim() === "" ? {} : { query }),
        ...(isProjectMemoryType(type) ? { type } : {}),
        ...(requirementKey === undefined ? {} : { requirementKey }),
      });
      if (matched.length === 0) return textResult(reply.listNoMatch(total));
      const shown = matched.slice(0, limit);
      const endedKeys = shown.some((record) => record.requirementKey !== null) ? await this.endedKeysFor(ctx.remoteProjectId) : new Set<string>();
      const lines = [
        reply.listHeader(shown.length, matched.length),
        ...shown.map((record) =>
          reply.listItem(
            record.name,
            typeLabel(f, record.type),
            record.description,
            formatTime(record.updatedAt),
            record.requirementKey,
            record.requirementKey !== null && endedKeys.has(record.requirementKey),
          ),
        ),
      ];
      if (matched.length > shown.length) lines.push(reply.listMore(matched.length - shown.length));
      // 名字与说明是用户数据：整段原样交回（这几行说明里不写工具名）。
      return verbatimResult(lines.join("\n"));
    });
  }

  read(ctx: ToolSessionContext, args: Record<string, unknown>): ToolResult {
    const f = toolFormat(ctx.locale);
    const reply = f.t.memory.reply;
    return this.guard(ctx, f, () => {
      const name = typeof args["name"] === "string" ? args["name"].trim() : "";
      if (name === "") return failure(reply.nameRequired);
      const record = this.deps.memory.findByName(ctx.remoteProjectId, name);
      if (record === null) return failure(reply.notFound(name, this.deps.memory.similarNames(ctx.remoteProjectId, name)));
      this.seen.set(seenKey(ctx.sessionId, record.id), record.updatedAt);
      // 正文是用户数据：原样交回。经 MCP 改写了里面的工具名的话，Agent「读出、整理、写回」会把改写后的存进去。
      return verbatimResult(
        [
          reply.readHeader(record.name, typeLabel(f, record.type), record.description),
          reply.readMeta(this.writerLabel(ctx, f, record), formatTime(record.updatedAt)),
          ...(record.requirementKey === null ? [] : [reply.readRequirement(record.requirementKey)]),
          "",
          record.content,
        ].join("\n"),
      );
    });
  }

  save(ctx: ToolSessionContext, args: Record<string, unknown>): ToolResult {
    const f = toolFormat(ctx.locale);
    const reply = f.t.memory.reply;
    return this.guard(ctx, f, () => {
      const agentId = this.deps.sessions.getById(ctx.sessionId)?.agentId ?? null;
      let saved: ReturnType<ProjectMemoryService["saveByName"]>;
      try {
        saved = this.deps.memory.saveByName(ctx.remoteProjectId, args, { kind: "agent", sessionId: ctx.sessionId, agentId });
      } catch (error) {
        // 字段不合格（R6）：回说明，不写入。
        if (error instanceof ApiError && error.statusCode === 400) return failure(reply.invalid(error.render(f.t)));
        throw error;
      }
      const { item, previous, changed } = saved;
      const key = seenKey(ctx.sessionId, item.id);
      const lastSeen = this.seen.get(key);
      this.seen.set(key, item.updatedAt);
      const lines: string[] = [];
      if (previous === null) {
        lines.push(reply.created(item.name));
      } else if (!changed) {
        lines.push(reply.unchanged(item.name));
      } else {
        lines.push(reply.updated(item.name));
        // 期间被改过 / 没读就覆盖：照常写入，只告知（R5，ADR-0004）。
        if (lastSeen === undefined) lines.push(reply.overwroteUnread);
        else if (lastSeen !== previous.updatedAt) lines.push(reply.changedSinceRead);
      }
      const secrets = memorySecretHits(item);
      if (secrets > 0) lines.push(reply.secretHint(secrets));
      return textResult(lines.join("\n"));
    });
  }

  remove(ctx: ToolSessionContext, args: Record<string, unknown>): ToolResult {
    const f = toolFormat(ctx.locale);
    const reply = f.t.memory.reply;
    return this.guard(ctx, f, () => {
      const name = typeof args["name"] === "string" ? args["name"].trim() : "";
      if (name === "") return failure(reply.nameRequired);
      const record = this.deps.memory.findByName(ctx.remoteProjectId, name);
      if (record === null) return failure(reply.notFound(name, this.deps.memory.similarNames(ctx.remoteProjectId, name)));
      this.deps.memory.removeRecord(record);
      this.seen.delete(seenKey(ctx.sessionId, record.id));
      return textResult(reply.deleted(record.name));
    });
  }

  /** 会话删除后清掉它的「读到过」记录。 */
  forgetSession(sessionId: string): void {
    for (const key of this.seen.keys()) {
      if (key.startsWith(sessionId + ":")) this.seen.delete(key);
    }
  }

  private guard(ctx: ToolSessionContext, f: ToolFormat, run: () => ToolResult): ToolResult {
    try {
      if (!this.deps.memory.settings(ctx.remoteProjectId).enabled) return failure(f.t.memory.reply.disabled);
      return run();
    } catch (error) {
      return f.unavailable(f.t.memory.reply.what, error);
    }
  }

  private async guardAsync(ctx: ToolSessionContext, f: ToolFormat, run: () => Promise<ToolResult>): Promise<ToolResult> {
    try {
      if (!this.deps.memory.settings(ctx.remoteProjectId).enabled) return failure(f.t.memory.reply.disabled);
      return await run();
    } catch (error) {
      return f.unavailable(f.t.memory.reply.what, error);
    }
  }

  private async endedKeysFor(remoteProjectId: string): Promise<ReadonlySet<string>> {
    if (this.deps.endedRequirementKeys === undefined) return new Set();
    try {
      return await this.deps.endedRequirementKeys(remoteProjectId);
    } catch {
      return new Set();
    }
  }

  private writerLabel(ctx: ToolSessionContext, f: ToolFormat, record: ProjectMemoryRecord): string {
    const reply = f.t.memory.reply;
    if (record.source === "user") return reply.writerUser;
    if (record.source === "import") return reply.writerImport(agentKindName(record.sourceAgentId ?? "claude-code"));
    if (record.sourceSessionId === ctx.sessionId) return reply.writerThisSession;
    const session = this.deps.memory.liveSession(record.sourceSessionId);
    return reply.writerAgent(agentKindName(record.sourceAgentId ?? session?.agentId ?? "codex"), session === null ? null : session.title);
  }
}

function typeLabel(f: ToolFormat, type: ProjectMemoryType): string {
  return f.t.memory.types[type];
}

function seenKey(sessionId: string, memoryId: string): string {
  return sessionId + ":" + memoryId;
}

function clampLimit(value: unknown): number {
  const number = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
  if (!Number.isFinite(number)) return LIST_DEFAULT;
  return Math.min(LIST_MAX, Math.max(1, Math.floor(number)));
}
