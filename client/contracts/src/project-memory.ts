/**
 * 项目记忆（ADR-0028；需求「项目记忆、知识库与工作方式」K1）：本项目里以后的会话也用得上的事，一条一件事。
 * 只存本机（数据目录里的库）、按远程项目分，不进 git、不上团队服务器。会话里的 Agent 经四个工具读写，
 * 人在项目设置「记忆」里看、改、删、恢复。
 */

/** 读记忆的工具：需求会话、项目会话、从 Lark 行开的会话，及它们的委派子会话、评审会话、并行试做的版本（R7）。 */
export const SUDUO_MEMORY_READ_TOOL_NAMES = ["suduo_memory_list", "suduo_memory_read"] as const;

/**
 * 改记忆的工具（记一条、删一条）：只有主线会话挂（R7）。这里的「写」只动本机的记忆，不是 ADR-0020 意义上的对外写：
 * 不确认、直接执行（R2），覆盖与删除都留着旧内容（R3）。
 */
export const SUDUO_MEMORY_WRITE_TOOL_NAMES = ["suduo_memory_save", "suduo_memory_delete"] as const;

export const SUDUO_MEMORY_TOOL_NAMES = [...SUDUO_MEMORY_READ_TOOL_NAMES, ...SUDUO_MEMORY_WRITE_TOOL_NAMES] as const;

export type SuDuoMemoryToolName = (typeof SUDUO_MEMORY_TOOL_NAMES)[number];

export function isSuDuoMemoryToolName(value: string): value is SuDuoMemoryToolName {
  return (SUDUO_MEMORY_TOOL_NAMES as readonly string[]).includes(value);
}

export function isSuDuoMemoryWriteToolName(value: string): boolean {
  return (SUDUO_MEMORY_WRITE_TOOL_NAMES as readonly string[]).includes(value);
}

/**
 * 类型：user 关于我（成员的角色与偏好）、feedback 做法（被纠正过或确认过的做法，带原因）、
 * project 项目情况（进行中的事、约束、决定）、reference 资料指引（外部资源在哪）。
 */
export const PROJECT_MEMORY_TYPES = ["user", "feedback", "project", "reference"] as const;

export type ProjectMemoryType = (typeof PROJECT_MEMORY_TYPES)[number];

export function isProjectMemoryType(value: unknown): value is ProjectMemoryType {
  return typeof value === "string" && (PROJECT_MEMORY_TYPES as readonly string[]).includes(value);
}

/**
 * 上限（R3、R6、R8、M1、M2）：名字 / 一行说明 / 正文的字数；每条留几版 Agent 写的历史（人写的版本不裁）；
 * 开场索引最多几条、合计多少字、无标签稳定类一段最多多少字。
 */
export const PROJECT_MEMORY_LIMITS = {
  name: 80,
  description: 200,
  content: 8000,
  revisions: 50,
  indexItems: 60,
  indexChars: 6000,
  indexStableChars: 3000,
} as const;

/**
 * 这一版是谁写的：人在界面里写的、Agent 在会话里记的（会话删了以后 sessionTitle 为 null），
 * 或人确认后从某个 Agent 自带的记忆里导入的（agentId 是哪家的，K2-3）。
 */
export type ProjectMemorySourceDto =
  | { kind: "user" }
  | { kind: "import"; agentId: string | null }
  | { kind: "agent"; sessionId: string | null; sessionTitle: string | null; agentId: string | null };

export interface ProjectMemoryDto {
  id: string;
  /** 远程项目 id。 */
  projectId: string;
  name: string;
  description: string;
  type: ProjectMemoryType;
  content: string;
  /**
   * 需求标签（KR9，可选）：只属于某条需求的记忆带上它的编号（`LK-12`、`REQ-1`）；会话开场的索引把当前需求的排在前面、
   * 别的需求的排在后面。跨需求都用得上的不带。
   */
  requirementKey: string | null;
  source: ProjectMemorySourceDto;
  createdAt: number;
  updatedAt: number;
  /** 已删除（可恢复）的条目有值。 */
  deletedAt: number | null;
  /** 说明与正文里疑似密钥的处数（R13：只告知，不拒绝）。 */
  secretHits: number;
}

/** 两个开关（R10）：只存本机、只管我自己的会话。 */
export interface ProjectMemorySettingsDto {
  /** 在这个项目的会话里使用记忆：关掉后新开 / 重建的会话不带索引、不挂工具。 */
  enabled: boolean;
  /** 允许 Agent 主动记：关掉后只在我明确要求时记。 */
  autoSave: boolean;
}

export interface ProjectMemoryOpeningDto {
  /** 开场里带的条目 id，按开场里的顺序。 */
  shownIds: string[];
  /** 没进开场的条数，按类型分；不含因需求已结束而不带的。 */
  hidden: Record<ProjectMemoryType, number>;
  /** 因所属需求已结束而不进开场的条数。 */
  endedHidden: number;
  /** 没带需求标签的稳定类（feedback、user、reference）里没进开场的条数。 */
  stableHidden: number;
}

export interface ProjectMemoryResponse {
  settings: ProjectMemorySettingsDto;
  /** 在用的，最近更新的在前。 */
  items: ProjectMemoryDto[];
  /** 已删除的，最近删的在前。 */
  deleted: ProjectMemoryDto[];
  /** 项目会话（没有当前需求）的开场索引（M2–M4）。「使用记忆」关着时 shownIds 为空、各计数为 0。 */
  opening: ProjectMemoryOpeningDto;
  /** 已结束的需求编号（M5，只含 `LK-12`、`REQ-1` 这种编号形状的）：带这些标签的记忆不进开场。判断不出时为空。 */
  endedRequirementKeys: string[];
}

export interface SaveProjectMemoryRequest {
  name: string;
  description: string;
  type: ProjectMemoryType;
  content: string;
  /** 需求标签：不传 = 新建时没有、编辑时保留原来的；null 或空 = 去掉。 */
  requirementKey?: string | null;
  /**
   * 编辑时：打开编辑框时这条记忆的更新时间。只用来检测「期间被别人改过」，不拒绝——照常保存，回包里 `overwritten` 说明
   * 盖掉的是谁何时写的那一版（它在历史里）。新建时不带。
   */
  baseUpdatedAt?: number;
}

export interface SaveProjectMemoryResponse {
  item: ProjectMemoryDto;
  /** 名字被别的记忆占用，自动改成了 item.name；这里是你原来给的名字。没改为 null。 */
  renamedFrom: string | null;
  /** 你打开编辑框之后这条被别人（Agent 或另一个窗口）改过：这次照常保存，被盖掉的那一版留在历史里。没有为 null。 */
  overwritten: { source: ProjectMemorySourceDto; updatedAt: number } | null;
  /** 这条在你编辑期间被删除了：这次保存把它恢复回来并存上了你的内容。 */
  restored: boolean;
}

export type UpdateProjectMemorySettingsRequest = Partial<ProjectMemorySettingsDto>;

/** 被覆盖 / 删除之前的一版。 */
export interface ProjectMemoryRevisionDto {
  id: string;
  name: string;
  description: string;
  type: ProjectMemoryType;
  content: string;
  source: ProjectMemorySourceDto;
  /** 这一版写入的时间。 */
  writtenAt: number;
  /** 它被覆盖 / 删除的时间。 */
  archivedAt: number;
}

export interface ListProjectMemoryRevisionsResponse {
  items: ProjectMemoryRevisionDto[];
}

/**
 * 从别的 Agent 自带的记忆导入（需求「项目记忆、知识库与工作方式」K2-3，KI1–KI9）：由人触发、人确认去向；
 * 只读来源，不改、不删它的文件。先做 Claude Code 的项目记忆。
 */
export const MEMORY_IMPORT_SOURCES = ["claude-code"] as const;
export type MemoryImportSource = (typeof MEMORY_IMPORT_SOURCES)[number];

/** 一条的去向：memory 进项目记忆；notes 追加到某条需求的结论笔记；skip 不导入。 */
export type MemoryImportDestination = "memory" | "notes" | "skip";

/**
 * 建议这个去向的原因：progress 进展类且认出了需求编号（建议进结论笔记）；too_long 正文超过记忆上限、又没有需求编号；
 * no_frontmatter 没有头部或缺名字 / 说明；empty 正文是空的；unreadable 文件太大或读不了；not_utf8 不是 UTF-8 编码（内容是乱码）；
 * general 其余（建议进项目记忆）。
 */
export type MemoryImportReason = "progress" | "too_long" | "too_long_requirement" | "no_frontmatter" | "empty" | "unreadable" | "not_utf8" | "general";

/** 导入的上限：一次最多看多少个文件、单个文件最大多少字节、一次最多读多少字节的正文（超出的标成读不了）。 */
export const MEMORY_IMPORT_LIMITS = { files: 2000, fileBytes: 1024 * 1024, totalBytes: 64 * 1024 * 1024 } as const;

export interface MemoryImportCandidateDto {
  /** 来源文件夹里的文件名（不含路径）。 */
  file: string;
  name: string;
  description: string;
  type: ProjectMemoryType;
  /** 进项目记忆时会存下的正文字数（名字、说明被截短时，它们的原文也算在里面）；读不了的为 0。 */
  chars: number;
  /** 认出的需求编号（KI5）；认不出为 null。 */
  requirementKey: string | null;
  suggested: MemoryImportDestination;
  reason: MemoryImportReason;
  /** 能不能进项目记忆（正文没超上限、有头部）。 */
  fitsMemory: boolean;
  /** SuDuo 里已有同名的在用记忆（导入会更新它，旧内容进历史，KI6）。 */
  existing: boolean;
  /** 已有同名的，且内容和这一条不一样（导入会盖掉 SuDuo 里现在的那一版；一样的话导入等于没变）。 */
  existingDiffers: boolean;
  /** 这一批里前面有一条和它同名（只差大小写、或截短后相同）：那一条的文件名。都进项目记忆时后一条会盖掉前一条。没有为 null。 */
  duplicateOf: string | null;
  /** 这份文件已经追加进它建议的那条需求的结论笔记了（再导入不会重复追加，KI7）。 */
  alreadyInNotes: boolean;
}

/** 来源文件夹的情况：unmapped 项目没关联本机目录；missing 没找到这份记忆；ready 找到了。 */
export type MemoryImportSourceState = "unmapped" | "missing" | "ready";

export interface MemoryImportPreviewResponse {
  source: MemoryImportSource;
  state: MemoryImportSourceState;
  /** 找到的文件夹（绝对路径）；没找到为 null。 */
  directory: string | null;
  /** 找过哪些位置（没找到时给人看）。 */
  searched: string[];
  items: MemoryImportCandidateDto[];
  /** 文件太多，只列了前面一部分。 */
  truncated: boolean;
}

export interface MemoryImportRequest {
  items: Array<{
    file: string;
    destination: MemoryImportDestination;
    /** 需求编号：进结论笔记时必填；进项目记忆时是需求标签（可空）。 */
    requirementKey?: string | null;
  }>;
}

/**
 * 一条的结果：created / updated / unchanged 是进项目记忆的三种；appended 追加进了结论笔记；already 这份文件之前已经追加过；
 * skipped 没导入（人选的）；failed 没成（`reason` 给原因）。
 */
export type MemoryImportOutcome = "created" | "updated" | "unchanged" | "appended" | "already" | "skipped" | "failed";

export interface MemoryImportResultDto {
  file: string;
  destination: MemoryImportDestination;
  outcome: MemoryImportOutcome;
  /** 进项目记忆时是记忆的名字；进结论笔记时是笔记文件相对项目目录的路径。 */
  target: string | null;
  reason: string | null;
}

export interface MemoryImportResponse {
  results: MemoryImportResultDto[];
}
