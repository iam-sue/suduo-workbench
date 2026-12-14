import { open, readdir, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import {
  KNOWLEDGE_DOC_TYPES,
  KNOWLEDGE_LIMITS,
  isKnowledgeScaffoldOptional,
  type KnowledgeDocContentResponse,
  type KnowledgeDocDto,
  type KnowledgeDocType,
  type KnowledgeHealthBrokenLink,
  type KnowledgeHealthResponse,
  type KnowledgeLocationState,
  type KnowledgePendingWrapUpResponse,
  type KnowledgeScaffoldOptional,
  type KnowledgeScaffoldPlanResponse,
  type KnowledgeScaffoldResult,
  type KnowledgeSyncDto,
  type KnowledgeSyncFetchResponse,
  type ProjectKnowledgeResponse,
  type ProjectKnowledgeSettingsDto,
} from "@suduo/client-contracts";
import { isLocale, type Locale } from "@suduo/cloud-contracts";
import type { ProjectKnowledgeSettingsRepository } from "../../infrastructure/db/repositories/project-knowledge-settings-repository.js";
import { ApiError } from "../api-error.js";
import { extractLinks, localLinkPath } from "./doc-links.js";
import { childSections, matchSection, sectionText, sliceWhole, type DocSection, type SectionMatch } from "./doc-sections.js";
import { KnowledgeContentCache, searchable } from "./knowledge-content.js";
import { capBrokenLinks, hasComparableRequirements, larkNumbersOf, staleEvergreen, statusMismatches, wrapUpCandidates, type BoardStatuses, type LarkRowStatuses } from "./knowledge-health.js";
import { applyScaffold, planScaffold, scaffoldEntries, type ScaffoldExisting } from "./knowledge-scaffold.js";
import { KnowledgeScanner, isKnowledgeDocFile, isSkippedKnowledgeDirectory } from "./knowledge-scanner.js";
import { emptySync, fetchKnowledgeRemote, readKnowledgeSync, type GitRunner } from "./knowledge-sync.js";

/** 知识库目录找到了没有、在哪。 */
interface KnowledgeLocation {
  state: KnowledgeLocationState;
  /** 项目的本机目录（登记的路径）；没关联为 null。 */
  projectRoot: string | null;
  /** 知识库目录的真实路径；state 不是 ready 时为 null。 */
  docsDir: string | null;
  versionControlled: boolean | null;
}

/** 会话开场里列的一篇文档。 */
export interface KnowledgeOpeningDoc {
  path: string;
  title: string;
  docType: KnowledgeDocType;
  chars: number;
  status: string | null;
}

/**
 * 会话开场要的知识库目录（K2-2，KS7、KS8）。`mounted`：开关开着、找到了知识库、里面有文档——挂工具、带知识库段；
 * 否则不带不挂，其余字段为空。
 */
export interface KnowledgeOpening {
  mounted: boolean;
  /** 知识库位置（相对项目本机目录）。 */
  docsPath: string;
  /** 入口文档（知识库根下的项目总览）；没有为 null。 */
  entry: KnowledgeOpeningDoc | null;
  /** 常青知识（不含入口文档），按类型排，套了篇数与字数上限。 */
  evergreen: KnowledgeOpeningDoc[];
  /** 常青知识里没列出的还有几篇。 */
  evergreenMore: number;
  /** 当前需求关联的文档。 */
  requirement: KnowledgeOpeningDoc[];
  requirementMore: number;
  /** 知识库里一共多少篇（不含模板与归档）。 */
  total: number;
}

const NOT_MOUNTED = (docsPath: string): KnowledgeOpening => ({ mounted: false, docsPath, entry: null, evergreen: [], evergreenMore: 0, requirement: [], requirementMore: 0, total: 0 });

/** 工具能不能用：disabled 开关关着；unavailable 没关联本机目录或找不到知识库目录；ready 可以。 */
export type KnowledgeToolState = "disabled" | "unavailable" | "ready";

export interface KnowledgeSearchHit {
  doc: KnowledgeDocDto;
  section: DocSection;
  match: SectionMatch;
  /** 这篇是当前需求的文档。 */
  current: boolean;
}

export interface KnowledgeSearchResult {
  state: KnowledgeToolState;
  hits: KnowledgeSearchHit[];
  /** 没有哪一节包含全部的词，给的是「出现任一个词」的。 */
  partial: boolean;
  /** 搜了多少篇（读到正文的）。 */
  searched: number;
  /**
   * 没搜全的三种情况（三态表达：「没搜到」和「没搜全」要分得清）：知识库太大没清点完；有几篇读不了；
   * 有几篇特别大、只搜了前面一部分。
   */
  scanTruncated: boolean;
  unreadable: number;
  clipped: number;
  /** 按缺省范围没搜的（已结束的需求、归档）有多少篇。 */
  excluded: number;
  /** 命中的总数（给出来的可能只是前面几条）。 */
  total: number;
}

export interface KnowledgeOutline {
  state: KnowledgeToolState;
  path: string;
  /** 清点到的信息；这篇在清点之外（超过上限）时为 null。 */
  doc: KnowledgeDocDto | null;
  sections: DocSection[];
  /** 一共多少节（`sections` 可能只是前面一部分）。 */
  totalSections: number;
  /** 全文多少字（读进来的部分）。 */
  chars: number;
  /** 文件太大只读了前面一部分。 */
  truncated: boolean;
}

export interface KnowledgeSectionRead {
  state: KnowledgeToolState;
  path: string;
  doc: KnowledgeDocDto | null;
  /**
   * whole 给的是全文；section 给的是一节；outline 没给章节而文档太长（或给的章节找不到），回的是大纲，要调用方选一节。
   */
  mode: "whole" | "section" | "outline";
  section: DocSection | null;
  text: string;
  /** 给了章节但找不到。 */
  sectionMissing: boolean;
  /** 这一节太长：`text` 只是它自己的内容（子节没带）或前面一部分。 */
  cut: "none" | "children-omitted" | "truncated";
  /**
   * `cut` 为 truncated 时：这一节自己的内容是第 `start`–`end` 行，`text` 给到第 `shownEnd` 行（含）——后面的调用方按行号
   * 用自己的文件工具接着读。`partialLine`：第 `shownEnd` 行自己就比上限长，给的只是它的开头。
   */
  lines: { start: number; end: number; shownEnd: number; partialLine: boolean } | null;
  /** 全文多少字（读进来的部分）。 */
  chars: number;
  /** 这一节的直接子节（太长时让调用方接着读子节）。 */
  children: DocSection[];
  /** mode 为 outline 时的大纲。 */
  sections: DocSection[];
  totalSections: number;
  truncated: boolean;
}

/** 文档在知识库目录里的位置（校验过）。 */
interface ResolvedDoc {
  /** 相对项目本机目录的路径（用 `/` 分隔）。 */
  relative: string;
  /** 真实的绝对路径。 */
  file: string;
}

/**
 * 项目知识库（ADR-0028 修订注记；需求「项目记忆、知识库与工作方式」K2）：按项目的设置、清点、读单篇（K2-1），
 * 会话开场的目录与搜索 / 看大纲 / 按章节读（K2-2）。全部只读（KR2、KS1）；知识库位置必须在项目的本机目录之内（KR1）。
 * 没关联本机目录、目录里没有知识库都不是错误，回一个状态让界面或工具去说明。
 */
export class ProjectKnowledgeService {
  private readonly scanner: KnowledgeScanner;
  private readonly contents: KnowledgeContentCache;

  constructor(
    private readonly deps: {
      settings: ProjectKnowledgeSettingsRepository;
      /** 远程项目关联的本机目录；没关联为 null。 */
      rootOf(remoteProjectId: string): string | null;
      scanner?: KnowledgeScanner;
      contents?: KnowledgeContentCache;
      /**
       * 看板上 SuDuo 需求的状态（体检的「状态对不上」用，K2-4）。读不到（没连上、没登录）抛错或回 null；
       * 不传时这一项按没查算。
       */
      boardStatuses?(remoteProjectId: string, options?: { completedOnly?: boolean }): Promise<BoardStatuses | null>;
      /**
       * Lark 表里各行所在的列（体检把 Lark 行的需求文档也比上，K4）。读不到（没接表、没登录 Lark、读取失败）抛错或回 null；
       * 不传时 Lark 行按没比算。
       */
      larkStatuses?(remoteProjectId: string, wanted: readonly number[]): Promise<LarkRowStatuses | null>;
      /** 跑 git 的方式（同步状态用，K2-5）；不传用这台机器的 git。 */
      git?: GitRunner;
    },
  ) {
    this.scanner = deps.scanner ?? new KnowledgeScanner();
    this.contents = deps.contents ?? new KnowledgeContentCache();
  }

  settings(projectId: string): ProjectKnowledgeSettingsDto {
    return this.deps.settings.get(projectId);
  }

  saveSettings(projectId: string, patch: unknown): ProjectKnowledgeSettingsDto {
    if (typeof patch !== "object" || patch === null || Array.isArray(patch)) throw invalid((t) => t.knowledge.validation.settingsInvalid);
    const { enabled, docsPath } = patch as Record<string, unknown>;
    if (enabled !== undefined && typeof enabled !== "boolean") throw invalid((t) => t.knowledge.validation.settingsInvalid);
    return this.deps.settings.save(projectId, {
      ...(enabled === undefined ? {} : { enabled }),
      ...(docsPath === undefined ? {} : { docsPath: normalizeDocsPath(docsPath) }),
    });
  }

  /** 项目设置「知识库」要的全部：设置、目录情况、清点到的文档。 */
  async overview(projectId: string): Promise<ProjectKnowledgeResponse> {
    const settings = this.settings(projectId);
    const location = await this.locate(projectId, settings.docsPath);
    const scanned = location.docsDir === null ? { docs: [] as KnowledgeDocDto[], truncated: false } : await this.scanner.scan(location.docsDir, settings.docsPath);
    return {
      settings,
      location: { state: location.state, projectRoot: location.projectRoot, versionControlled: location.versionControlled },
      docs: scanned.docs,
      truncated: scanned.truncated,
    };
  }

  /**
   * 读一篇（只读预览）。`path` 是清点结果里的路径（相对项目本机目录）。只读清点会清点到的东西：知识库目录之内的 Markdown，
   * 不在被跳过的目录里（`.` 开头的、`node_modules`）；解析符号链接之后的真实路径同样要满足这些（指到知识库之外、
   * 指到别的类型的文件、指进被跳过的目录的都不读）。
   */
  async readDoc(projectId: string, path: unknown): Promise<KnowledgeDocContentResponse> {
    const settings = this.settings(projectId);
    const location = await this.locate(projectId, settings.docsPath);
    const { relative, file } = await this.resolveDoc(settings.docsPath, location, path);
    const info = await stat(file).catch(() => null);
    if (info === null || !info.isFile()) throw notFound();
    // 一个字最多 4 个字节：读够预览上限要的字节数就行，不把几十 MB 的文件整个读进来。
    const length = Math.min(info.size, KNOWLEDGE_LIMITS.previewChars * 4);
    const handle = await open(file, "r");
    try {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, 0);
      const text = buffer.subarray(0, bytesRead).toString("utf8");
      const truncated = info.size > bytesRead || text.length > KNOWLEDGE_LIMITS.previewChars;
      return { path: relative, content: text.slice(0, KNOWLEDGE_LIMITS.previewChars), truncated };
    } finally {
      await handle.close();
    }
  }

  /**
   * 会话开场的知识库目录（K2-2）：入口文档、常青知识（按类型，最多 40 篇 / 约 3000 字）、当前需求的文档（最多 10 篇）。
   * `currentKey` 是这个会话所属需求的编号；项目会话为 null。
   */
  async openingFor(projectId: string, currentKey: string | null): Promise<KnowledgeOpening> {
    const settings = this.settings(projectId);
    if (!settings.enabled) return NOT_MOUNTED(settings.docsPath);
    const location = await this.locate(projectId, settings.docsPath);
    if (location.docsDir === null) return NOT_MOUNTED(settings.docsPath);
    const { docs } = await this.scanner.scan(location.docsDir, settings.docsPath);
    const live = docs.filter((doc) => doc.lifecycle !== "template" && doc.lifecycle !== "archived");
    if (live.length === 0) return NOT_MOUNTED(settings.docsPath);
    const brief = (doc: KnowledgeDocDto): KnowledgeOpeningDoc => ({ path: doc.path, title: doc.title, docType: doc.docType, chars: doc.chars, status: doc.status });
    const rootPrefix = settings.docsPath === "." ? "" : `${settings.docsPath}/`;
    const entry = live.find((doc) => doc.docType === "project_overview" && !doc.path.slice(rootPrefix.length).includes("/")) ?? null;
    const evergreen = live
      .filter((doc) => doc.lifecycle === "evergreen" && doc !== entry && !doc.ended)
      .sort((left, right) => KNOWLEDGE_DOC_TYPES.indexOf(left.docType) - KNOWLEDGE_DOC_TYPES.indexOf(right.docType) || (left.path < right.path ? -1 : 1));
    const shown: KnowledgeOpeningDoc[] = [];
    let chars = 0;
    for (const doc of evergreen) {
      if (shown.length >= KNOWLEDGE_LIMITS.openingDocs) break;
      const size = doc.path.length + doc.title.length;
      if (shown.length > 0 && chars + size > KNOWLEDGE_LIMITS.openingChars) break;
      chars += size;
      shown.push(brief(doc));
    }
    const linked = currentKey === null ? [] : live.filter((doc) => doc.requirementKey === currentKey).sort(byRequirementOrder);
    return {
      mounted: true,
      docsPath: settings.docsPath,
      entry: entry === null ? null : brief(entry),
      evergreen: shown,
      evergreenMore: evergreen.length - shown.length,
      requirement: linked.slice(0, KNOWLEDGE_LIMITS.openingRequirementDocs).map(brief),
      requirementMore: Math.max(0, linked.length - KNOWLEDGE_LIMITS.openingRequirementDocs),
      total: live.length,
    };
  }

  /**
   * 已结束的需求编号（M5，口径同 KR6 `endedRequirements`）：这条需求的需求文档全部写成已结束才算。
   * 知识库没启用、项目没关联本机目录、找不到知识库目录或清点出错时返回空集合，不抛。
   */
  async endedRequirementKeys(projectId: string): Promise<ReadonlySet<string>> {
    try {
      const settings = this.settings(projectId);
      if (!settings.enabled) return new Set();
      const location = await this.locate(projectId, settings.docsPath);
      if (location.docsDir === null) return new Set();
      const { endedRequirements } = await this.scanner.scan(location.docsDir, settings.docsPath);
      return endedRequirements;
    } catch {
      return new Set();
    }
  }

  /**
   * 搜知识库（K2-2，KS3–KS5）：关键字按空白拆成词，不分大小写，按章节匹配。所有词都在同一节里才算命中；
   * 一节都没有时退到「出现任一个词」（`partial`）。缺省范围是没结束、没归档的文档；`scope: "all"` 全搜；
   * `requirementKey` 只看那条需求的（含已结束）；`type` 只看那种类型。当前需求的文档排在最前面（KS3），其余按相关程度。
   * 没搜全的情况（没清点完、读不了、只搜了前面一部分）在结果里带出来，不把「没搜全」说成「没搜到」。
   */
  async search(
    projectId: string,
    options: { query: string; scope?: "active" | "all"; type?: KnowledgeDocType; requirementKey?: string; limit?: number; currentKey?: string | null },
  ): Promise<KnowledgeSearchResult> {
    const empty = (state: KnowledgeToolState): KnowledgeSearchResult => ({ state, hits: [], partial: false, searched: 0, excluded: 0, total: 0, scanTruncated: false, unreadable: 0, clipped: 0 });
    const settings = this.settings(projectId);
    if (!settings.enabled) return empty("disabled");
    const location = await this.locate(projectId, settings.docsPath);
    if (location.docsDir === null) return empty("unavailable");
    const terms = [...new Set(options.query.toLowerCase().split(/\s+/u).filter((term) => term !== ""))].slice(0, KNOWLEDGE_LIMITS.searchTerms).map((term) => term.slice(0, 100));
    if (terms.length === 0) throw invalid((t) => t.knowledge.validation.queryRequired);
    const { docs, truncated: scanTruncated, unreadable: skipped } = await this.scanner.scan(location.docsDir, settings.docsPath);
    const all = options.scope === "all";
    const typed = docs.filter((doc) => doc.lifecycle !== "template" && (options.type === undefined || doc.docType === options.type));
    const inScope = (doc: KnowledgeDocDto): boolean => {
      if (options.requirementKey !== undefined) return doc.requirementKey === options.requirementKey && (all || doc.lifecycle !== "archived");
      return all || (doc.lifecycle !== "archived" && !doc.ended);
    };
    const candidates = typed.filter(inScope);
    const excluded = options.requirementKey === undefined ? typed.length - candidates.length : 0;
    const currentKey = options.currentKey ?? null;
    const docsDir = location.docsDir;
    const prefix = settings.docsPath === "." ? "" : `${settings.docsPath}/`;

    const found: Array<KnowledgeSearchHit & { score: number; full: boolean }> = [];
    // 读不了的：清点时就读不了的（不知道类型与范围，都算上），加上清点之后读正文时读不了的。
    let unreadable = skipped;
    let clipped = 0;
    let cursor = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const doc = candidates[cursor];
        cursor += 1;
        if (doc === undefined) return;
        const content = await this.contents.get(join(docsDir, ...doc.path.slice(prefix.length).split("/")));
        if (content === null) {
          unreadable += 1;
          continue;
        }
        if (content.truncated) clipped += 1;
        const lower = content.lower();
        const titleLower = searchable(doc.title);
        const current = currentKey !== null && doc.requirementKey === currentKey;
        const inDoc: Array<KnowledgeSearchHit & { score: number; full: boolean }> = [];
        for (const section of content.doc.sections) {
          const match = matchSection(content.doc, lower, section, terms, { snippetLines: 3, snippetChars: KNOWLEDGE_LIMITS.snippetChars, context: titleLower });
          if (match === null) continue;
          // 词在这一节自己的内容里比只在标题里更相关。当前需求的文档不靠加分，排序时单独排在最前。
          const score =
            match.bodyMatched * 100 +
            (match.matched - match.bodyMatched) * 60 +
            Math.min(match.hits, 20) +
            match.titleHits * 15 +
            (terms.some((term) => titleLower.includes(term)) ? 10 : 0) +
            (doc.lifecycle === "evergreen" ? 5 : 0);
          inDoc.push({ doc, section, match, current, score, full: match.matched === terms.length });
        }
        found.push(...inDoc);
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, candidates.length) }, () => worker()));

    const full = found.filter((hit) => hit.full);
    const partial = full.length === 0 && found.length > 0;
    const ranked = (partial ? found : full).sort(
      (left, right) => Number(right.current) - Number(left.current) || right.score - left.score || right.doc.modifiedAt - left.doc.modifiedAt || (left.doc.path < right.doc.path ? -1 : left.doc.path > right.doc.path ? 1 : left.section.index - right.section.index),
    );
    // 一篇文档最多出几节，免得一篇长文档占满结果。
    const perDoc = new Map<string, number>();
    const spread = ranked.filter((hit) => {
      const count = perDoc.get(hit.doc.path) ?? 0;
      perDoc.set(hit.doc.path, count + 1);
      return count < KNOWLEDGE_LIMITS.searchPerDoc;
    });
    const limit = Math.min(KNOWLEDGE_LIMITS.searchResults, Math.max(1, Math.floor(options.limit ?? KNOWLEDGE_LIMITS.searchDefault)));
    return {
      state: "ready",
      hits: spread.slice(0, limit).map(({ doc, section, match, current }) => ({ doc, section, match, current })),
      partial,
      searched: candidates.length - (unreadable - skipped),
      excluded,
      total: spread.length,
      scanTruncated,
      unreadable,
      clipped,
    };
  }

  /** 一篇文档的大纲（K2-2）：各节的序号、层级、标题、起始行、字数。 */
  async outline(projectId: string, path: unknown): Promise<KnowledgeOutline> {
    const opened = await this.openDoc(projectId, path);
    if (opened.state !== "ready") return { state: opened.state, path: "", doc: null, sections: [], totalSections: 0, chars: 0, truncated: false };
    const { relative, doc, content } = opened;
    return {
      state: "ready",
      path: relative,
      doc,
      sections: content.doc.sections.slice(0, KNOWLEDGE_LIMITS.outlineSections),
      totalSections: content.doc.sections.length,
      chars: content.chars,
      truncated: content.truncated,
    };
  }

  /**
   * 按章节读（K2-2，KS5）。`section` 是大纲里的序号，或标题（先找完全相同的，再找包含的）。不给时：短文档给全文，
   * 长文档回大纲要调用方选一节。一节（连子节）太长时只给它自己的内容并列出子节；自己的内容也太长就截断。
   */
  async readSection(projectId: string, path: unknown, section?: number | string): Promise<KnowledgeSectionRead> {
    const opened = await this.openDoc(projectId, path);
    const base = { path: "", doc: null, section: null, text: "", sectionMissing: false, cut: "none" as const, lines: null, chars: 0, children: [], sections: [], totalSections: 0, truncated: false };
    if (opened.state !== "ready") return { ...base, state: opened.state, mode: "outline" };
    const { relative, doc, content } = opened;
    const sections = content.doc.sections;
    const common = { ...base, state: "ready" as const, path: relative, doc, chars: content.chars, totalSections: sections.length, truncated: content.truncated };
    const outline = (sectionMissing: boolean): KnowledgeSectionRead => ({
      ...common,
      mode: "outline",
      sectionMissing,
      sections: sections.slice(0, KNOWLEDGE_LIMITS.outlineSections),
    });
    if (section === undefined || section === "") {
      const whole = content.doc.lines.join("\n");
      return whole.length <= KNOWLEDGE_LIMITS.wholeDocChars ? { ...common, mode: "whole", text: whole } : outline(false);
    }
    const target = findSection(sections, section);
    if (target === null) return outline(true);
    const children = childSections(content.doc, target);
    const subtree = sectionText(content.doc, target, true);
    if (subtree.length <= KNOWLEDGE_LIMITS.readChars) return { ...common, mode: "section", section: target, text: subtree, children };
    const own = sectionText(content.doc, target, false);
    if (children.length > 0 && own.length <= KNOWLEDGE_LIMITS.readChars) return { ...common, mode: "section", section: target, text: own, cut: "children-omitted", children };
    // 自己的内容也放不下：按整行截，带出行号，后面的调用方用自己的文件工具接着读。
    let shownEnd = target.startLine - 1;
    let used = 0;
    let partial: string | null = null;
    while (shownEnd < target.endLine - 1) {
      const line = content.doc.lines[shownEnd]!;
      if (used + line.length + 1 > KNOWLEDGE_LIMITS.readChars) {
        // 这一行自己就比上限长（怎么都给不全）：给它的开头，把剩下的额度用完。
        if (line.length + 1 > KNOWLEDGE_LIMITS.readChars) partial = sliceWhole(line, 0, KNOWLEDGE_LIMITS.readChars - used);
        break;
      }
      used += line.length + 1;
      shownEnd += 1;
    }
    const shown = content.doc.lines.slice(target.startLine - 1, shownEnd);
    if (partial !== null) shown.push(partial);
    return {
      ...common,
      mode: "section",
      section: target,
      text: shown.join("\n"),
      cut: "truncated",
      lines: { start: target.startLine, end: target.endLine - 1, shownEnd: partial === null ? shownEnd : shownEnd + 1, partialLine: partial !== null },
      children,
    };
  }

  /**
   * 知识库里需求文档自己的编号用到的前缀（如 `TK-7` 的 `TK`）：导入记忆时认需求编号用（K2-3，KI5）。只认「自己的编号就是
   * 这条需求」的需求文档——从别的文档的文件名里抠出来的不算（`UTF-8-编码统一.md` 不能让 `UTF` 变成需求前缀）。
   */
  async requirementPrefixes(projectId: string): Promise<string[]> {
    const settings = this.settings(projectId);
    const location = await this.locate(projectId, settings.docsPath);
    if (location.docsDir === null) return [];
    const { docs, details } = await this.scanner.scan(location.docsDir, settings.docsPath);
    const prefixes = new Set<string>();
    for (const doc of docs) {
      const key = doc.requirementKey;
      if (key === null || details.get(doc.path)?.ownsRequirement !== true || !/^[A-Z]{1,8}-\d{1,9}$/u.test(key)) continue;
      prefixes.add(key.slice(0, key.indexOf("-")));
    }
    return [...prefixes];
  }

  /**
   * 体检（K2-4，KH1–KH6）：只读。三项——需求文档的状态和看板对不上、常青文档可能过时、失效的相对链接。
   * 有人要才算（界面上点、或 Agent 调工具）：这一次才读各篇的正文、才去问看板。看板读不到时这一项记成没查，别的照常给。
   */
  async health(projectId: string): Promise<KnowledgeHealthResponse> {
    const settings = this.settings(projectId);
    const location = await this.locate(projectId, settings.docsPath);
    const result: KnowledgeHealthResponse = {
      state: location.state,
      checkedAt: Date.now(),
      docs: 0,
      board: "unavailable",
      statusMismatches: [],
      statusMismatchMore: 0,
      statusCompared: 0,
      larkSkipped: 0,
      statusUncomparable: 0,
      stale: [],
      staleMore: 0,
      staleUndated: 0,
      brokenLinks: [],
      brokenLinkTotal: 0,
      brokenLinkDocs: 0,
      linksChecked: 0,
      linksTruncated: false,
      scanTruncated: false,
      unreadable: 0,
    };
    if (location.docsDir === null || location.projectRoot === null) return result;
    const docsDir = location.docsDir;
    const root = await realpath(location.projectRoot).catch(() => location.projectRoot!);
    const { docs, truncated, unreadable: skipped, details } = await this.scanner.scan(docsDir, settings.docsPath);
    const live = docs.filter((doc) => doc.lifecycle !== "template" && doc.lifecycle !== "archived");
    const prefix = settings.docsPath === "." ? "" : `${settings.docsPath}/`;
    const fileOf = (doc: KnowledgeDocDto) => join(docsDir, ...doc.path.slice(prefix.length).split("/"));
    const pathByFile = new Map(docs.map((doc) => [fileOf(doc), doc.path]));

    // 链接：读每篇的正文，找出指向项目目录之内的相对链接，看目标在不在；指向知识库文档的记成「引用」。
    // 目标在不在：存在 / 不存在 / 存在但真实位置在项目目录之外（项目里的符号链接指到了外面——不查、不列，也不让结果透露外面有什么）。
    const targets = new Map<string, Promise<"found" | "missing" | "outside">>();
    const targetAt = (candidate: string): Promise<"found" | "missing" | "outside"> => {
      let known = targets.get(candidate);
      if (known === undefined) {
        known = realpath(candidate).then(
          (actual) => (inside(root, actual) ? "found" : "outside"),
          // 不存在：看它最近的、存在的上级目录真实位置在不在项目里——在外面的话连「不存在」也不报。
          async () => {
            let parent = dirname(candidate);
            for (let depth = 0; depth < 64 && inside(root, parent); depth += 1) {
              const actual = await realpath(parent).catch(() => null);
              if (actual !== null) return inside(root, actual) ? "missing" : "outside";
              const next = dirname(parent);
              if (next === parent) break;
              parent = next;
            }
            return "missing";
          },
        );
        targets.set(candidate, known);
      }
      return known;
    };
    const broken: KnowledgeHealthBrokenLink[] = [];
    const references = new Map<string, Set<string>>();
    let unreadable = skipped;
    let exhausted = false;
    let cursor = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        // 一次体检查的链接有上限：到了就不再读剩下的文档。
        if (exhausted) return;
        const doc = live[cursor];
        cursor += 1;
        if (doc === undefined) return;
        const file = fileOf(doc);
        const content = await this.contents.get(file);
        if (content === null) {
          unreadable += 1;
          continue;
        }
        const extracted = extractLinks(content.doc.lines);
        // 这一篇没查全（链接太多、有特别长的行没看、文件太大只读了前面一部分）：照实记下。
        if (extracted.truncated || content.truncated) result.linksTruncated = true;
        for (const link of extracted.links) {
          const path = localLinkPath(link.target);
          if (path === null) continue;
          // 相对文档所在的目录，或相对项目目录；`/` 开头的只按项目目录看。出了项目目录的不查。
          const candidates = (path.startsWith("/") ? [join(root, path)] : [resolve(dirname(file), path), resolve(root, path)]).filter((candidate) => inside(root, candidate));
          if (candidates.length === 0) continue;
          if (result.linksChecked >= KNOWLEDGE_LIMITS.healthLinks) {
            result.linksTruncated = true;
            exhausted = true;
            break;
          }
          result.linksChecked += 1;
          let found: string | null = null;
          let outside = false;
          for (const candidate of candidates) {
            const state = await targetAt(candidate);
            if (state === "found") {
              found = candidate;
              break;
            }
            if (state === "outside") outside = true;
          }
          if (found === null) {
            if (!outside) broken.push({ path: doc.path, title: doc.title, line: link.line, target: link.target.length > 200 ? sliceWhole(link.target, 0, 200) : link.target });
            continue;
          }
          const referenced = pathByFile.get(found);
          if (referenced !== undefined && referenced !== doc.path) {
            let linked = references.get(doc.path);
            if (linked === undefined) references.set(doc.path, (linked = new Set()));
            linked.add(referenced);
          }
        }
        // 大文档切节是同步的：每篇之间让出一下，别的请求不至于一直等。
        await new Promise<void>((done) => setImmediate(done));
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, live.length) }, () => worker()));
    const links = capBrokenLinks(broken);
    const stale = staleEvergreen(live, details, references);

    const { mismatches, board: boardState } = await this.compareWithBoards(projectId, live, details);
    return {
      ...result,
      docs: live.length,
      board: boardState,
      statusMismatches: mismatches.items.slice(0, KNOWLEDGE_LIMITS.healthItems),
      statusMismatchMore: Math.max(0, mismatches.items.length - KNOWLEDGE_LIMITS.healthItems),
      statusCompared: mismatches.compared,
      larkSkipped: mismatches.larkSkipped,
      lark: mismatches.lark,
      larkEndedColumns: mismatches.larkEndedColumns,
      larkCompared: mismatches.larkCompared,
      larkDoneRecognized: mismatches.larkDoneRecognized,
      larkEndedConfigured: mismatches.larkEndedConfigured,
      larkEndedMissing: mismatches.larkEndedMissing,
      statusUncomparable: mismatches.uncomparable,
      stale: stale.items.slice(0, KNOWLEDGE_LIMITS.healthStale),
      staleMore: Math.max(0, stale.items.length - KNOWLEDGE_LIMITS.healthStale),
      staleUndated: stale.undated,
      brokenLinks: links.items,
      brokenLinkTotal: links.total,
      brokenLinkDocs: links.docs,
      scanTruncated: truncated,
      unreadable,
    };
  }

  /**
   * 文档结构脚手架（需求 4.3.3）：先看要建什么——不写任何东西。知识库目录还不存在也可以（生成时一起建出来）。
   */
  async scaffoldPlan(projectId: string, request: unknown): Promise<KnowledgeScaffoldPlanResponse> {
    const { locale, optional } = scaffoldRequest(request);
    const docsPath = this.settings(projectId).docsPath;
    const projectRoot = this.deps.rootOf(projectId);
    if (projectRoot === null) return { state: "unmapped", docsPath, items: [] };
    return { state: "ready", docsPath, items: await planScaffold(projectRoot, scaffoldEntries(locale, docsPath, optional, await scaffoldExisting(projectRoot, docsPath))) };
  }

  /** 生成文档结构：人确认之后才调。只新建、不覆盖——已经有的原样留着（记在 `skipped` 里）。 */
  async scaffoldApply(projectId: string, request: unknown): Promise<KnowledgeScaffoldResult> {
    const { locale, optional } = scaffoldRequest(request);
    const docsPath = this.settings(projectId).docsPath;
    const projectRoot = this.deps.rootOf(projectId);
    if (projectRoot === null) return { state: "unmapped", created: [], skipped: [], failed: [] };
    return { state: "ready", ...(await applyScaffold(projectRoot, scaffoldEntries(locale, docsPath, optional, await scaffoldExisting(projectRoot, docsPath)))) };
  }

  /**
   * 和看板比状态（KH3、KB1）：有认得出 SuDuo 需求编号的需求文档才去问看板；有 Lark 行的需求文档才去读 Lark 表。
   * 两边各问各的，一边读不到不影响另一边。
   */
  private async compareWithBoards(
    projectId: string,
    live: readonly KnowledgeDocDto[],
    details: Parameters<typeof statusMismatches>[1],
    completedOnly = false,
  ): Promise<{ mismatches: ReturnType<typeof statusMismatches>; board: KnowledgeHealthResponse["board"] }> {
    const comparable = hasComparableRequirements(live);
    const provider = this.deps.boardStatuses;
    const larkProvider = this.deps.larkStatuses;
    const larkNumbers = larkNumbersOf(live);
    const [board, lark] = await Promise.all([
      !comparable || provider === undefined
        ? null
        : Promise.resolve()
            .then(() => provider(projectId, { completedOnly }))
            .catch(() => null),
      larkNumbers.length === 0 || larkProvider === undefined
        ? null
        : Promise.resolve()
            .then(() => larkProvider(projectId, larkNumbers))
            .catch(() => null),
    ]);
    return {
      mismatches: statusMismatches(live, details, board ?? { byNumber: new Map(), complete: true }, lark),
      board: !comparable ? "checked" : board === null ? "unavailable" : board.complete ? "checked" : "partial",
    };
  }

  /**
   * 该收尾的需求（KV3）：看板上已结束、而它的需求文档还没标结束的。只用清点结果与看板状态，不读文档正文（概览页的卡片用）。
   * 只为文档还没全标结束的需求去问看板（`completedOnly`：SuDuo 那边只要已完成的）、读 Lark 行——文档都标了结束的不可能该收尾。
   */
  async pendingWrapUp(projectId: string): Promise<KnowledgePendingWrapUpResponse> {
    const settings = this.settings(projectId);
    const location = await this.locate(projectId, settings.docsPath);
    if (location.docsDir === null) return { state: location.state, keys: [], more: 0, incomplete: false, uncomparable: 0 };
    const { docs, details, truncated } = await this.scanner.scan(location.docsDir, settings.docsPath);
    const live = docs.filter((doc) => doc.lifecycle !== "template" && doc.lifecycle !== "archived");
    const { mismatches, board } = await this.compareWithBoards(projectId, wrapUpCandidates(live, details), details, true);
    const keys = [...new Set(mismatches.items.filter((item) => item.kind === "board_completed").map((item) => item.requirementKey))].sort(byRequirementKey);
    const larkCompared = mismatches.lark === "checked" || mismatches.lark === "partial";
    return {
      state: "ready",
      keys: keys.slice(0, KNOWLEDGE_LIMITS.healthItems),
      more: Math.max(0, keys.length - KNOWLEDGE_LIMITS.healthItems),
      // 没查全：清点没清完；SuDuo 看板没读到或没读全；Lark 表读不到、认不出结束列、没读全、有行读不到；
      // 或 Lark 只认出取消、归档这类的列（真正的完成列没认出，待在那里的行列不出来）；或团队指定的结束列在表里找不到了。
      incomplete:
        truncated ||
        board !== "checked" ||
        mismatches.larkSkipped > 0 ||
        mismatches.lark === "partial" ||
        mismatches.lark === "unavailable" ||
        mismatches.lark === "unrecognized" ||
        (larkCompared && !mismatches.larkDoneRecognized) ||
        mismatches.larkEndedMissing.length > 0,
      uncomparable: mismatches.uncomparable,
    };
  }

  /** 体检工具用：开关关着、没有知识库各回各的状态（KS8）。同步情况一并带上（KG6）；读不出来为 null。 */
  async check(projectId: string): Promise<{ state: KnowledgeToolState; health: KnowledgeHealthResponse | null; sync: KnowledgeSyncDto | null }> {
    if (!this.settings(projectId).enabled) return { state: "disabled", health: null, sync: null };
    const [health, sync] = await Promise.all([this.health(projectId), this.sync(projectId).catch(() => null)]);
    return health.state === "ready" ? { state: "ready", health, sync } : { state: "unavailable", health: null, sync: null };
  }

  /** 知识库和远端差多少（K2-5，KG1–KG3）：只读本机 git，不联网。 */
  async sync(projectId: string): Promise<KnowledgeSyncDto> {
    const location = await this.locate(projectId, this.settings(projectId).docsPath);
    if (location.docsDir === null) return emptySync("not_ready");
    return readKnowledgeSync(location.docsDir, location.versionControlled === true, this.deps.git);
  }

  /** 核对远端（KG4）：人点了才联网取一次远端的最新情况；没核对上只回原因，本机的情况照常给。 */
  async syncFetch(projectId: string): Promise<KnowledgeSyncFetchResponse> {
    const location = await this.locate(projectId, this.settings(projectId).docsPath);
    if (location.docsDir === null) return { sync: emptySync("not_ready"), failure: null, detail: null };
    const inRepository = location.versionControlled === true;
    const before = await readKnowledgeSync(location.docsDir, inRepository, this.deps.git);
    if (before.state !== "ready") return { sync: before, failure: null, detail: null };
    const outcome = await fetchKnowledgeRemote(location.docsDir, this.deps.git);
    return { sync: await readKnowledgeSync(location.docsDir, inRepository, this.deps.git), failure: outcome.failure, detail: outcome.detail };
  }

  /** 工具用：开关、位置、路径校验、清点信息、正文，一次取齐。 */
  private async openDoc(
    projectId: string,
    path: unknown,
  ): Promise<{ state: "disabled" | "unavailable" } | { state: "ready"; relative: string; doc: KnowledgeDocDto | null; content: NonNullable<Awaited<ReturnType<KnowledgeContentCache["get"]>>> }> {
    const settings = this.settings(projectId);
    if (!settings.enabled) return { state: "disabled" };
    const location = await this.locate(projectId, settings.docsPath);
    if (location.docsDir === null) return { state: "unavailable" };
    const { relative, file } = await this.resolveDoc(settings.docsPath, location, path);
    const content = await this.contents.get(file);
    if (content === null) throw notFound();
    const { docs } = await this.scanner.scan(location.docsDir, settings.docsPath);
    return { state: "ready", relative, doc: docs.find((doc) => doc.path === relative) ?? null, content };
  }

  /** 把请求里的文档路径校验成知识库目录里的一个真实文件（界面预览与三个工具共用，KR8、KS2）。 */
  private async resolveDoc(docsPath: string, location: KnowledgeLocation, path: unknown): Promise<ResolvedDoc> {
    if (typeof path !== "string" || path.trim() === "") throw invalid((t) => t.knowledge.validation.pathRequired);
    const relative = path.trim().replace(/\\/gu, "/").replace(/^\.\//u, "");
    const prefix = docsPath === "." ? "" : `${docsPath}/`;
    const segments = relative.startsWith(prefix) ? relative.slice(prefix.length).split("/") : null;
    if (segments === null || !readableDocSegments(segments)) throw invalid((t) => t.knowledge.validation.pathInvalid);
    if (location.docsDir === null || location.projectRoot === null) throw notFound();
    let file: string;
    try {
      file = await realpath(join(location.docsDir, ...segments));
    } catch {
      throw notFound();
    }
    if (!inside(location.docsDir, file) || file === location.docsDir || !readableDocSegments(file.slice(location.docsDir.length).split(sep).filter((segment) => segment !== ""))) {
      throw invalid((t) => t.knowledge.validation.pathInvalid);
    }
    return { relative, file };
  }

  /** 找知识库目录：本机目录 + 知识库位置，解析符号链接后必须还在本机目录之内（KR1）。 */
  private async locate(projectId: string, docsPath: string): Promise<KnowledgeLocation> {
    const projectRoot = this.deps.rootOf(projectId);
    if (projectRoot === null) return { state: "unmapped", projectRoot: null, docsDir: null, versionControlled: null };
    const missing: KnowledgeLocation = { state: "missing", projectRoot, docsDir: null, versionControlled: null };
    try {
      const root = await realpath(projectRoot);
      const docsDir = await realpath(docsPath === "." ? root : join(root, ...docsPath.split("/")));
      if (!inside(root, docsDir) || !(await stat(docsDir)).isDirectory()) return missing;
      return { state: "ready", projectRoot, docsDir, versionControlled: await insideGitRepository(docsDir) };
    } catch {
      return missing;
    }
  }
}

/** 知识库根下现在有的目录与文件（只看这一层；目录不存在、读不了就是空的）：脚手架据此沿用已有的目录。 */
async function scaffoldExisting(projectRoot: string, docsPath: string): Promise<ScaffoldExisting> {
  const entries = await readdir(docsPath === "." ? projectRoot : join(projectRoot, ...docsPath.split("/")), { withFileTypes: true }).catch(() => []);
  return {
    directories: entries.filter((entry) => entry.isDirectory() && !isSkippedKnowledgeDirectory(entry.name)).map((entry) => entry.name),
    files: entries.filter((entry) => entry.isFile() && isKnowledgeDocFile(entry.name)).map((entry) => entry.name),
  };
}

/** 脚手架的请求：模板的语言与勾选的目录（不认识的不收；重复的去掉）。 */
function scaffoldRequest(request: unknown): { locale: Locale; optional: KnowledgeScaffoldOptional[] } {
  if (typeof request !== "object" || request === null || Array.isArray(request)) throw invalid((t) => t.knowledge.validation.settingsInvalid);
  const { locale, optional } = request as Record<string, unknown>;
  if (!isLocale(locale) || !Array.isArray(optional) || !optional.every(isKnowledgeScaffoldOptional)) throw invalid((t) => t.knowledge.validation.settingsInvalid);
  return { locale, optional: [...new Set(optional)] };
}

/** 需求编号的先后：前缀相同按数字（`REQ-2` 在 `REQ-10` 前），不同按前缀。 */
function byRequirementKey(left: string, right: string): number {
  const split = (key: string): [string, number] => {
    const dash = key.lastIndexOf("-");
    return [key.slice(0, dash), Number(key.slice(dash + 1))];
  };
  const [leftPrefix, leftNumber] = split(left);
  const [rightPrefix, rightNumber] = split(right);
  return leftPrefix === rightPrefix ? leftNumber - rightNumber : leftPrefix < rightPrefix ? -1 : 1;
}

/** 一条需求的文档的先后：需求文档、技术设计、开发任务、计划、汇报，其余在后；同类按路径。 */
const ORDER_IN_REQUIREMENT: readonly KnowledgeDocType[] = ["requirement", "technical_design", "dev_task", "plan", "report"];

function byRequirementOrder(left: KnowledgeDocDto, right: KnowledgeDocDto): number {
  const rank = (doc: KnowledgeDocDto) => {
    const index = ORDER_IN_REQUIREMENT.indexOf(doc.docType);
    return index === -1 ? ORDER_IN_REQUIREMENT.length : index;
  };
  return rank(left) - rank(right) || (left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
}

/**
 * 按序号或标题找一节：序号是大纲里的；标题先找完全相同的（不分大小写），再找包含的。纯数字先当序号，
 * 没有这个序号再当标题找（标题就叫「2024」的那一节）。
 */
function findSection(sections: readonly DocSection[], wanted: number | string): DocSection | null {
  const asNumber = typeof wanted === "number" ? wanted : /^\d{1,9}$/u.test(wanted.trim()) ? Number(wanted.trim()) : null;
  if (asNumber !== null) {
    const byIndex = sections[asNumber - 1];
    if (byIndex !== undefined && byIndex.index === asNumber) return byIndex;
    // 没有这个序号：只认标题正好是这个数的（「包含」会把「5」对到「2.5 数据」上）。
    const digits = String(wanted).trim();
    return sections.find((section) => section.title.trim() === digits) ?? null;
  }
  const title = String(wanted).trim().replace(/^#+\s*/u, "").toLowerCase();
  if (title === "") return null;
  return sections.find((section) => section.title.toLowerCase() === title) ?? sections.find((section) => section.title.toLowerCase().includes(title)) ?? null;
}

/** 知识库目录之内的一段路径是不是清点会清点到的文档：各级目录不在跳过之列，文件是 Markdown。 */
function readableDocSegments(segments: readonly string[]): boolean {
  if (segments.length === 0 || segments.some((segment) => segment === "" || segment === "." || segment === "..")) return false;
  return segments.slice(0, -1).every((directory) => !isSkippedKnowledgeDirectory(directory)) && isKnowledgeDocFile(segments.at(-1)!);
}

/** `target` 就是 `directory` 或在它里面。 */
function inside(directory: string, target: string): boolean {
  return target === directory || target.startsWith(directory.endsWith(sep) ? directory : directory + sep);
}

/** 这个目录或它的某一级上级目录里有 `.git`（目录或文件都算：子模块、工作树里是文件）。KR7：没有只提醒。 */
async function insideGitRepository(directory: string): Promise<boolean> {
  let current = directory;
  for (;;) {
    if ((await stat(join(current, ".git")).catch(() => null)) !== null) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * 知识库位置（KR1）：相对项目的本机目录。统一用 `/`、去掉开头的 `./` 与结尾的 `/`；`.` 表示就是本机目录。
 * 绝对路径、带 `..` 的、空的、太长的不收。
 */
export function normalizeDocsPath(value: unknown): string {
  if (typeof value !== "string") throw invalid((t) => t.knowledge.validation.docsPathInvalid);
  const cleaned = value
    .trim()
    .replace(/\\/gu, "/")
    .replace(/\/{2,}/gu, "/")
    .replace(/^(\.\/)+/u, "")
    .replace(/\/+$/u, "");
  const path = cleaned === "" && /^\.\/?$/u.test(value.trim()) ? "." : cleaned;
  if (path === "" || path.length > KNOWLEDGE_LIMITS.docsPath) throw invalid((t) => t.knowledge.validation.docsPathInvalid);
  // 控制字符（含 NUL）不收：路径里不该有，传给文件系统接口还会直接报错。
  if (path.startsWith("/") || /^[A-Za-z]:/u.test(path) || /\p{Cc}/u.test(path)) throw invalid((t) => t.knowledge.validation.docsPathInvalid);
  if (path !== "." && path.split("/").some((segment) => segment === ".." || segment === ".")) throw invalid((t) => t.knowledge.validation.docsPathInvalid);
  return path;
}

function invalid(message: ConstructorParameters<typeof ApiError>[2]): ApiError {
  return new ApiError(400, "VALIDATION_ERROR", message);
}

function notFound(): ApiError {
  return new ApiError(404, "NOT_FOUND", (t) => t.knowledge.validation.docNotFound);
}
