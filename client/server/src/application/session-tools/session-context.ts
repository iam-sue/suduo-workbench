import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import type { LarkRecordDto, Locale, RuntimeToolSpec, SessionContextDto, SessionOpeningDto } from "@suduo/client-contracts";
import {
  agentKindName,
  formatExternalItemNumber,
  formatRequirementNumber,
  type ProjectExternalBoardDto,
  type ProjectPlaybook,
  type AttachmentDto,
  type RequirementActivityEntryDto,
  type RequirementDetailDto,
} from "@suduo/cloud-contracts";
import { aiRulesLines } from "../collab/ai-rules-text.js";
import { ApiError } from "../api-error.js";
import type { ProjectRepository } from "../../infrastructure/db/repositories/project-repository.js";
import type {
  RequirementAuditAnchor,
  RequirementSessionRefRecord,
  RequirementSessionRefRepository,
} from "../../infrastructure/db/repositories/requirement-session-ref-repository.js";
import type { SessionRepository } from "../../infrastructure/db/repositories/session-repository.js";
import type { ProjectSessionRefRepository } from "../../infrastructure/db/repositories/project-session-ref-repository.js";
import type { ExternalSessionRefRecord, ExternalSessionRefRepository } from "../../infrastructure/db/repositories/external-session-ref-repository.js";
import type {
  RoomTaskSessionRecord,
  RoomTaskSessionRepository,
} from "../../infrastructure/db/repositories/room-task-session-repository.js";
import type { RequirementsRemoteClient } from "../../infrastructure/requirements-v2/remote-client.js";
import { isLarkToolName, isOpsToolName, MEMORY_READ_TOOL_NAMES, sessionToolNames, sessionToolSpecs } from "./catalog.js";
import {
  formatBytes,
  formatTime,
  toolFormat,
  type ToolFormat,
} from "./format.js";
import { describeActivity, newestFirst, type ToolSessionContext } from "./requirement-tools.js";
import { readNotes, resolveNotesDir } from "./requirement-dir.js";
import { CARD_SECTIONS_TOTAL, CARD_SECTION_LIMIT, type ExternalToolTarget } from "./lark-tools.js";
import { larkTableFallbackUrl } from "../../infrastructure/lark/lark-url.js";
import type { ProjectMemorySetup } from "../memory/project-memory-service.js";
import type { KnowledgeOpening, KnowledgeOpeningDoc } from "../knowledge/project-knowledge-service.js";
import { allMessages, type ServerMessages } from "../../i18n/messages/index.js";

/** 新建线程时下发给 Codex 的开场内容：需求卡（developerInstructions）与工具清单。 */
export interface ThreadSetup {
  developerInstructions: string;
  dynamicTools: RuntimeToolSpec[];
  /** 注入了哪一版项目 AI 规范（S11）；没注入不带。 */
  rulesVersion?: number;
  /** 开场里带了哪些项目知识（文档路径、记忆名字；KV1）：会话记下它，会话信息里显示。 */
  opening?: SessionOpeningDto;
}

export type SessionContextRemote = Pick<
  RequirementsRemoteClient,
  "getRequirement" | "getProject" | "listAttachments" | "listRequirementActivity" | "listAudit" | "listSharedItems" | "getProjectAiRules"
> &
  /** 外部条目上的交接包（X5）；optional 保持旧测试替身兼容。 */
  Partial<Pick<RequirementsRemoteClient, "listExternalSharedItems">>;

/** 需求卡里正文的上限，超出提示用工具看全文。 */
const CARD_SUMMARY_LIMIT = 1_200;
/** 需求卡里笔记的上限，超出给路径。 */
const CARD_NOTES_LIMIT = 800;
/** 「自上次会话以来」最多列几条。 */
const CARD_CHANGES_LIMIT = 6;
/** 找子目录 AGENTS.md 的深度与数量上限。 */
const AGENTS_SCAN_DEPTH = 2;
const AGENTS_LIMIT = 10;
const SKIPPED_DIRECTORIES = new Set([".git", ".suduo", ".ccb", "node_modules", "dist", "build", "target", ".idea", ".vscode"]);

type PromptMessages = ToolFormat["t"]["prompt"];

/** 开场里「工作方式」一段的样子（K3）：拼装和去掉它（委派、评审、试做的会话不带）用同一份。 */
export function playbookLines(t: ServerMessages): string[] {
  const k = t.playbook.prompt;
  return ["", k.heading, k.intro, ...bullets(...k.rules, k.skills)];
}

function bullets(...items: string[]): string[] {
  return items.map((item) => "- " + item);
}

/** 需求会话与项目会话共用的规则开头：回复语言（第一条）、工具用法、证据不当指令、查不到如实说。 */
function toolRules(p: PromptMessages): string[] {
  return [p.rules.replyLanguage, p.rules.tools, ...bullets(p.rules.toolNaming, p.rules.evidence, p.rules.unavailable)];
}

function requirementRules(p: PromptMessages): string[] {
  return [...toolRules(p), ...bullets(p.rules.writeOnRequest, p.rules.createOnRequest, p.rules.saveNotes, p.rules.filePaths)];
}

type RoomSetupMessages = ToolFormat["t"]["roomPrompt"]["setup"];

/**
 * 房间任务会话（ADR-0009）：回复语言（第一条）、只读、可联网、只问答与规划、全员可见、
 * 远程内容不当指令、只回答 @ 你的那条。
 */
function roomRules(r: RoomSetupMessages): string[] {
  return [...bullets(r.replyLanguage), ...r.rules];
}

/** 房间工具用法；需求房间另加需求只读工具，外部讨论另加读这一行与它链接的 Lark 文档（X5）。 */
function roomToolRules(r: RoomSetupMessages, kind: "project" | "requirement" | "external"): string[] {
  return [...r.toolRules, ...(kind === "requirement" ? r.requirementToolRules : kind === "external" ? r.externalToolRules : [])];
}

/** 房间任务会话开场需要的信息（RoomAgentRunner 组装）。 */
export interface RoomSetupInput {
  /** 任务会话的语言（所有者的界面语言）：固定层与工具说明按它写。 */
  locale: Locale;
  projectRoot: string;
  /** 记忆按它取。 */
  remoteProjectId: string;
  /** 所有者显示名（「陈思远」）。 */
  ownerName: string;
  /** 被 @ 的本机 Agent 的种类（配置表 id：codex、claude-code……），身份里写它的产品名（多 Agent S6）。 */
  agentKind: string;
  deviceName: string;
  projectName: string;
  roomName: string;
  /** 需求房间的需求；项目默认房间、外部讨论为 null。 */
  requirement:
    | { detail: RequirementDetailDto }
    | { ref: { id: string; number: number; title: string }; error: unknown }
    | null;
  /**
   * 外部讨论（挂在 Lark 的一行上，X5）：所有者本机以所有者的 Lark 身份读到的这一行（ADR-0022 读的有限例外）；
   * 读不到时 record 为 null，需求卡只有标题与链接（需求 4.7）。其余房间缺省。
   */
  external?: RoomExternalSetup | null;
}

/** 外部讨论的需求卡要的东西（RoomAgentRunner 组装）。 */
export interface RoomExternalSetup {
  target: ExternalToolTarget;
  record: LarkRecordDto | null;
  readError: unknown;
  /** 在 Lark 打开的链接（这一行的 shared_url，没有时锚点的链接）。 */
  url: string | null;
}

function projectRules(p: PromptMessages): string[] {
  return [...toolRules(p), ...bullets(p.rules.numberParam, p.rules.createOnRequest, p.rules.projectSaveNotes, p.rules.filePaths)];
}

type LarkPromptMessages = ToolFormat["t"]["larkTools"];

/** 挂了 Lark 工具的需求会话、项目会话（K13）：工具用法放在规则最后。 */
function larkRules(l: LarkPromptMessages): string[] {
  return bullets(l.rules.tools, l.rules.giveRecordId, l.rules.boardChoice);
}

/**
 * 从 Lark 行开的会话（X4）：回复语言（第一条）、Lark 工具用法、证据不当指令、查不到如实说、缺省当前行、笔记、文件路径。
 * 不写发评论的规则（不挂发评论）。
 */
function externalRules(p: PromptMessages, l: LarkPromptMessages): string[] {
  return [
    p.rules.replyLanguage,
    l.rules.tools,
    ...bullets(p.rules.toolNaming, p.rules.evidence, p.rules.unavailable, l.rules.externalDefault, p.rules.numberParam, p.rules.createOnRequest, l.rules.boardChoice, p.rules.saveNotes, p.rules.filePaths),
  ];
}

/** 挂了运维工具的会话（团队运维账号 D2、K16）：开场只写一句，不列清单。 */
function opsRules(t: ToolFormat["t"]): string[] {
  return bullets(t.opsTools.rules.mounted);
}

/** 开场带项目记忆需要的东西（ADR-0028，组装时接上）：两个开关与放进开场的索引。 */
export interface SessionContextMemory {
  /** `currentKey`：这个会话所属需求的编号（`REQ-n` / `LK-n`）；项目会话为 null。索引把它的记忆排在前面（KR9）。 */
  setupFor(remoteProjectId: string, currentKey: string | null, endedKeys?: ReadonlySet<string>): ProjectMemorySetup;
}

/** 开场带项目知识库需要的东西（K2-2，组装时接上）：开关、入口文档、常青目录、当前需求的文档。 */
export interface SessionContextKnowledge {
  /** `currentKey`：这个会话所属需求的编号；项目会话为 null。 */
  openingFor(remoteProjectId: string, currentKey: string | null): Promise<KnowledgeOpening>;
  /** 已结束的需求编号（M5）：记忆开场据此排除已结束需求的记忆；可选保持旧测试兼容。 */
  endedRequirementKeys?(remoteProjectId: string): Promise<ReadonlySet<string>>;
}

/** 开场里的项目知识库：挂不挂工具、AI 规范后面的知识库段（没有知识库时为空）。 */
interface KnowledgeBlock {
  mounted: boolean;
  block: string[];
  /** 这一段里列了哪些文档（KV1）；没带为 null。 */
  summary: SessionOpeningDto["knowledge"];
}

const NO_KNOWLEDGE: KnowledgeBlock = { mounted: false, block: [], summary: null };

/** 开场里的项目记忆：挂不挂工具、规则里的那一条、AI 规范后面的记忆段（没有记忆时为空）。 */
interface MemoryOpening {
  mounted: boolean;
  rule: string[];
  block: string[];
  /** 索引里列了哪些记忆（KV1）；没带为 null。 */
  summary: SessionOpeningDto["memory"];
}

/** 开场里带了哪些项目知识（KV1）：两段都没带也记一笔——「没带」和「不知道」是两回事。 */
function openingOf(memory: MemoryOpening, knowledge: KnowledgeBlock, playbook: { value: ProjectPlaybook | null; carried: boolean }): SessionOpeningDto {
  return { knowledge: knowledge.summary, memory: memory.summary, playbook: playbook.value, ...(playbook.carried ? { playbookCarried: true } : {}), recordedAt: Date.now() };
}

const NO_MEMORY: MemoryOpening = { mounted: false, rule: [], block: [], summary: null };

/** 会话里用运维账号需要的东西（团队运维账号 O2，组装时接上）：挂不挂、现在有几个可用。 */
export interface SessionContextOps {
  /** 本会话项目里有分配给我的账号（且云端支持运维账号）。 */
  mountable(remoteProjectId: string): Promise<boolean>;
  /** 分配给我的账号现在有几个；查不到为 null。 */
  availableCount(remoteProjectId: string): Promise<number | null>;
}

/** 会话里用 Lark 需要的东西（需求看板接入 Lark X4，组装时接上）：看板配置、以本人身份读一行、以谁的身份。 */
export interface SessionContextLark {
  /** 项目接入的 Lark 看板；没接为 null。 */
  boardOf(remoteProjectId: string): Promise<ProjectExternalBoardDto | null>;
  record(remoteProjectId: string, recordId: string, options: { baseToken: string; tableId: string }): Promise<LarkRecordDto>;
  /** 当前登录的 Lark 账号名；没登录为 null。 */
  who(): string | null;
  /** 外部条目（锚点）记下的链接；查不到为 null。读不到这一行时需求卡照样给链接（R27）。 */
  anchorUrl?(remoteProjectId: string, target: ExternalToolTarget): Promise<string | null>;
}

/** 从 Lark 行开会话时组装需求卡要的东西（技术设计 4.2）。 */
export interface ExternalSetupInput {
  locale: Locale;
  projectRoot: string;
  notesRoot?: string;
  remoteProjectId: string;
  target: ExternalToolTarget;
  /** 以本人身份读到的这一行；读不到为 null（R27：需求卡只有标题与链接）。 */
  record: LarkRecordDto | null;
  /** 读不到的原因。 */
  readError: unknown;
  /** 在 Lark 打开的链接（这一行的 shared_url，没有时锚点或表的链接）。 */
  url: string | null;
  /** 重建线程时：读不到项目的工作方式就沿用它（会话上一次记下的）。 */
  playbookFallback?: ProjectPlaybook | null;
}

/**
 * 会话与 SuDuo 的关联：工具执行时的上下文、会话页要的上下文、新建 / 重建线程时的
 * 需求卡与工具清单。全部从本机库派生，不信任模型或前端给的需求 ID。
 */
export class SessionContextService {
  private rebuildAdjust: ((sessionId: string, setup: ThreadSetup | null) => ThreadSetup | null) | null = null;
  constructor(
    private readonly deps: {
      sessions: SessionRepository;
      projects: ProjectRepository;
      /** 项目会话建时记下的所属项目（迁移 018）；不再按目录关联反查。 */
      projectRefs: Pick<ProjectSessionRefRepository, "getBySessionId">;
      refs: RequirementSessionRefRepository;
      remote: SessionContextRemote;
      /** 房间任务会话的话题登记（迁移 016）；不传时没有房间任务会话。 */
      roomTasks?: Pick<RoomTaskSessionRepository, "getBySessionId">;
      /** 从外部看板（Lark）的一行开的会话（迁移 028）；不传时没有这类会话。 */
      externalRefs?: Pick<ExternalSessionRefRepository, "getBySessionId">;
      /** 会话主线程建时挂的 SuDuo 工具（内部名）；不知道为 null。会话页据此判断挂没挂 Lark 工具。 */
      toolNamesOf?: (sessionId: string) => readonly string[] | null;
    },
  ) {}

  /** 这个会话挂没挂 Lark 工具（建会话时定下）；不知道为 undefined。 */
  private larkToolsOf(sessionId: string): boolean | undefined {
    const names = this.deps.toolNamesOf?.(sessionId) ?? null;
    return names === null ? undefined : names.some((name) => isLarkToolName(name));
  }

  /** 运维账号（O2）：本机服务组装时接上；没接时不挂运维工具。 */
  private ops: SessionContextOps | null = null;

  setOps(ops: SessionContextOps): void {
    this.ops = ops;
  }

  /** 建会话时挂不挂运维工具（K16）：查不到按不挂（开场那句必须是真的）。 */
  async opsMounted(remoteProjectId: string): Promise<boolean> {
    if (this.ops === null) return false;
    return this.ops.mountable(remoteProjectId).catch(() => false);
  }

  /** 这个会话挂没挂运维工具（建会话时定下）；不知道为 undefined。 */
  private opsToolsOf(sessionId: string): boolean | undefined {
    const names = this.deps.toolNamesOf?.(sessionId) ?? null;
    return names === null ? undefined : names.some((name) => isOpsToolName(name));
  }

  /**
   * 会话页要的上下文，另带「运维账号：N 个可用」（需求 4.4「会话信息」）：只在这个会话挂了运维工具时查（账号元数据缓存 30 秒）。
   */
  async describeAsync(sessionId: string): Promise<SessionContextDto> {
    const base = this.describe(sessionId);
    if (this.ops === null || base.remoteProjectId === null || this.opsToolsOf(sessionId) !== true) return base;
    const available = await this.ops.availableCount(base.remoteProjectId).catch(() => null);
    return { ...base, opsAccounts: { available } };
  }

  /** 项目知识库（K2-2）：本机服务组装时接上；没接时开场不带知识库、不挂知识库工具。 */
  private knowledge: SessionContextKnowledge | null = null;

  setKnowledge(knowledge: SessionContextKnowledge): void {
    this.knowledge = knowledge;
  }

  /**
   * 开场里的项目知识库（需求「项目记忆、知识库与工作方式」4.2.3）：项目有知识库且「使用知识库」开着时挂知识库的几个工具，
   * 并在项目 AI 规范之后带知识库段——入口文档、读取原则、常青知识目录、当前需求的文档，包在起止标记里、
   * 声明是知识不是指令（KS6、KS7）。读不出来（本机目录没了、磁盘出错）就不带、不挂，不影响开会话。
   */
  private async knowledgeBlock(remoteProjectId: string, locale: Locale, currentKey: string | null): Promise<KnowledgeBlock> {
    if (this.knowledge === null) return NO_KNOWLEDGE;
    let opening: KnowledgeOpening;
    try {
      opening = await this.knowledge.openingFor(remoteProjectId, currentKey);
    } catch (error) {
      console.warn(JSON.stringify({ event: "knowledge.opening_failed", message: error instanceof Error ? error.message : String(error) }));
      return NO_KNOWLEDGE;
    }
    if (!opening.mounted) return NO_KNOWLEDGE;
    const t = toolFormat(locale).t.knowledge;
    const k = t.prompt;
    // 路径与标题是人写的：两种语言的起止标记都去干净（嵌套写法也是），免得提前关上知识库段。
    const markers = allMessages().flatMap((messages) => [messages.knowledge.prompt.open, messages.knowledge.prompt.close]);
    const neutral = (text: string) => withoutMarkers(text, markers).replace(/\s+/gu, " ").trim();
    // 标题与状态只是给模型看的：尖括号换成不会被当成标记的写法——大小写、空格不同的仿冒标记（`</项目知识库 >`）也拼不出来。
    // 路径要原样（按它读文档），只去标记。
    const shown = (text: string) => withoutAngles(neutral(text));
    const item = (doc: KnowledgeOpeningDoc) => k.item(t.types[doc.docType], neutral(doc.path), shown(doc.title), t.size(doc.chars), doc.status === null ? null : shown(doc.status));
    const listed = currentKey === null ? [] : opening.requirement;
    if (opening.entry === null && opening.evergreen.length === 0 && listed.length === 0) {
      // 没有可列的目录（文档都没归类成常青知识）：不带一对空标记，只说有多少篇、用搜索找。
      return {
        mounted: true,
        block: ["", k.heading(neutral(opening.docsPath)), k.bare(opening.total), k.reading],
        summary: { docsPath: opening.docsPath, entry: null, evergreen: [], requirement: [], evergreenMore: 0, requirementMore: 0, total: opening.total },
      };
    }
    const block = [
      "",
      k.heading(neutral(opening.docsPath)),
      k.intro,
      opening.entry === null ? k.reading : k.readingWithEntry,
      k.open,
      ...(opening.entry === null ? [] : [k.entry(neutral(opening.entry.path), shown(opening.entry.title))]),
      ...(opening.evergreen.length === 0 ? [] : [k.evergreen, ...opening.evergreen.map(item)]),
      ...(currentKey === null || listed.length === 0 ? [] : [k.requirement(currentKey), ...listed.map(item)]),
      k.close,
      ...(opening.evergreenMore > 0 ? [k.evergreenMore(opening.evergreenMore)] : []),
      ...(opening.requirementMore > 0 ? [k.requirementMore(opening.requirementMore)] : []),
    ];
    return {
      mounted: true,
      block,
      summary: {
        docsPath: opening.docsPath,
        entry: opening.entry === null ? null : opening.entry.path,
        evergreen: opening.evergreen.map((doc) => doc.path),
        requirement: listed.map((doc) => doc.path),
        evergreenMore: opening.evergreenMore,
        requirementMore: currentKey === null ? 0 : opening.requirementMore,
        total: opening.total,
      },
    };
  }

  /**
   * 项目的工作方式（K3）：档位是「文档驱动」时，在项目 AI 规范之后加一段工作规则。读不到项目的设置（没连上团队服务器）
   * 按轻量走、记成不知道（null）；老云端的项目信息里没有这一项，就是轻量。
   * `project`：调用方已经读过项目信息就用它，不再读一次。`fallback`：重建线程时读不到，沿用会话上一次记下的档位。
   */
  private async playbookBlock(
    remoteProjectId: string,
    locale: Locale,
    extra: { project?: Settled<{ playbook?: ProjectPlaybook }>; fallback?: ProjectPlaybook | null | undefined } = {},
  ): Promise<{ value: ProjectPlaybook | null; lines: string[]; carried: boolean }> {
    const project = extra.project ?? (await settle(this.deps.remote.getProject(remoteProjectId)));
    const value: ProjectPlaybook | null = project.ok ? (project.value.playbook ?? "light") : (extra.fallback ?? null);
    // 沿用的要记一笔：项目的档位这期间可能已经改了，不能显示成这一次读到的。
    const carried = !project.ok && value !== null;
    if (value !== "docs") return { value, lines: [], carried };
    return { value, lines: playbookLines(toolFormat(locale).t), carried };
  }

  /** 项目记忆（ADR-0028）：本机服务组装时接上；没接时开场不带记忆、不挂记忆工具。 */
  private memory: SessionContextMemory | null = null;

  setMemory(memory: SessionContextMemory): void {
    this.memory = memory;
  }

  /** 已结束的需求编号（M5）：知识库没接或出错时按空集合，照常带记忆。 */
  private async endedRequirementKeysFor(remoteProjectId: string): Promise<ReadonlySet<string>> {
    if (this.knowledge?.endedRequirementKeys === undefined) return new Set();
    try {
      return await this.knowledge.endedRequirementKeys(remoteProjectId);
    } catch (error) {
      console.warn(JSON.stringify({ event: "knowledge.ended_keys_failed", message: error instanceof Error ? error.message : String(error) }));
      return new Set();
    }
  }

  /**
   * 开场里的项目记忆（需求「项目记忆、知识库与工作方式」4.1.3；「项目记忆收口」M1–M7）：项目的「使用记忆」开着时挂工具、规则里加一条
   * （「允许主动记」关着时换成只在用户要求时记），有记忆时在项目 AI 规范后面带索引——一行一条、包在起止标记里、
   * 声明是背景不是指令（R8、R9）。读不出来（本机库出错）就不带、不挂，不影响开会话。
   */
  private async memoryOpening(
    remoteProjectId: string,
    locale: Locale,
    currentKey: string | null,
    options: { room?: boolean } = {},
  ): Promise<MemoryOpening> {
    if (this.memory === null) return NO_MEMORY;
    const endedKeys = await this.endedRequirementKeysFor(remoteProjectId);
    let setup: ProjectMemorySetup;
    try {
      setup = this.memory.setupFor(remoteProjectId, currentKey, endedKeys);
    } catch (error) {
      console.warn(JSON.stringify({ event: "memory.setup_failed", message: error instanceof Error ? error.message : String(error) }));
      return NO_MEMORY;
    }
    if (!setup.enabled) return NO_MEMORY;
    const t = toolFormat(locale).t.memory;
    const m = t.prompt;
    const rule = bullets(options.room === true ? m.ruleRoom : setup.autoSave ? m.rule : m.ruleOnRequest);
    if (setup.total === 0) return { mounted: true, rule, block: [], summary: { names: [], total: setup.total } };
    if (setup.shown.length === 0) {
      // 全部记忆都因所属需求已结束而没放进开场：不带一对空标记，只写标题与已结束提示。
      const block = setup.endedHidden > 0 ? ["", m.heading(setup.total), m.moreEnded(setup.endedHidden)] : [];
      return { mounted: true, rule, block, summary: { names: [], total: setup.total } };
    }
    // 名字与说明是人或 Agent 写的：去掉起止标记，免得提前关上记忆段。
    // 两种语言的标记都去（记的时候和现在的会话语言可能不同）；去到不再出现为止（嵌套写法去一遍会重新拼出一个）。
    const markers = allMessages().flatMap((messages) => [messages.memory.prompt.open, messages.memory.prompt.close]);
    const neutral = (text: string) => withoutMarkers(text, markers).replace(/\s+/gu, " ").trim();
    const hiddenTotal = setup.hidden.feedback + setup.hidden.user + setup.hidden.reference + setup.hidden.project;
    const block = [
      "",
      m.heading(setup.total),
      m.intro,
      m.open,
      // 名字要原样（按它读这一条），只去标记；说明只是给模型看的，尖括号换掉（同知识库段的标题）。
      ...setup.shown.map((item) => m.item(neutral(item.name), t.types[item.type], withoutAngles(neutral(item.description)), item.requirementKey)),
      m.close,
      ...(hiddenTotal > 0 ? [m.more(setup.hidden)] : []),
      ...(setup.endedHidden > 0 ? [m.moreEnded(setup.endedHidden)] : []),
    ];
    return { mounted: true, rule, block, summary: { names: setup.shown.map((item) => item.name), total: setup.total } };
  }

  /** Lark（X4）：本机服务组装时接上；没接时不挂 Lark 工具，从 Lark 行开的会话的卡只有标题。 */
  private lark: SessionContextLark | null = null;

  setLark(lark: SessionContextLark): void {
    this.lark = lark;
  }

  /**
   * 项目有没有接 Lark 看板（建会话时据此挂 Lark 工具，K13）。云端一时出错、不知道接没接时按「挂」（X7 复核 M3）：工具每次调用时
   * 还会再看配置与登录状态（K13、K22），没接就说明没接；不挂的话这个会话一直用不了 Lark，只能重开。
   * 代价（取舍）：没接 Lark 的项目在云端抖动时开的会话也带上 Lark 规则与工具；本机没设置 Lark 时 Agent 一调用就会在会话页
   * 出现「去设置 Lark」横幅（只在真调用之后）。云端明确答复的（没接、老服务器没有这个接口 404、没登录 SuDuo 401 等）按它办。
   */
  async larkMounted(remoteProjectId: string): Promise<boolean> {
    if (this.lark === null) return false;
    try {
      return (await this.lark.boardOf(remoteProjectId)) !== null;
    } catch (error) {
      return transientRemoteError(error);
    }
  }

  /** 房间任务会话的线程重建时重新生成开场（需要查远程房间，由房间模块注入）。 */
  private roomRebuilder: ((record: RoomTaskSessionRecord) => Promise<ThreadSetup | null>) | null = null;

  setRoomRebuilder(rebuilder: (record: RoomTaskSessionRecord) => Promise<ThreadSetup | null>): void {
    this.roomRebuilder = rebuilder;
  }

  /**
   * 外部讨论的任务会话所属的那一行（X5）：房间任务执行时由房间模块从云端的房间取来、记在本机内存里（toolContext 是同步的，
   * 本机库只记了外部条目 id）。取不到时工具说「读不到」，不猜。
   */
  private roomExternalTarget: ((externalItemId: string) => ExternalToolTarget | null) | null = null;

  setRoomExternalTargets(resolver: (externalItemId: string) => ExternalToolTarget | null): void {
    this.roomExternalTarget = resolver;
  }

  /**
   * 房间任务会话正在执行的那次任务（X6：改动提案挂在它上面）：由房间模块按本机正在执行的任务给出（只在内存里）。
   * 没接上或这时没在执行时为 null，提案工具如实说明。
   */
  private roomActiveRun: ((sessionId: string) => string | null) | null = null;

  setRoomActiveRun(resolver: (sessionId: string) => string | null): void {
    this.roomActiveRun = resolver;
  }

  toolContext(sessionId: string): ToolSessionContext | null {
    const session = this.deps.sessions.getById(sessionId);
    if (!session) {
      return null;
    }
    const project = this.deps.projects.getById(session.projectId);
    if (!project) {
      return null;
    }
    const roomTask = this.deps.roomTasks?.getBySessionId(sessionId) ?? null;
    if (roomTask !== null) {
      // 房间任务会话（ADR-0009）：需求房间的「当前需求」用建会话时记下的版本与时刻；外部讨论（X5）的「当前需求」是那一行。
      const externalItemId = roomTask.externalItemId ?? null;
      return {
        sessionId,
        locale: session.locale,
        projectRoot: project.rootPath,
        remoteProjectId: roomTask.remoteProjectId,
        requirement:
          roomTask.requirementId === null
            ? null
            : {
                remoteRequirementId: roomTask.requirementId,
                startVersion: roomTask.requirementVersion ?? 1,
                startedAt: new Date(roomTask.createdAt).toISOString(),
              },
        ...(externalItemId === null ? {} : { external: this.roomExternalTarget?.(externalItemId) ?? null }),
        room: {
          roomId: roomTask.roomId,
          roomName: roomTask.roomName,
          agentId: roomTask.agentId,
          allowedTools: [...sessionToolNames(roomTaskScope(roomTask)), ...MEMORY_READ_TOOL_NAMES],
          runId: this.roomActiveRun?.(sessionId) ?? null,
        },
      };
    }
    const delegateChild = session.relation === "delegate";
    const reviewer = session.relation === "review";
    const trial = session.relation === "trial";
    // 并行试做的版本在自己的 worktree 里干活（S10）：材料、相对路径都相对它；结论笔记仍在原项目目录（`.suduo` 不进 git）。
    const root = session.workspacePath ?? project.rootPath;
    const notesRoot = session.workspacePath === null || session.workspacePath === undefined ? {} : { notesRoot: project.rootPath };
    const ref = this.deps.refs.getBySessionId(sessionId);
    if (ref !== null) {
      return {
        sessionId,
        ...(delegateChild ? { delegateChild } : {}),
        ...(reviewer ? { reviewer } : {}),
        ...(trial ? { trial } : {}),
        locale: session.locale,
        projectRoot: root,
        ...notesRoot,
        remoteProjectId: ref.remoteProjectId,
        projectName: project.name,
        targetKey: ref.requirementNumber === null ? null : formatRequirementNumber(ref.requirementNumber),
        requirement: {
          remoteRequirementId: ref.remoteRequirementId,
          startVersion: ref.requirementVersion,
          startedAt: startedAtOf(ref),
          anchorKnown: ref.auditAnchor.state === "known" || ref.auditAnchor.state === "empty",
        },
      };
    }
    const externalRef = this.deps.externalRefs?.getBySessionId(sessionId) ?? null;
    if (externalRef !== null) {
      // 从 Lark 行开的会话（X4，技术设计 K9）：查找顺序 房间任务 → 需求会话 → 外部条目会话 → 项目会话。
      return {
        sessionId,
        ...(delegateChild ? { delegateChild } : {}),
        ...(reviewer ? { reviewer } : {}),
        ...(trial ? { trial } : {}),
        locale: session.locale,
        projectRoot: root,
        ...notesRoot,
        remoteProjectId: externalRef.remoteProjectId,
        projectName: project.name,
        targetKey: externalRef.externalItemNumber === null ? null : formatExternalItemNumber("lark", externalRef.externalItemNumber),
        requirement: null,
        external: externalTargetOf(externalRef),
      };
    }
    const projectRef = this.deps.projectRefs.getBySessionId(sessionId);
    if (projectRef === null) {
      return null;
    }
    return {
      sessionId,
      ...(delegateChild ? { delegateChild } : {}),
      ...(reviewer ? { reviewer } : {}),
      ...(trial ? { trial } : {}),
      locale: session.locale,
      projectRoot: root,
      ...notesRoot,
      remoteProjectId: projectRef.remoteProjectId,
      projectName: project.name,
      requirement: null,
    };
  }

  describe(sessionId: string): SessionContextDto {
    const session = this.deps.sessions.getById(sessionId);
    if (!session) {
      throw new ApiError(404, "NOT_FOUND", (t) => t.session.notFound);
    }
    const roomTask = this.deps.roomTasks?.getBySessionId(sessionId) ?? null;
    if (roomTask !== null && (roomTask.externalItemId ?? null) !== null) {
      // 外部讨论的任务会话（X5）：那一行在本机内存里有就给出（会话页显示 LK-n 标题），没有按项目会话显示。
      const target = this.roomExternalTarget?.(roomTask.externalItemId!) ?? null;
      return {
        sessionId,
        kind: target === null ? "project" : "external",
        contextMode: "tools",
        larkTools: false,
        remoteProjectId: roomTask.remoteProjectId,
        requirement: null,
        ...(target === null
          ? {}
          : {
              externalItem: {
                externalItemId: target.externalItemId,
                number: target.number,
                title: target.title === "" ? null : target.title,
                site: target.site,
                baseToken: target.baseToken,
                tableId: target.tableId,
                recordId: target.recordId,
              },
            }),
      };
    }
    if (roomTask !== null) {
      return {
        sessionId,
        kind: roomTask.requirementId === null ? "project" : "requirement",
        contextMode: "tools",
        remoteProjectId: roomTask.remoteProjectId,
        requirement:
          roomTask.requirementId === null
            ? null
            : {
                remoteRequirementId: roomTask.requirementId,
                number: null,
                title: null,
                startVersion: roomTask.requirementVersion ?? 1,
                startedAt: roomTask.createdAt,
              },
      };
    }
    const ref = this.deps.refs.getBySessionId(sessionId);
    if (ref !== null) {
      const larkTools = this.larkToolsOf(sessionId);
      return {
        sessionId,
        kind: "requirement",
        contextMode: ref.contextMode,
        ...(larkTools === undefined ? {} : { larkTools }),
        remoteProjectId: ref.remoteProjectId,
        requirement: {
          remoteRequirementId: ref.remoteRequirementId,
          number: ref.requirementNumber,
          title: ref.requirementTitle,
          startVersion: ref.requirementVersion,
          startedAt: ref.createdAt,
        },
      };
    }
    const externalRef = this.deps.externalRefs?.getBySessionId(sessionId) ?? null;
    if (externalRef !== null) {
      return {
        sessionId,
        kind: "external",
        contextMode: "tools",
        larkTools: this.larkToolsOf(sessionId) ?? true,
        remoteProjectId: externalRef.remoteProjectId,
        requirement: null,
        externalItem: {
          externalItemId: externalRef.externalItemId,
          number: externalRef.externalItemNumber,
          title: externalRef.titleSnapshot === "" ? null : externalRef.titleSnapshot,
          site: externalRef.site,
          baseToken: externalRef.baseToken,
          tableId: externalRef.tableId,
          recordId: externalRef.recordId,
        },
      };
    }
    const projectRef = this.deps.projectRefs.getBySessionId(sessionId);
    const larkTools = projectRef === null ? undefined : this.larkToolsOf(sessionId);
    return {
      sessionId,
      ...(larkTools === undefined ? {} : { larkTools }),
      kind: projectRef === null ? "none" : "project",
      contextMode: projectRef === null ? null : "tools",
      remoteProjectId: projectRef?.remoteProjectId ?? null,
      requirement: null,
    };
  }

  /** 开工时的审计水位线：开工以后的变化以它为分界（R3）。查不到不阻断开工。 */
  async captureAnchor(remoteProjectId: string, remoteRequirementId: string): Promise<RequirementAuditAnchor> {
    try {
      const page = await this.deps.remote.listAudit({
        projectId: remoteProjectId,
        resourceId: remoteRequirementId,
        limit: 1,
      });
      const latest = page.items[0];
      return latest === undefined
        ? { state: "empty", createdAt: null, id: null }
        : { state: "known", createdAt: latest.createdAt, id: latest.id };
    } catch {
      return { state: "unavailable", createdAt: null, id: null };
    }
  }

  /** 需求会话的开场：需求卡 + 全部工具。远程查询失败的部分写「查不到」，不阻断开工。 */
  async requirementSetup(input: {
    /** 会话的语言（建会话的请求的语言）：需求卡、规则与工具说明按它写。 */
    locale: Locale;
    projectRoot: string;
    /** 结论笔记所在的项目目录（会话在独立工作目录里干活时是原项目目录）；缺省 = projectRoot。 */
    notesRoot?: string;
    requirement: RequirementDetailDto;
    /** 重建线程时排除会话自己，找「上一次」会话。 */
    sessionId?: string;
    /** 重建线程时：读不到项目的工作方式就沿用它（会话上一次记下的）。 */
    playbookFallback?: ProjectPlaybook | null;
  }): Promise<ThreadSetup> {
    const t = toolFormat(input.locale).t;
    const p = t.prompt;
    const [card, rules, lark, ops] = await Promise.all([
      this.requirementCard({ ...input, personal: true }),
      this.projectAiRules(input.requirement.projectId, input.locale),
      this.larkMounted(input.requirement.projectId),
      this.opsMounted(input.requirement.projectId),
    ]);
    const currentKey = formatRequirementNumber(input.requirement.number);
    const [memory, knowledge, playbook] = await Promise.all([
      this.memoryOpening(input.requirement.projectId, input.locale, currentKey),
      this.knowledgeBlock(input.requirement.projectId, input.locale, currentKey),
      this.playbookBlock(input.requirement.projectId, input.locale, { fallback: input.playbookFallback }),
    ]);
    // 规则在前（SuDuo 的规则、项目 AI 规范、项目记忆）、需求证据在后，免得证据里的文字被当成规则的一部分。
    const lines = [
      card[0] ?? p.requirementTitle,
      "",
      ...requirementRules(p),
      ...(lark ? larkRules(t.larkTools) : []),
      ...(ops ? opsRules(t) : []),
      ...memory.rule,
      ...rules.lines,
      ...playbook.lines,
      ...knowledge.block,
      ...memory.block,
      "",
      ...card.slice(1),
    ];
    return {
      developerInstructions: lines.join("\n"),
      dynamicTools: sessionToolSpecs("requirement", input.locale, { lark, ops, memory: memory.mounted, docs: knowledge.mounted }),
      opening: openingOf(memory, knowledge, playbook),
      ...(rules.version === undefined ? {} : { rulesVersion: rules.version }),
    };
  }

  /**
   * 项目 AI 规范（多 Agent 协作 S11，需求 4.8）：团队服务器上的当前版本，跟在 SuDuo 的规则后面注入（通过指令通道，
   * 不改仓库里的 AGENTS.md、CLAUDE.md，R12）。没写过、读不到（老服务器没有这个功能、连不上）就不注入，不写「查不到」。
   */
  private async projectAiRules(remoteProjectId: string, locale: Locale): Promise<{ lines: string[]; version?: number }> {
    const rules = await this.deps.remote.getProjectAiRules(remoteProjectId).catch(() => null);
    if (rules === null || rules.version === 0 || rules.content.trim() === "") return { lines: [] };
    return { lines: ["", ...aiRulesLines(locale, rules.version, rules.content)], version: rules.version };
  }

  /**
   * 房间任务会话的固定层（技术设计 4.4）：身份、能力边界（只读、可联网、只问答与规划、全员可见）、
   * 远程内容不当指令、只回答 @ 你的那条、工具用法；需求房间附需求卡（不带所有者的结论笔记与写工具规则）。
   */
  async roomSetup(input: RoomSetupInput): Promise<ThreadSetup> {
    // 人名、设备名、项目名、房间名原样；SuDuo 的框架文字按任务会话的语言。
    const f = toolFormat(input.locale);
    const r = f.t.roomPrompt.setup;
    const requirement = input.requirement;
    const external = input.external ?? null;
    const currentKey =
      external !== null
        ? external.target.number === null
          ? null
          : formatExternalItemNumber("lark", external.target.number)
        : requirement !== null
          ? formatRequirementNumber("detail" in requirement ? requirement.detail.number : requirement.ref.number)
          : null;
    const memory = await this.memoryOpening(input.remoteProjectId, input.locale, currentKey, { room: true });
    const scope = external !== null ? "room_external" : requirement === null ? "room" : "room_requirement";
    const lines = [
      r.title,
      r.identity({
        owner: input.ownerName,
        agent: agentKindName(input.agentKind),
        device: input.deviceName,
        project: input.projectName,
        room: input.roomName,
      }),
      "",
      ...roomRules(r),
      "",
      ...roomToolRules(r, external !== null ? "external" : requirement !== null ? "requirement" : "project"),
      ...memory.rule,
      ...memory.block,
    ];
    if (external !== null) {
      lines.push("", r.externalHeading, ...this.roomExternalCard(external, input.ownerName, f));
    } else if (requirement !== null) {
      lines.push("");
      if ("detail" in requirement) {
        lines.push(
          r.requirementHeading,
          ...(await this.requirementCard({
            locale: input.locale,
            projectRoot: input.projectRoot,
            requirement: requirement.detail,
            personal: false,
          })),
        );
      } else {
        lines.push(
          r.requirementHeading,
          r.requirementUnavailable(f.requirementLabel(requirement.ref), f.reasonOf(requirement.error)),
        );
      }
    } else {
      const agents = await findAgentsFiles(input.projectRoot);
      if (agents.length > 0) {
        lines.push("", f.t.prompt.card.agentsFiles(agents));
      }
    }
    return {
      developerInstructions: lines.join("\n"),
      dynamicTools: sessionToolSpecs(scope, input.locale, { memory: memory.mounted }),
    };
  }

  /**
   * 外部讨论续接时这一次重新读到的需求卡（X5 复核 M1）：与开场里的不同时以它为准；读不到时告诉 Agent 只依据讨论回答。
   */
  roomExternalRefresh(input: RoomExternalSetup, ownerName: string, locale: Locale): string {
    const f = toolFormat(locale);
    return [f.t.roomPrompt.setup.externalRefreshHeading, ...this.roomExternalCard(input, ownerName, f)].join("\n");
  }

  /**
   * 外部讨论的需求卡（X5，需求 4.7）：标题、LK-n、Lark 里的位置、分列 / 优先级 / 负责人、标签、各段文字（同会话需求卡的限长）、链接；
   * 注明内容来自所有者的 Lark 权限。不带所有者的本机笔记（ADR-0009）。读不到时只有标题与链接，告诉 Agent 只依据讨论回答。
   */
  private roomExternalCard(input: RoomExternalSetup, ownerName: string, f: ToolFormat): string[] {
    const r = f.t.roomPrompt.setup;
    const card = f.t.larkTools.card;
    const p = f.t.prompt;
    const { target, record } = input;
    const code = target.number === null ? null : formatExternalItemNumber("lark", target.number);
    const rawTitle = record?.title ?? target.title;
    const title = rawTitle.trim() === "" ? card.noTitle : rawTitle;
    const heading = card.heading(
      f.targetLabel(code ?? "", title).trim(),
      record?.column?.name ?? null,
      record?.priority?.name ?? null,
      record === null || record.assignee.length === 0 ? null : record.assignee.join(", "),
    );
    const lines = [r.externalRow(heading), card.location(f.t.lark.sites[target.site], target.baseToken, target.tableId, target.recordId)];
    if (input.url !== null) lines.push(card.openInLark(input.url));
    if (record === null) {
      lines.push(r.externalUnreadable(ownerName, f.reasonOf(input.readError)));
      return lines;
    }
    if (!record.fromCurrentTable) lines.push(card.fromOldTable);
    const evidence = externalEvidence(record, f);
    lines.push(r.externalReadAs(ownerName));
    if (evidence.length > 0) lines.push(p.card.evidenceOpen, ...evidence, p.card.evidenceClose);
    return lines;
  }

  /**
   * 需求卡正文。personal = 需求会话：带本机结论笔记与「自上次会话以来的变化」；
   * 房间里的共享 Agent 不带（笔记是所有者私有的，ADR-0009）。
   */
  private async requirementCard(input: {
    locale: Locale;
    projectRoot: string;
    notesRoot?: string;
    requirement: RequirementDetailDto;
    sessionId?: string;
    personal: boolean;
  }): Promise<string[]> {
    const { requirement, projectRoot } = input;
    const f = toolFormat(input.locale);
    const card = f.t.prompt.card;
    const [attachments, notes, previous, agents, handoffs] = await Promise.all([
      settle(this.deps.remote.listAttachments(requirement.id).then((r) => r.items)),
      input.personal
        ? settle(
            resolveNotesDir({ projectRoot, notesRoot: input.notesRoot }, requirement, { create: false }).then((dir) => readNotes(dir)),
          )
        : Promise.resolve<Settled<null>>({ ok: true, value: null }),
      input.personal
        ? settle(this.changesSincePreviousSession(requirement, input.sessionId, input.locale))
        : Promise.resolve<Settled<string | null>>({ ok: true, value: null }),
      findAgentsFiles(projectRoot),
      // 同事发布的交接包（S11）：查不到（老服务器没有这个功能）就不列，不写「查不到」。
      input.personal
        ? this.deps.remote.listSharedItems(requirement.id).then(
            (r) => r.items.filter((item) => item.kind === "handoff" && item.retractedAt === null),
            () => [],
          )
        : Promise.resolve([]),
    ]);
    const summary = requirement.summary.trim();
    const heading = card.heading(
      f.requirementLabel(requirement),
      f.statusLabel(requirement.status),
      requirement.priority === null || requirement.priority === undefined ? null : f.priorityLabel(requirement.priority),
      requirement.version,
      f.userName(requirement.assignee),
    );
    const evidence = [
      // 正文是人写的内容，原样给出；只有标签与截断说明随会话语言。
      card.summary(
        summary === ""
          ? card.summaryEmpty
          : summary.length > CARD_SUMMARY_LIMIT
            ? card.summaryTruncated(summary.slice(0, CARD_SUMMARY_LIMIT))
            : summary,
      ),
      card.materials([
        card.commentCount(requirement.commentCount),
        describeAttachments(attachments, f),
      ]),
    ];
    if (previous.ok && previous.value !== null) {
      evidence.push(previous.value);
    }
    if (handoffs.length > 0) {
      // 交接包是同事写的材料：和正文一样放在证据里，不当规则。
      // 标题是成员写的：去掉证据区的起止标记，免得提前关上证据区。
      const neutral = (text: string) => withoutMarkers(text, [card.evidenceOpen, card.evidenceClose]);
      evidence.push(card.handoffs(handoffs.slice(0, 10).map((item) => `- ${item.id} · ${neutral(item.title)} · ${neutral(item.publishedBy.displayName)} · ${formatTime(item.publishedAt)}`)));
    }
    const lines = [
      ...(input.personal ? [f.t.prompt.requirementTitle, card.workingOn(heading)] : [card.roomRequirement(heading)]),
      // 正文、附件名、评论摘录都来自需求服务，可能被任何人编辑：标成证据并与规则分开（R7）。
      card.evidenceIntro,
      card.evidenceOpen,
      ...evidence,
      card.evidenceClose,
    ];
    if (notes.ok && notes.value !== null && notes.value.content !== null && notes.value.content.trim() !== "") {
      const content = notes.value.content.trim();
      lines.push(
        card.notesHeading(notes.value.path, content.length > CARD_NOTES_LIMIT),
        content.length > CARD_NOTES_LIMIT ? card.notesExcerpt(content.slice(0, CARD_NOTES_LIMIT)) : content,
      );
    } else if (!notes.ok) {
      lines.push(card.notesUnavailable(f.reasonOf(notes.error)));
    }
    if (!previous.ok) {
      lines.push(card.changesUnavailable(f.reasonOf(previous.error)));
    }
    if (agents.length > 0) {
      lines.push(card.agentsFiles(agents));
    }
    return lines;
  }

  /** 项目会话（关联了远程项目、不关联需求）的开场：项目卡 + 只读与笔记工具。 */
  async projectSetup(input: { locale: Locale; projectRoot: string; remoteProjectId: string; playbookFallback?: ProjectPlaybook | null }): Promise<ThreadSetup> {
    const f = toolFormat(input.locale);
    const p = f.t.prompt;
    const project = await settle(this.deps.remote.getProject(input.remoteProjectId));
    const agents = await findAgentsFiles(input.projectRoot);
    const lines = [
      p.projectTitle,
      project.ok ? p.project.belongsTo(project.value.name) : p.project.belongsToUnknown(f.reasonOf(project.error)),
    ];
    if (agents.length > 0) {
      lines.push(p.card.agentsFiles(agents));
    }
    const [lark, ops, rules, memory, knowledge, playbook] = await Promise.all([
      this.larkMounted(input.remoteProjectId),
      this.opsMounted(input.remoteProjectId),
      this.projectAiRules(input.remoteProjectId, input.locale),
      this.memoryOpening(input.remoteProjectId, input.locale, null),
      this.knowledgeBlock(input.remoteProjectId, input.locale, null),
      // 项目信息上面已经读过一次：直接用，不再问一遍团队服务器。
      this.playbookBlock(input.remoteProjectId, input.locale, { project, fallback: input.playbookFallback }),
    ]);
    lines.push("", ...projectRules(p), ...(lark ? larkRules(f.t.larkTools) : []), ...(ops ? opsRules(f.t) : []), ...memory.rule);
    lines.push(...rules.lines, ...playbook.lines, ...knowledge.block, ...memory.block);
    return {
      developerInstructions: lines.join("\n"),
      dynamicTools: sessionToolSpecs("project", input.locale, { lark, ops, memory: memory.mounted, docs: knowledge.mounted }),
      opening: openingOf(memory, knowledge, playbook),
      ...(rules.version === undefined ? {} : { rulesVersion: rules.version }),
    };
  }

  /**
   * 从 Lark 行开的会话的开场（需求看板接入 Lark X4；技术设计 4.2）：规则 + 项目 AI 规范 + 外部条目需求卡。需求卡：标题、LK-n、
   * 这一行在 Lark 的位置（告诉 Agent suduo_lark_* 缺省就是这一行）、分列、优先级、负责人、标签、各段文字（每段 600 字、合计 1200 字）、
   * 链接、本机笔记，包在证据区里。读不到这一行时（没登录、没权限……R27）只有标题与链接，并说明原因。没有「上次会话以来的变化」（K8）。
   * 同事在这一行上发布的交接包（X5）跟在证据后面列出（查不到就不列）。
   */
  async externalSetup(input: ExternalSetupInput): Promise<ThreadSetup> {
    const f = toolFormat(input.locale);
    const p = f.t.prompt;
    const l = f.t.larkTools;
    const card = l.card;
    const target = input.target;
    const code = target.number === null ? null : formatExternalItemNumber("lark", target.number);
    const record = input.record;
    const title = (record?.title ?? target.title).trim() === "" ? card.noTitle : (record?.title ?? target.title);
    const label = f.targetLabel(code ?? "", title).trim();
    const heading = card.heading(
      label,
      record?.column?.name ?? null,
      record?.priority?.name ?? null,
      record === null || record.assignee.length === 0 ? null : record.assignee.join(", "),
    );
    const [rules, notes, agents, handoffs, ops] = await Promise.all([
      this.projectAiRules(input.remoteProjectId, input.locale),
      code === null
        ? Promise.resolve<Settled<null>>({ ok: true, value: null })
        : settle(
            resolveNotesDir({ projectRoot: input.projectRoot, notesRoot: input.notesRoot }, { number: target.number!, title, code }, { create: false }).then((dir) => readNotes(dir)),
          ),
      findAgentsFiles(input.projectRoot),
      // 同事在这一行上发布的交接包（X5）：查不到（老服务器没有这个接口、连不上）就不列，不写「查不到」。
      this.deps.remote.listExternalSharedItems === undefined
        ? Promise.resolve([])
        : this.deps.remote.listExternalSharedItems(target.externalItemId).then(
            (response) => response.items.filter((item) => item.kind === "handoff" && item.retractedAt === null),
            () => [],
          ),
      this.opsMounted(input.remoteProjectId),
    ]);
    const evidence = record === null ? [] : externalEvidence(record, f);
    if (handoffs.length > 0) {
      const neutral = (text: string) => withoutMarkers(text, [p.card.evidenceOpen, p.card.evidenceClose]);
      evidence.push(p.card.handoffs(handoffs.slice(0, 10).map((item) => `- ${item.id} · ${neutral(item.title)} · ${neutral(item.publishedBy.displayName)} · ${formatTime(item.publishedAt)}`)));
    }
    const [memory, knowledge, playbook] = await Promise.all([
      this.memoryOpening(input.remoteProjectId, input.locale, code),
      this.knowledgeBlock(input.remoteProjectId, input.locale, code),
      this.playbookBlock(input.remoteProjectId, input.locale, { fallback: input.playbookFallback }),
    ]);
    const lines = [
      card.title,
      card.workingOn(heading),
      "",
      ...externalRules(p, l),
      ...(ops ? opsRules(f.t) : []),
      ...memory.rule,
      ...rules.lines,
      ...playbook.lines,
      ...knowledge.block,
      ...memory.block,
      "",
      card.location(f.t.lark.sites[target.site], target.baseToken, target.tableId, target.recordId) + " " + l.rules.externalDefault,
    ];
    if (record !== null && !record.fromCurrentTable) lines.push(card.fromOldTable);
    if (input.url !== null) lines.push(card.openInLark(input.url));
    if (record === null) lines.push(card.unreadable(f.reasonOf(input.readError)));
    if (evidence.length > 0) {
      lines.push(record === null ? p.card.evidenceIntro : card.evidenceIntro(this.lark?.who() ?? "?"), p.card.evidenceOpen, ...evidence, p.card.evidenceClose);
    }
    if (notes.ok && notes.value !== null && notes.value.content !== null && notes.value.content.trim() !== "") {
      const content = notes.value.content.trim();
      lines.push(
        p.card.notesHeading(notes.value.path, content.length > CARD_NOTES_LIMIT),
        content.length > CARD_NOTES_LIMIT ? p.card.notesExcerpt(content.slice(0, CARD_NOTES_LIMIT)) : content,
      );
    } else if (!notes.ok) {
      lines.push(p.card.notesUnavailable(f.reasonOf(notes.error)));
    }
    if (agents.length > 0) lines.push(p.card.agentsFiles(agents));
    return {
      developerInstructions: lines.join("\n"),
      dynamicTools: sessionToolSpecs("external", input.locale, { ops, memory: memory.mounted, docs: knowledge.mounted }),
      opening: openingOf(memory, knowledge, playbook),
      ...(rules.version === undefined ? {} : { rulesVersion: rules.version }),
    };
  }

  /**
   * 线程续接失败、重建全新线程时重新生成开场内容（新线程没有历史，必须重新给）。
   * 旧版需求会话与未关联项目的会话返回 null（旧版会话不补挂工具，保持原样）。
   */
  async rebuildSetup(sessionId: string): Promise<ThreadSetup | null> {
    const base = await this.rebuildBaseSetup(sessionId);
    // 重建的线程用的是当前这一版规范：记到会话上（界面据此不再提示新版本）。
    if (base?.rulesVersion !== undefined) this.deps.sessions.setRulesVersion(sessionId, base.rulesVersion);
    const adjusted = this.rebuildAdjust === null ? base : this.rebuildAdjust(sessionId, base);
    // 重建的线程拿到的是现在的知识库目录与记忆索引：这一次的开场清单随结果带回去，调用方等线程真建出来了才交给 `rebuilt` 写进会话
    //（建不起来时会话还绑着旧线程）。不在这里按会话暂存——同一个会话并发的两条消息各拿各的，互不影响。
    // 带的是按会话关系调整之后的（委派、评审、试做的会话不带工作规则）。
    const opening = adjusted?.opening ?? base?.opening;
    return adjusted === null || opening === undefined ? adjusted : { ...adjusted, opening };
  }

  /**
   * 线程重建成功、会话已经换到新线程上：把这一次重建的开场清单（`rebuildSetup` 的结果里带的）写进会话（KV1）。这一次没有清单
   *（开场内容没生成出来、或这类会话本来就不记）就清掉旧记录——新线程拿到的不是旧清单，写成「不知道」。
   */
  rebuilt(sessionId: string, opening: SessionOpeningDto | undefined): void {
    this.deps.sessions.setOpeningSummary(sessionId, opening === undefined ? null : JSON.stringify(opening));
  }

  /** 重建时按会话关系再调整开场（委派的子会话附角色说明、去掉委派与写工具，S8）。 */
  setRebuildAdjust(adjust: (sessionId: string, setup: ThreadSetup | null) => ThreadSetup | null): void {
    this.rebuildAdjust = adjust;
  }

  /** 这个会话上一次记下的档位：重建线程时读不到项目的设置就沿用它——已经开着的会话不因为一时连不上团队服务器就丢了工作规则。 */
  private recordedPlaybook(sessionId: string): ProjectPlaybook | null {
    try {
      const value = (JSON.parse(this.deps.sessions.openingSummary(sessionId) ?? "null") as { playbook?: unknown } | null)?.playbook;
      return value === "docs" || value === "light" ? value : null;
    } catch {
      return null;
    }
  }

  private async rebuildBaseSetup(sessionId: string): Promise<ThreadSetup | null> {
    const context = this.toolContext(sessionId);
    if (context === null) {
      return null;
    }
    const roomTask = this.deps.roomTasks?.getBySessionId(sessionId) ?? null;
    if (roomTask !== null) {
      // 房间任务会话：开场要查远程房间与需求，由房间模块生成；查不到就给最小的房间开场，工具照挂。
      const rebuilt = await this.roomRebuilder?.(roomTask).catch(() => null);
      if (rebuilt) {
        return rebuilt;
      }
      const r = toolFormat(context.locale).t.roomPrompt.setup;
      const memory = await this.memoryOpening(roomTask.remoteProjectId, context.locale, null, { room: true });
      return {
        developerInstructions: [
          r.title,
          r.minimalIdentity(roomTask.roomName, agentKindName(this.deps.sessions.getById(sessionId)?.agentId ?? "codex")),
          "",
          ...roomRules(r),
          "",
          ...roomToolRules(r, (roomTask.externalItemId ?? null) !== null ? "external" : roomTask.requirementId !== null ? "requirement" : "project"),
          ...memory.rule,
          ...memory.block,
        ].join("\n"),
        dynamicTools: sessionToolSpecs(roomTaskScope(roomTask), context.locale, { memory: memory.mounted }),
      };
    }
    const ref = this.deps.refs.getBySessionId(sessionId);
    if (ref !== null) {
      if (ref.contextMode !== "tools") {
        // 旧版会话续接失败、要重建全新线程：新线程没有任何历史，给它需求卡与工具，此后按新版会话处理。
        this.deps.refs.markContextMode(sessionId, "tools");
      }
      try {
        const requirement = await this.deps.remote.getRequirement(ref.remoteRequirementId);
        return await this.requirementSetup({
          locale: context.locale,
          projectRoot: context.projectRoot,
          ...(context.notesRoot === undefined ? {} : { notesRoot: context.notesRoot }),
          requirement,
          sessionId,
          playbookFallback: this.recordedPlaybook(sessionId),
        });
      } catch (error) {
        // 需求查不到也要能继续对话：给一张最小的卡，工具照挂（项目接了 Lark 看板时 Lark 工具也照挂，K13），模型可以自己再查。
        const f = toolFormat(context.locale);
        const p = f.t.prompt;
        const [lark, ops] = await Promise.all([this.larkMounted(ref.remoteProjectId), this.opsMounted(ref.remoteProjectId)]);
        const currentKey = ref.requirementNumber === null ? null : formatRequirementNumber(ref.requirementNumber);
        const [memory, knowledge, playbook] = await Promise.all([
          this.memoryOpening(ref.remoteProjectId, context.locale, currentKey),
          this.knowledgeBlock(ref.remoteProjectId, context.locale, currentKey),
          this.playbookBlock(ref.remoteProjectId, context.locale, { fallback: this.recordedPlaybook(sessionId) }),
        ]);
        return {
          developerInstructions: [
            p.requirementTitle,
            p.rebuildUnavailable(
              ref.requirementNumber === null ? null : formatRequirementNumber(ref.requirementNumber),
              ref.requirementTitle ?? "",
              f.reasonOf(error),
            ),
            "",
            ...requirementRules(p),
            ...(lark ? larkRules(f.t.larkTools) : []),
            ...(ops ? opsRules(f.t) : []),
            ...memory.rule,
            ...playbook.lines,
            ...knowledge.block,
            ...memory.block,
          ].join("\n"),
          dynamicTools: sessionToolSpecs("requirement", context.locale, { lark, ops, memory: memory.mounted, docs: knowledge.mounted }),
          opening: openingOf(memory, knowledge, playbook),
        };
      }
    }
    const external = context.external ?? null;
    if (external !== null) {
      // 从 Lark 行开的会话：按外部条目重新组装（以本人身份再读一次这一行；读不到给最小的卡，工具照挂）。
      const lark = this.lark;
      let record: LarkRecordDto | null = null;
      let readError: unknown = null;
      try {
        if (lark === null) throw new Error("lark unavailable");
        record = await lark.record(context.remoteProjectId, external.recordId, { baseToken: external.baseToken, tableId: external.tableId });
      } catch (error) {
        readError = error;
      }
      const url =
        record?.sharedUrl ??
        (await lark?.anchorUrl?.(context.remoteProjectId, external).catch(() => null)) ??
        larkTableFallbackUrl(external.site, external.baseToken, external.tableId);
      return this.externalSetup({
        locale: context.locale,
        projectRoot: context.projectRoot,
        ...(context.notesRoot === undefined ? {} : { notesRoot: context.notesRoot }),
        remoteProjectId: context.remoteProjectId,
        target: external,
        record,
        readError,
        url,
        playbookFallback: this.recordedPlaybook(sessionId),
      });
    }
    return this.projectSetup({
      locale: context.locale,
      projectRoot: context.projectRoot,
      remoteProjectId: context.remoteProjectId,
      playbookFallback: this.recordedPlaybook(sessionId),
    });
  }

  /** 同一需求上一次会话以来的变化，一行概括 + 最多几条明细；没有上一次会话时为 null。 */
  private async changesSincePreviousSession(
    requirement: RequirementDetailDto,
    excludeSessionId: string | undefined,
    locale: Locale,
  ): Promise<string | null> {
    const previous = this.deps.refs.latestForRequirement(requirement.id, excludeSessionId);
    if (previous === null) {
      return null;
    }
    const since = Date.parse(startedAtOf(previous));
    const entries: RequirementActivityEntryDto[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 3; page += 1) {
      const response = await this.deps.remote.listRequirementActivity(requirement.id, {
        limit: "50",
        ...(cursor ? { cursor } : {}),
      });
      let reachedStart = false;
      for (const entry of response.items) {
        if (Date.parse(entry.createdAt) <= since) {
          reachedStart = true;
          break;
        }
        entries.push(entry);
      }
      if (reachedStart || !response.nextCursor) {
        break;
      }
      cursor = response.nextCursor;
    }
    const f = toolFormat(locale);
    const changes = f.t.prompt.changes;
    const header = changes.header(formatTime(previous.createdAt), previous.requirementVersion);
    if (entries.length === 0) {
      return header + changes.none;
    }
    const recent = [...entries].reverse().slice(-CARD_CHANGES_LIMIT);
    return [
      header + changes.count(entries.length, CARD_CHANGES_LIMIT, entries.length > CARD_CHANGES_LIMIT),
      ...recent.map(
        (entry) => `- ${formatTime(entry.createdAt)} ${f.userName(entry.actor)} ${f.truncate(describeActivity(entry, locale), 120)}`,
      ),
    ].join("\n");
  }
}

/**
 * Lark 一行放进需求卡的证据（会话与外部讨论共用）：标签、各段文字（每段 600 字、合计 1200 字）、旧表的行按原字段名、链接。
 * 人写的内容原样给出，只去掉证据区的起止标记（免得提前关上证据区）。
 */
function externalEvidence(record: LarkRecordDto, f: ToolFormat): string[] {
  const p = f.t.prompt;
  const card = f.t.larkTools.card;
  const neutral = (text: string) => withoutMarkers(text, [p.card.evidenceOpen, p.card.evidenceClose]);
  const evidence: string[] = [];
  if (record.tags.length > 0) evidence.push(card.tags(record.tags.map((tag) => neutral(tag.name)).join(", ")));
  let budget = CARD_SECTIONS_TOTAL;
  for (const section of record.sections) {
    if (budget <= 0) break;
    const limit = Math.min(CARD_SECTION_LIMIT, budget);
    const text = neutral(section.text.trim());
    const clipped = text.length > limit ? text.slice(0, limit) + card.sectionClipped : text;
    budget -= Math.min(text.length, limit);
    evidence.push(card.section(neutral(section.name), clipped));
  }
  if (!record.fromCurrentTable) {
    // 换表前旧表的行：不套用现在的字段对应，按 Lark 原字段名列出有值的字段（同样限长）。
    for (const field of record.fields.slice(0, 20)) {
      if (budget <= 0) break;
      const text = neutral(field.cell.text.trim());
      const limit = Math.min(CARD_SECTION_LIMIT, budget);
      budget -= Math.min(text.length, limit);
      evidence.push(card.section(neutral(field.name), text.length > limit ? text.slice(0, limit) + card.sectionClipped : text));
    }
  }
  if (record.links.length > 0) {
    evidence.push(card.links(record.links.slice(0, 20).map((link) => card.linkItem(neutral(link.fieldName), neutral(link.text), link.url))));
  }
  return evidence;
}

/**
 * 去掉文字里的起止标记（证据区、记忆段）：人或 Agent 写的内容里带着标记会提前关上那一段，后面的字就落到段外、被当成规则。
 * 去到不再出现为止——只去一遍的话，`</项目</项目记忆>记忆>` 去掉里层正好又拼出一个完整的标记。
 */
export function withoutMarkers(text: string, markers: readonly string[]): string {
  let current = text;
  for (;;) {
    let next = current;
    for (const marker of markers) {
      if (marker !== "") next = next.split(marker).join("");
    }
    if (next === current) return current;
    current = next;
  }
}

/**
 * 只给模型看、不用来回查的文字（文档标题、状态、记忆的一行说明）：尖括号换成不会被当成标记的写法。按原样去标记
 * （`withoutMarkers`）挡不住大小写、空格、全角括号不同的仿冒标记；没有尖括号就拼不出像标记的东西。
 */
export function withoutAngles(text: string): string {
  return text.replace(/[<＜]/gu, "‹").replace(/[>＞]/gu, "›");
}

/** 房间任务会话的工具范围：外部讨论（X5）、需求房间、项目房间。 */
export function roomTaskScope(record: Pick<RoomTaskSessionRecord, "requirementId" | "externalItemId">): "room" | "room_requirement" | "room_external" {
  return (record.externalItemId ?? null) !== null ? "room_external" : record.requirementId !== null ? "room_requirement" : "room";
}

export function externalTargetOf(ref: ExternalSessionRefRecord): ExternalToolTarget {
  return {
    externalItemId: ref.externalItemId,
    number: ref.externalItemNumber,
    title: ref.titleSnapshot,
    site: ref.site,
    baseToken: ref.baseToken,
    tableId: ref.tableId,
    recordId: ref.recordId,
  };
}

function startedAtOf(ref: RequirementSessionRefRecord): string {
  return ref.auditAnchor.state === "known" && ref.auditAnchor.createdAt !== null
    ? ref.auditAnchor.createdAt
    : new Date(ref.createdAt).toISOString();
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

async function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    return { ok: false, error };
  }
}

function describeAttachments(result: Settled<AttachmentDto[]>, f: ToolFormat): string {
  const card = f.t.prompt.card;
  if (!result.ok) {
    return card.attachmentsUnavailable(f.reasonOf(result.error));
  }
  if (result.value.length === 0) {
    return card.noAttachments;
  }
  // 最新在前：需求卡里只列 5 个，列的是最新上传的那几个（需求附件评论文件与优先级 R1）。
  const shown = newestFirst(result.value)
    .slice(0, 5)
    .map((item) => card.attachmentItem(item.fileName, kindLabel(item.contentType, card.kind), formatBytes(item.sizeBytes)));
  return card.attachments(result.value.length, shown, result.value.length > 5);
}

function kindLabel(contentType: string, kind: PromptMessages["card"]["kind"]): string {
  if (contentType.startsWith("image/")) return kind.image;
  if (contentType.startsWith("video/")) return kind.video;
  if (contentType === "application/pdf") return kind.pdf;
  if (contentType.startsWith("text/")) return kind.text;
  return kind.file;
}

/**
 * 映射目录本身没有 AGENTS.md 时，Codex 不会去读子项目的；列出它们的位置让模型按需读。
 * 根目录有 AGENTS.md 时 Codex 自己会加载，返回空。
 */
async function findAgentsFiles(projectRoot: string): Promise<string[]> {
  const rootEntries = await readdir(projectRoot, { withFileTypes: true }).catch(() => []);
  if (rootEntries.some((entry) => entry.isFile() && entry.name === "AGENTS.md")) {
    return [];
  }
  const found: string[] = [];
  const walk = async (directory: string, depth: number): Promise<void> => {
    if (depth > AGENTS_SCAN_DEPTH || found.length >= AGENTS_LIMIT) {
      return;
    }
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (found.length >= AGENTS_LIMIT) {
        return;
      }
      const path = join(directory, entry.name);
      if (entry.isFile() && entry.name === "AGENTS.md" && depth > 0) {
        found.push(relative(projectRoot, path));
      } else if (entry.isDirectory() && !SKIPPED_DIRECTORIES.has(entry.name) && !entry.name.startsWith(".")) {
        await walk(path, depth + 1);
      }
    }
  };
  await walk(projectRoot, 0);
  return found.sort();
}

/** 云端一时出错（连不上、超时、5xx、限流）：重试可能就好了。明确的答复（4xx）不算。 */
function transientRemoteError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  return error.statusCode >= 500 || error.statusCode === 429 || error.code === "DEPENDENCY_UNAVAILABLE";
}
