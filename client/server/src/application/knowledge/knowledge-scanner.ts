import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { KNOWLEDGE_LIMITS, knowledgeLifecycleOfType, type KnowledgeDocDto } from "@suduo/client-contracts";
import { isEndedStatus, parseDocMeta, type DocMeta } from "./doc-meta.js";
import type { DocDetails } from "./knowledge-health.js";

/** 不进去的目录（KR8）：以 `.` 开头的（含 `.git`）与依赖目录。读单篇时同样不读它们里面的。 */
const SKIPPED_DIRECTORIES = new Set(["node_modules"]);
const MARKDOWN_FILE = /\.(md|markdown|mdx)$/iu;
/** 同时读几个文件。 */
const READ_CONCURRENCY = 16;
/** 进程里最多留几个知识库目录的解析缓存（最近清点过的）。 */
const CACHED_DIRECTORIES = 8;

/** 清点时跳过的目录名。 */
export function isSkippedKnowledgeDirectory(name: string): boolean {
  return name.startsWith(".") || SKIPPED_DIRECTORIES.has(name);
}

export function isKnowledgeDocFile(name: string): boolean {
  return MARKDOWN_FILE.test(name);
}

interface CachedDoc {
  modifiedAt: number;
  /** inode 变更时间：修改时间精度粗的文件系统上，内容等长地改了也能看出来。 */
  changedAt: number;
  size: number;
  meta: DocMeta;
}

export interface KnowledgeScanResult {
  docs: KnowledgeDocDto[];
  /** 超过篇数、目录项或层数上限，没清点完（KR8）。 */
  truncated: boolean;
  /** 列到了但读不了的有几篇（没权限、刚被删）：不在 `docs` 里，搜索时要说「有几篇没搜」。 */
  unreadable: number;
  /** 每篇的附带信息（按路径）：体检用，不进界面数据。 */
  details: ReadonlyMap<string, DocDetails>;
  /** 按 KR6 算出的已结束需求编号（需求文档全部写成已结束的）。 */
  endedRequirements: ReadonlySet<string>;
}

/**
 * 清点知识库目录（需求「项目记忆、知识库与工作方式」K2-1）：只读——列目录、读 Markdown、认出每篇的清点信息，
 * 不写、不改、不移动任何文件（KR2）。不跟符号链接（免得走到目录之外或绕圈）。
 * 有总量预算（篇数、目录项、层数），到了就整体停下并写明没清点完。每篇按「修改时间 + 变更时间 + 大小」缓存解析结果，
 * 文件没动就不重读；缓存只在进程里、只留清点信息（不留全文）。同一个目录同时来的几次清点合并成一次。
 */
export class KnowledgeScanner {
  private readonly cache = new Map<string, Map<string, CachedDoc>>();
  private readonly running = new Map<string, Promise<KnowledgeScanResult>>();

  /**
   * `docsDir` 是知识库目录的绝对路径；`docsPath` 是它相对项目本机目录的路径（`docs`，或 `.` 表示就是本机目录），
   * 清点结果里的路径相对项目本机目录、用 `/` 分隔。
   */
  scan(docsDir: string, docsPath: string): Promise<KnowledgeScanResult> {
    const key = `${docsDir}\n${docsPath}`;
    const current = this.running.get(key);
    if (current !== undefined) return current;
    const started = this.run(docsDir, docsPath).finally(() => this.running.delete(key));
    this.running.set(key, started);
    return started;
  }

  private async run(docsDir: string, docsPath: string): Promise<KnowledgeScanResult> {
    const files: Array<{ absolutePath: string; pathInDocs: string }> = [];
    let truncated = false;
    let stopped = false;
    let entriesSeen = 0;
    const walk = async (directory: string, prefix: string, depth: number): Promise<void> => {
      const entries = (await readdir(directory, { withFileTypes: true }).catch(() => [])).sort((left, right) =>
        left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
      );
      for (const entry of entries) {
        if (stopped) return;
        entriesSeen += 1;
        if (entriesSeen > KNOWLEDGE_LIMITS.entries) {
          truncated = true;
          stopped = true;
          return;
        }
        if (entry.isSymbolicLink()) continue;
        const pathInDocs = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
        if (entry.isDirectory()) {
          if (isSkippedKnowledgeDirectory(entry.name)) continue;
          if (depth >= KNOWLEDGE_LIMITS.depth) {
            truncated = true;
            continue;
          }
          await walk(join(directory, entry.name), pathInDocs, depth + 1);
        } else if (entry.isFile() && isKnowledgeDocFile(entry.name)) {
          if (files.length >= KNOWLEDGE_LIMITS.docs) {
            // 到篇数上限：整个清点停下（不再往别的目录里走）。
            truncated = true;
            stopped = true;
            return;
          }
          files.push({ absolutePath: join(directory, entry.name), pathInDocs });
        }
      }
    };
    await walk(docsDir, "", 1);

    const previous = this.cache.get(docsDir) ?? new Map<string, CachedDoc>();
    const next = new Map<string, CachedDoc>();
    let cursor = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const file = files[cursor];
        cursor += 1;
        if (file === undefined) return;
        const entry = await this.read(file.absolutePath, file.pathInDocs, previous.get(file.pathInDocs));
        if (entry !== null) next.set(file.pathInDocs, entry);
      }
    };
    await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, files.length) }, () => worker()));
    this.remember(docsDir, next);

    const ended = endedRequirements([...next.values()].map((entry) => entry.meta));
    const docs: KnowledgeDocDto[] = [];
    const details = new Map<string, DocDetails>();
    for (const file of files) {
      const entry = next.get(file.pathInDocs);
      if (entry === undefined) continue;
      const { meta } = entry;
      details.set(docsPath === "." ? file.pathInDocs : `${docsPath}/${file.pathInDocs}`, { ownsRequirement: meta.ownsRequirement, declaredAt: meta.declaredAt });
      const inherits = meta.requirementKey !== null && knowledgeLifecycleOfType(meta.docType) === "process" && ended.has(meta.requirementKey);
      docs.push({
        path: docsPath === "." ? file.pathInDocs : `${docsPath}/${file.pathInDocs}`,
        title: meta.title,
        docType: meta.docType,
        typeInferred: meta.typeInferred,
        lifecycle: meta.lifecycle,
        status: meta.status,
        ended: isEndedStatus(meta.status) || inherits,
        requirementKey: meta.requirementKey,
        chars: meta.chars,
        lines: meta.lines,
        modifiedAt: entry.modifiedAt,
        hasFrontmatter: meta.hasFrontmatter,
      });
    }
    return { docs, truncated, unreadable: files.length - next.size, details, endedRequirements: ended };
  }

  /** 记下这个目录的解析结果；只留最近清点过的几个目录（换了知识库位置、换了项目，旧的不一直占着内存）。 */
  private remember(docsDir: string, entries: Map<string, CachedDoc>): void {
    this.cache.delete(docsDir);
    this.cache.set(docsDir, entries);
    while (this.cache.size > CACHED_DIRECTORIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  /** 读一篇并解析；文件没动用缓存。读不了（刚被删、没权限）跳过这一篇。 */
  private async read(absolutePath: string, pathInDocs: string, cached: CachedDoc | undefined): Promise<CachedDoc | null> {
    try {
      const info = await stat(absolutePath);
      const modifiedAt = Math.round(info.mtimeMs);
      const changedAt = Math.round(info.ctimeMs);
      if (cached !== undefined && cached.modifiedAt === modifiedAt && cached.changedAt === changedAt && cached.size === info.size) return cached;
      const handle = await open(absolutePath, "r");
      try {
        // 特别大的文件只读前面一段认清点信息，字数与行数按比例估（KNOWLEDGE_LIMITS.parseBytes）。
        const length = Math.min(info.size, KNOWLEDGE_LIMITS.parseBytes);
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, 0);
        const text = buffer.subarray(0, bytesRead).toString("utf8");
        const meta = parseDocMeta(pathInDocs, text);
        const scale = bytesRead > 0 && info.size > bytesRead ? info.size / bytesRead : 1;
        return {
          modifiedAt,
          changedAt,
          size: info.size,
          meta: scale === 1 ? meta : { ...meta, chars: Math.round(meta.chars * scale), lines: Math.round(meta.lines * scale) },
        };
      } finally {
        await handle.close();
      }
    } catch {
      return null;
    }
  }
}

/**
 * 哪些需求算「已结束」（KR6：过程文档跟着它的需求文档）。一条需求的状态看它的需求文档：
 * 优先看「自己的 id 就是这个标识」的那些；没有这样的，再看按文件名等关联到它的需求类文档。
 * 有好几篇时全部已结束才算已结束（主需求交付了、补充需求还在做，不算结束）；一篇带状态的都没有就不算。
 */
function endedRequirements(metas: readonly DocMeta[]): Set<string> {
  const own = new Map<string, string[]>();
  const linked = new Map<string, string[]>();
  for (const meta of metas) {
    if (meta.docType !== "requirement" || meta.lifecycle !== "process" || meta.requirementKey === null || meta.status === null) continue;
    const target = meta.ownsRequirement ? own : linked;
    target.set(meta.requirementKey, [...(target.get(meta.requirementKey) ?? []), meta.status]);
  }
  const ended = new Set<string>();
  for (const key of new Set([...own.keys(), ...linked.keys()])) {
    const statuses = own.get(key) ?? linked.get(key) ?? [];
    if (statuses.length > 0 && statuses.every((status) => isEndedStatus(status))) ended.add(key);
  }
  return ended;
}
