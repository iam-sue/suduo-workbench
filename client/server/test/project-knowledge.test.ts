import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  KNOWLEDGE_LIMITS,
  normalizeRequirementKey,
  type AgentRuntime,
  type ApproveResult,
  type KnowledgeDocDto,
  type ProjectKnowledgeResponse,
  type RuntimeEventDraft,
  type StartThreadResult,
  type StartTurnInput,
  type StartTurnResult,
} from "@suduo/client-contracts";
import { ApiError } from "../src/application/api-error.js";
import { inferDocType, isEndedStatus, parseDocMeta, parseFrontmatter } from "../src/application/knowledge/doc-meta.js";
import { KnowledgeScanner } from "../src/application/knowledge/knowledge-scanner.js";
import { ProjectKnowledgeService, normalizeDocsPath } from "../src/application/knowledge/project-knowledge-service.js";
import { openBetterSqlite3Database } from "../src/infrastructure/db/better-sqlite3-database.js";
import { runMigrations } from "../src/infrastructure/db/migration-runner.js";
import { ProjectKnowledgeSettingsRepository } from "../src/infrastructure/db/repositories/project-knowledge-settings-repository.js";
import { createMinimalHttpContext } from "./helpers/minimal-http-context.js";

/** 项目知识库的清点与关联（ADR-0028 修订注记；需求「项目记忆、知识库与工作方式」K2-1；迁移 034）。 */

const PROJECT = "proj-1";
const temporaryPaths: string[] = [];
const closers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const path of temporaryPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

/** 在临时目录里摆一个项目：`files` 是相对路径 → 内容。返回真实路径（macOS 的临时目录是符号链接）。 */
function project(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "suduo-knowledge-")));
  temporaryPaths.push(root);
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, ...path.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}

const doc = (fields: Record<string, string>, body = "正文\n") =>
  `---\n${Object.entries(fields)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n")}\n---\n\n${body}`;

function service(root: string | null) {
  const database = openBetterSqlite3Database(":memory:");
  closers.push(() => database.close());
  runMigrations(database);
  return new ProjectKnowledgeService({ settings: new ProjectKnowledgeSettingsRepository(database), rootOf: (projectId) => (projectId === PROJECT ? root : null) });
}

const byPath = (docs: readonly KnowledgeDocDto[]) => Object.fromEntries(docs.map((item) => [item.path, item]));

describe("文档头部与清点信息", () => {
  it("头部：只认顶格的 键: 值；去引号与行尾注释；BOM、CRLF、空头部都认；没关上的不算", () => {
    expect(parseFrontmatter('---\ntitle: "带 # 的标题"\nstatus: delivering   # 交付中\n  nested: 不认\nlist:\n  - a\nTitle: 后写的不盖前面的\n---\n正文')?.fields).toEqual({
      title: "带 # 的标题",
      status: "delivering",
      list: "",
    });
    expect(parseFrontmatter("\ufeff---\r\ndoc_type: adr\r\n---\r\n正文")?.fields).toEqual({ doc_type: "adr" });
    expect(parseFrontmatter("---\n---\n正文")).toEqual({ fields: {}, bodyStart: 8 });
    expect(parseFrontmatter("---\ntitle: 没关上\n正文")).toBeNull();
    expect(parseFrontmatter("# 没有头部\n---\n")).toBeNull();
  });

  it("异常内容不拖慢解析：头部的值或标题行里有很长一串空白（独立复核 H1）", () => {
    const spaces = " ".repeat(200_000);
    const started = Date.now();
    // 特别长的行整行不解析（不拿来当标题或状态）；正常长度的照常去掉行尾注释。
    expect(parseDocMeta("a.md", `---\ntitle: a${spaces}b\nstatus: x${spaces}# 注释\n---\n# 标题\n`)).toMatchObject({ status: null, title: "标题" });
    expect(parseDocMeta("a.md", `---\nstatus: x${" ".repeat(1_500)}# 注释\n---\n`).status).toBe("x");
    expect(parseDocMeta("a.md", `# a${spaces}b\n\n# 第二个标题\n`).title).toBe("第二个标题");
    expect(parseDocMeta("a.md", `# a${" ".repeat(1_500)}b #\n`).title).toHaveLength(300);
    expect(Date.now() - started).toBeLessThan(1_000);
    // 标题、状态都截短，不把一整行带进清点结果。
    expect(parseDocMeta("a.md", `---\ntitle: ${"长".repeat(5_000)}\n---\n`).title).toBe("a");
    expect(parseDocMeta("a.md", `---\ntitle: ${"长".repeat(900)}\nstatus: ${"s".repeat(500)}\n---\n`)).toMatchObject({ title: "长".repeat(300), status: "s".repeat(60) });
  });

  it("头部的边角：多行值当空；开头是分隔线的不算头部；闭合的井号去掉、C# 不动；四个反引号的围栏里嵌三个反引号", () => {
    expect(parseFrontmatter("---\ntitle: >\n  多行\nstatus: |-\n---\n")?.fields).toEqual({ title: "", status: "" });
    expect(parseFrontmatter("---\n\n上面是一条分隔线，不是头部。\nstatus: delivered\n---\n")).toBeNull();
    expect(parseDocMeta("02_需求设计/a.md", "---\n\n正文\nstatus: delivered\n---\n").status).toBeNull();
    expect(parseDocMeta("a.md", "# 用 C#\n").title).toBe("用 C#");
    expect(parseDocMeta("a.md", "# 标题 ##\n").title).toBe("标题");
    expect(parseDocMeta("a.md", "````md\n```\n# 围栏里的\n```\n````\n\n# 外面的\n").title).toBe("外面的");
    expect(parseDocMeta("a.md", "一行\n两行\n").lines).toBe(2);
    expect(parseDocMeta("a.md", "一行\n两行").lines).toBe(2);
  });

  it("标题：头部的 title → 第一个一级标题（代码块里的不算）→ 文件名", () => {
    expect(parseDocMeta("a.md", doc({ title: "头部标题" }, "# 正文标题\n")).title).toBe("头部标题");
    expect(parseDocMeta("a.md", "```\n# 代码里的\n```\n\n## 二级\n\n# 真正的标题 #\n").title).toBe("真正的标题");
    expect(parseDocMeta("02_需求设计/LK-1-发信.md", "没有标题\n").title).toBe("LK-1-发信");
  });

  it("类型：头部写的优先（别名归一）；没有按目录名推断；推不出是 other（KR3）", () => {
    expect(parseDocMeta("x/a.md", doc({ doc_type: "lessons" }))).toMatchObject({ docType: "lesson", typeInferred: false, lifecycle: "evergreen" });
    expect(parseDocMeta("x/a.md", doc({ doc_type: "technical-design" }))).toMatchObject({ docType: "technical_design", lifecycle: "process" });
    expect(parseDocMeta("01_架构设计/a.md", doc({ doc_type: "不认识的" }))).toMatchObject({ docType: "architecture", typeInferred: true });
    expect(inferDocType(["02_需求设计"], "a.md")).toBe("requirement");
    expect(inferDocType(["02_需求设计", "LK-14-附件"], "补正说明.md")).toBe("requirement");
    expect(inferDocType(["03_开发计划"], "发信-技术设计.md")).toBe("technical_design");
    expect(inferDocType(["03_开发计划"], "接手工作安排.md")).toBe("plan");
    expect(inferDocType(["03_plans"], "task-breakdown.md")).toBe("dev_task");
    expect(inferDocType(["04_module-specs"], "auth.md")).toBe("module_spec");
    expect(inferDocType(["05_接口文档"], "a.md")).toBe("interface_doc");
    expect(inferDocType(["api"], "a.md")).toBe("interface_doc");
    expect(inferDocType(["06_经验沉淀"], "a.md")).toBe("lesson");
    expect(inferDocType(["06_decisions"], "a.md")).toBe("adr");
    expect(inferDocType(["08_数据报表"], "a.md")).toBe("report");
    expect(inferDocType([], "00_项目总览.md")).toBe("project_overview");
    expect(inferDocType([], "README.md")).toBe("project_overview");
    expect(inferDocType([], "00_文档地图.md")).toBe("other");
    expect(inferDocType(["misc"], "a.md")).toBe("other");
    // 英文按整词：capital 里的 api、explanation 里的 plan、perspectives 里的 spec 都不算（复核 L1）。
    expect(inferDocType(["capital"], "a.md")).toBe("other");
    expect(inferDocType(["explanation"], "a.md")).toBe("other");
    expect(inferDocType(["perspectives"], "a.md")).toBe("other");
    expect(inferDocType(["design"], "auth-flow.md")).toBe("technical_design");
    expect(inferDocType(["03_plans"], "auth-design.md")).toBe("technical_design");
  });

  it("归档目录下的算归档，_模板_ 开头的是模板；都不改它本来的类型", () => {
    expect(parseDocMeta("99_归档/2026-初版/01_架构设计/总架构.md", doc({ doc_type: "architecture" }))).toMatchObject({ docType: "architecture", lifecycle: "archived" });
    expect(parseDocMeta("02_需求设计/_模板_需求.md", doc({ doc_type: "requirement", status: "drafting" }))).toMatchObject({ lifecycle: "template" });
    expect(parseDocMeta("02_requirements/_template_requirement.md", "x").lifecycle).toBe("template");
    // 名字里带「归档」「archive」的功能目录不是归档目录；去掉序号后整个名字是它才算。
    expect(parseDocMeta("02_需求设计/LK-20-邮件归档功能/补充说明.md", "x").lifecycle).toBe("process");
    expect(parseDocMeta("features/archive-search/README.md", "x").lifecycle).toBe("other");
    expect(parseDocMeta("99-archive/old.md", "x").lifecycle).toBe("archived");
    expect(parseDocMeta("Archived/old.md", "x").lifecycle).toBe("archived");
  });

  it("关联的需求（KR5）：头部的几个字段 → 需求文档自己的 id → 过程文档的文件名；常青文档的文件名不看", () => {
    const key = (path: string, fields: Record<string, string>) => parseDocMeta(path, doc(fields)).requirementKey;
    expect(key("03_开发计划/a.md", { doc_type: "technical_design", requirement_id: "lk-12" })).toBe("LK-12");
    expect(key("03_开发计划/a.md", { doc_type: "technical_design", related_requirement: "见 REQ-003 与 LK-9" })).toBe("REQ-3");
    expect(key("02_需求设计/a.md", { doc_type: "requirement", id: "LK-12" })).toBe("LK-12");
    // 技术设计自己的 id（LK-12-TD-B1）不是需求编号；有 requirement_id 时以它为准，没有时看文件名。
    expect(key("03_开发计划/LK-52-慢SQL-技术设计-批B.md", { doc_type: "technical_design", id: "LK-52-TD-B" })).toBe("LK-52");
    expect(key("02_需求设计/REQ-1-ATS岗位自动同步.md", {})).toBe("REQ-1");
    expect(key("02_需求设计/LK-14-附件/补正说明.md", {})).toBeNull();
    // 没有编号的需求：头部写的标识原样用（把同一条需求的文档归到一起）。
    expect(key("02_需求设计/岗位列表排序优化.md", { doc_type: "requirement", id: "岗位列表排序优化-首页与jobs" })).toBe("岗位列表排序优化-首页与jobs");
    expect(key("03_开发计划/岗位列表排序优化-技术设计.md", { doc_type: "technical_design", requirement_id: "岗位列表排序优化-首页与jobs" })).toBe("岗位列表排序优化-首页与jobs");
    // 常青文档：文件名像编号也不算（ADR-0028 不是需求）；头部明写的才算。
    expect(key("06_决策记录/ADR-0028-项目知识以仓库为准.md", { doc_type: "adr", id: "ADR-0028" })).toBeNull();
    expect(key("01_架构设计/HTTP-2-迁移.md", { doc_type: "architecture" })).toBeNull();
    expect(key("01_架构设计/a.md", { doc_type: "architecture", requirement: "LK-7" })).toBe("LK-7");
    // 连字符拼起来的标识串不是编号，不从里面抠一段出来（复核 M1）：原样用。
    expect(key("02_需求设计/a.md", { doc_type: "requirement", id: "suduo-lark-record-comments-001" })).toBe("suduo-lark-record-comments-001");
    expect(key("03_开发计划/a.md", { doc_type: "technical_design", requirement_id: "suduo-v2-rooms-shared-agent-001" })).toBe("suduo-v2-rooms-shared-agent-001");
    expect(key("02_需求设计/a.md", { doc_type: "requirement", id: "REQ-2026-11-13-导出" })).toBe("REQ-2026-11-13-导出");
    expect(key("02_需求设计/a.md", { doc_type: "requirement", id: "req_user_login_2" })).toBe("req_user_login_2");
    expect(key("03_开发计划/a.md", { doc_type: "technical_design", requirement_id: "[LK-1, LK-2]" })).toBe("LK-1");
    // 需求文档先看自己的 id：它引用别的需求（related_requirement）不改变它是哪条需求（复核 M2）。
    expect(parseDocMeta("02_需求设计/a.md", doc({ doc_type: "requirement", id: "LK-13", related_requirement: "LK-12" }))).toMatchObject({ requirementKey: "LK-13", ownsRequirement: true });
    expect(parseDocMeta("02_需求设计/LK-12-补充.md", doc({ doc_type: "requirement" }))).toMatchObject({ requirementKey: "LK-12", ownsRequirement: false });
    // 认不出类型的文档也看文件名开头（复核 L5）；常青的不看。
    expect(key("LK-12-调研.md", {})).toBe("LK-12");
    // 文件名里不在开头的、没有数字的不算。
    expect(key("02_需求设计/CI-CD流水线.md", {})).toBeNull();
    expect(key("02_需求设计/2026-11-01-安全防护.md", {})).toBeNull();
  });

  it("需求编号的归一；已结束的状态", () => {
    expect(normalizeRequirementKey(" lk-012 ")).toBe("LK-12");
    expect(normalizeRequirementKey("REQ-1")).toBe("REQ-1");
    for (const bad of ["12", "LK12", "LK-", "LK-1-2", "需求-1", "", null, 12, "TOOLONGPREFIX-1"]) expect(normalizeRequirementKey(bad)).toBeNull();
    expect(["delivered", "Cancelled", "done", "superseded", "completed", "delivered (2026-10-01)", "Superseded by ADR-0012", "已交付", "已取消（重复）"].every((status) => isEndedStatus(status))).toBe(true);
    expect(["delivering", "planning", "drafting", "accepted", "交付中", "donation", "未完成", null].some((status) => isEndedStatus(status))).toBe(false);
  });
});

describe("清点知识库目录", () => {
  it("只清点 Markdown；跳过以 . 开头的目录、node_modules、符号链接；路径相对项目目录", async () => {
    const root = project({
      "docs/00_项目总览.md": doc({ doc_type: "project_overview", title: "总览" }),
      "docs/01_架构设计/总架构.md": doc({ doc_type: "architecture" }, "# 总架构\n\n内容\n"),
      "docs/02_需求设计/LK-1-发信.md": doc({ id: "LK-1", doc_type: "requirement", status: "delivered", title: "发信" }),
      "docs/02_需求设计/图.png": "不是文档",
      "docs/.ccb/index.md": "不清点",
      "docs/node_modules/pkg/README.md": "不清点",
      "outside/secret.md": "目录之外",
    });
    symlinkSync(join(root, "outside"), join(root, "docs", "linked"));
    symlinkSync(join(root, "outside", "secret.md"), join(root, "docs", "linked-file.md"));
    const { docs, truncated } = await new KnowledgeScanner().scan(join(root, "docs"), "docs");
    expect(truncated).toBe(false);
    expect(docs.map((item) => item.path)).toEqual(["docs/00_项目总览.md", "docs/01_架构设计/总架构.md", "docs/02_需求设计/LK-1-发信.md"]);
    expect(byPath(docs)["docs/01_架构设计/总架构.md"]).toMatchObject({ title: "总架构", docType: "architecture", lifecycle: "evergreen", hasFrontmatter: true, status: null, ended: false });
    expect(byPath(docs)["docs/02_需求设计/LK-1-发信.md"]).toMatchObject({ requirementKey: "LK-1", status: "delivered", ended: true });
    // 知识库就是项目目录本身（位置写成 .）：路径不带前缀。
    const whole = await new KnowledgeScanner().scan(root, ".");
    expect(whole.docs.map((item) => item.path)).toContain("outside/secret.md");
    expect(whole.docs.map((item) => item.path)).toContain("docs/00_项目总览.md");
  });

  it("过程文档跟着它的需求文档算「已结束」（KR6）；没有状态的按进行中；常青文档不跟", async () => {
    const root = project({
      "docs/02_需求设计/LK-1-发信.md": doc({ id: "LK-1", doc_type: "requirement", status: "delivered" }),
      "docs/03_开发计划/LK-1-发信-技术设计.md": doc({ doc_type: "technical_design", requirement_id: "LK-1" }),
      "docs/03_开发计划/LK-1-汇报.md": doc({ doc_type: "report", requirement_id: "LK-1", status: "draft" }),
      "docs/02_需求设计/LK-2-搜索.md": doc({ id: "LK-2", doc_type: "requirement", status: "delivering" }),
      "docs/03_开发计划/LK-2-搜索-技术设计.md": doc({ doc_type: "technical_design", requirement_id: "LK-2" }),
      "docs/02_需求设计/排序优化.md": doc({ id: "排序优化", doc_type: "requirement", status: "cancelled" }),
      "docs/03_开发计划/排序优化-技术设计.md": doc({ doc_type: "technical_design", requirement_id: "排序优化" }),
      "docs/03_开发计划/孤儿-技术设计.md": doc({ doc_type: "technical_design" }),
      "docs/01_架构设计/发信架构.md": doc({ doc_type: "architecture", requirement: "LK-1" }),
      "docs/07_决策记录/ADR-0001-旧决定.md": doc({ doc_type: "adr", status: "superseded" }),
    });
    const docs = byPath((await new KnowledgeScanner().scan(join(root, "docs"), "docs")).docs);
    expect(docs["docs/03_开发计划/LK-1-发信-技术设计.md"]).toMatchObject({ status: null, ended: true, requirementKey: "LK-1" });
    expect(docs["docs/03_开发计划/LK-1-汇报.md"]?.ended).toBe(true);
    expect(docs["docs/03_开发计划/LK-2-搜索-技术设计.md"]?.ended).toBe(false);
    expect(docs["docs/03_开发计划/排序优化-技术设计.md"]).toMatchObject({ ended: true, requirementKey: "排序优化" });
    expect(docs["docs/03_开发计划/孤儿-技术设计.md"]).toMatchObject({ ended: false, requirementKey: null });
    expect(docs["docs/01_架构设计/发信架构.md"]).toMatchObject({ ended: false, requirementKey: "LK-1" });
    expect(docs["docs/07_决策记录/ADR-0001-旧决定.md"]?.ended).toBe(true);
  });

  it("同一条需求有好几篇需求文档：以「自己的 id 就是它」的那篇为准，都结束才算结束（复核 M2）", async () => {
    const root = project({
      // 补充需求（按文件名关联）还在起草，主需求（自己的 id）已交付：技术设计跟主需求走。
      "docs/02_需求设计/LK-1-发信-补充.md": doc({ doc_type: "requirement", status: "drafting" }),
      "docs/02_需求设计/LK-1-发信.md": doc({ id: "LK-1", doc_type: "requirement", status: "delivered" }),
      "docs/03_开发计划/LK-1-发信-技术设计.md": doc({ doc_type: "technical_design", requirement_id: "LK-1" }),
      // 两篇都声明自己是 LK-2：一篇交付、一篇还在做，不算结束。
      "docs/02_需求设计/LK-2-一期.md": doc({ id: "LK-2", doc_type: "requirement", status: "delivered" }),
      "docs/02_需求设计/LK-2-二期.md": doc({ id: "LK-2", doc_type: "requirement", status: "delivering" }),
      "docs/03_开发计划/LK-2-技术设计.md": doc({ doc_type: "technical_design", requirement_id: "LK-2" }),
      // LK-13 引用了 LK-12：各归各的需求，状态不串。
      "docs/02_需求设计/LK-12-安全.md": doc({ id: "LK-12", doc_type: "requirement", status: "delivering" }),
      "docs/02_需求设计/LK-13-收尾.md": doc({ id: "LK-13", doc_type: "requirement", status: "delivered", related_requirement: "LK-12" }),
      "docs/03_开发计划/LK-13-技术设计.md": doc({ doc_type: "technical_design", requirement_id: "LK-13" }),
      "docs/03_开发计划/LK-12-技术设计.md": doc({ doc_type: "technical_design", requirement_id: "LK-12" }),
    });
    const docs = byPath((await new KnowledgeScanner().scan(join(root, "docs"), "docs")).docs);
    expect(docs["docs/03_开发计划/LK-1-发信-技术设计.md"]?.ended).toBe(true);
    expect(docs["docs/03_开发计划/LK-2-技术设计.md"]?.ended).toBe(false);
    expect(docs["docs/03_开发计划/LK-13-技术设计.md"]?.ended).toBe(true);
    expect(docs["docs/03_开发计划/LK-12-技术设计.md"]?.ended).toBe(false);
  });

  it("同时来的几次清点合并成一次；到目录项预算就整体停下并写明（复核 M4）", async () => {
    const root = project({ "docs/a.md": "# A\n", "docs/b/c.md": "# C\n" });
    const scanner = new KnowledgeScanner();
    const first = scanner.scan(join(root, "docs"), "docs");
    expect(scanner.scan(join(root, "docs"), "docs")).toBe(first);
    expect((await first).docs).toHaveLength(2);
    expect(scanner.scan(join(root, "docs"), "docs")).not.toBe(first);
    expect(KNOWLEDGE_LIMITS.entries).toBeGreaterThan(KNOWLEDGE_LIMITS.docs);
  });

  it("文件没动用缓存；改了重新读；删了不再出现", async () => {
    const root = project({ "docs/a.md": doc({ title: "第一版" }), "docs/b.md": "# B\n" });
    const scanner = new KnowledgeScanner();
    const docsDir = join(root, "docs");
    expect((await scanner.scan(docsDir, "docs")).docs.map((item) => item.title)).toEqual(["第一版", "B"]);
    writeFileSync(join(docsDir, "a.md"), doc({ title: "第二版，长度也变了" }));
    utimesSync(join(docsDir, "a.md"), new Date(), new Date(Date.now() + 5_000));
    rmSync(join(docsDir, "b.md"));
    expect((await scanner.scan(docsDir, "docs")).docs.map((item) => item.title)).toEqual(["第二版，长度也变了"]);
  });

  it("超过层数上限的目录不进去，写明没清点完（KR8）", async () => {
    const deep = Array.from({ length: KNOWLEDGE_LIMITS.depth + 1 }, (_, index) => `d${String(index)}`).join("/");
    const root = project({ "docs/top.md": "# 顶层\n", [`docs/${deep}/deep.md`]: "# 太深\n" });
    const result = await new KnowledgeScanner().scan(join(root, "docs"), "docs");
    expect(result.truncated).toBe(true);
    expect(result.docs.map((item) => item.path)).toEqual(["docs/top.md"]);
  });
});

describe("知识库服务", () => {
  it("没关联本机目录、目录里没有知识库：给状态，不报错（KR1）", async () => {
    const unmapped = await service(null).overview(PROJECT);
    expect(unmapped).toMatchObject({ settings: { enabled: true, docsPath: "docs" }, location: { state: "unmapped", projectRoot: null, versionControlled: null }, docs: [], truncated: false });
    const root = project({ "README.md": "# 没有 docs\n" });
    expect((await service(root).overview(PROJECT)).location).toEqual({ state: "missing", projectRoot: root, versionControlled: null });
  });

  it("清点、改位置；知识库位置经符号链接指到项目目录之外的不认", async () => {
    const root = project({ "docs/a.md": "# A\n", "kb/notes/b.md": "# B\n", "docs-file": "不是目录" });
    const outside = project({ "x.md": "# 外面\n" });
    symlinkSync(outside, join(root, "escape"));
    const knowledge = service(root);
    expect((await knowledge.overview(PROJECT)).docs.map((item) => item.path)).toEqual(["docs/a.md"]);
    expect(knowledge.saveSettings(PROJECT, { docsPath: "./kb/" })).toEqual({ enabled: true, docsPath: "kb" });
    expect((await knowledge.overview(PROJECT)).docs.map((item) => item.path)).toEqual(["kb/notes/b.md"]);
    for (const docsPath of ["escape", "docs-file", "nope"]) {
      knowledge.saveSettings(PROJECT, { docsPath });
      expect((await knowledge.overview(PROJECT)).location.state).toBe("missing");
    }
    expect(knowledge.saveSettings(PROJECT, { enabled: false, docsPath: "." })).toEqual({ enabled: false, docsPath: "." });
    expect((await knowledge.overview(PROJECT)).docs.map((item) => item.path).sort()).toEqual(["docs/a.md", "kb/notes/b.md"]);
  });

  it("知识库位置的校验：相对路径；绝对路径、带 ..、空的、类型不对的不收", () => {
    expect(normalizeDocsPath(" docs\\kb// ")).toBe("docs/kb");
    expect(normalizeDocsPath("./")).toBe(".");
    expect(normalizeDocsPath(".")).toBe(".");
    for (const bad of ["", "  ", "/abs", "C:\\docs", "../up", "docs/../x", "docs/./x", "a".repeat(KNOWLEDGE_LIMITS.docsPath + 1), 12, null, "a\u0000b"]) {
      expect(() => normalizeDocsPath(bad)).toThrow(ApiError);
    }
    const knowledge = service(null);
    expect(() => knowledge.saveSettings(PROJECT, { enabled: "yes" })).toThrow(ApiError);
    expect(() => knowledge.saveSettings(PROJECT, null)).toThrow(ApiError);
  });

  it("在不在版本管理里（KR7）：知识库目录或它的上级有 .git 才算", async () => {
    const root = project({ "docs/a.md": "# A\n", "repo/.git/HEAD": "ref: refs/heads/main\n", "repo/docs/b.md": "# B\n" });
    const knowledge = service(root);
    // 临时目录本身不在仓库里：工作区根不是仓库、docs 在各仓库之外的情况。
    expect((await knowledge.overview(PROJECT)).location.versionControlled).toBe(false);
    knowledge.saveSettings(PROJECT, { docsPath: "repo/docs" });
    expect((await knowledge.overview(PROJECT)).location).toEqual({ state: "ready", projectRoot: root, versionControlled: true });
  });

  it("读单篇：只读知识库目录里的 Markdown；越界、不是 Markdown、不存在都不读；太长只给前一部分", async () => {
    const root = project({ "docs/a.md": "# A\n\n正文\n", "docs/图.png": "x", "secret.md": "# 知识库之外\n", "docs/long.md": "长".repeat(KNOWLEDGE_LIMITS.previewChars + 10) });
    symlinkSync(join(root, "secret.md"), join(root, "docs", "link.md"));
    mkdirSync(join(root, "docs", ".private"));
    writeFileSync(join(root, "docs", ".private", "x.md"), "# 不清点的\n");
    mkdirSync(join(root, "docs", "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(root, "docs", "node_modules", "pkg", "README.md"), "# 依赖里的\n");
    writeFileSync(join(root, "docs", "secret.txt"), "TOKEN=abc\n");
    symlinkSync(join(root, "docs", "secret.txt"), join(root, "docs", "alias.md"));
    symlinkSync(join(root, "docs", "a.md"), join(root, "docs", "inner-link.md"));
    const knowledge = service(root);
    expect(await knowledge.readDoc(PROJECT, "docs/a.md")).toEqual({ path: "docs/a.md", content: "# A\n\n正文\n", truncated: false });
    expect(await knowledge.readDoc(PROJECT, "./docs\\a.md")).toMatchObject({ path: "docs/a.md" });
    const long = await knowledge.readDoc(PROJECT, "docs/long.md");
    expect(long.truncated).toBe(true);
    expect(long.content).toHaveLength(KNOWLEDGE_LIMITS.previewChars);
    const status = async (path: unknown) => knowledge.readDoc(PROJECT, path).then(() => 200, (error: unknown) => (error instanceof ApiError ? error.statusCode : -1));
    expect(await status("secret.md")).toBe(400);
    expect(await status("docs/link.md")).toBe(400);
    expect(await status("docs/../secret.md")).toBe(400);
    expect(await status("/etc/hosts.md")).toBe(400);
    expect(await status("docs/图.png")).toBe(400);
    expect(await status("docs/nope.md")).toBe(404);
    // 清点跳过的目录、指到别的类型文件的符号链接，读单篇同样不读（复核 L3）。
    expect(await status("docs/.private/x.md")).toBe(400);
    expect(await status("docs/node_modules/pkg/README.md")).toBe(400);
    expect(await status("docs/alias.md")).toBe(400);
    expect(await status("docs/inner-link.md")).toBe(200);
    expect(await status("other/a.md")).toBe(400);
    expect(await status("")).toBe(400);
    expect(await status(undefined)).toBe(400);
    expect(await service(null).readDoc(PROJECT, "docs/a.md").then(() => 200, (error: unknown) => (error instanceof ApiError ? error.statusCode : -1))).toBe(404);
  });

  it("endedRequirementKeys（M5）：口径同 endedRequirements；未启用、没关联目录、目录缺失或清点出错返回空集合不抛", async () => {
    const root = project({
      // 主需求已交付，补充需求还在起草：按 own 为准 → 已结束。
      "docs/02_需求设计/LK-1-发信.md": doc({ id: "LK-1", doc_type: "requirement", status: "delivered" }),
      "docs/02_需求设计/LK-1-发信-补充.md": doc({ doc_type: "requirement", status: "drafting" }),
      // 两篇 own 一篇交付一篇进行中 → 不算结束。
      "docs/02_需求设计/LK-2-一期.md": doc({ id: "LK-2", doc_type: "requirement", status: "delivered" }),
      "docs/02_需求设计/LK-2-二期.md": doc({ id: "LK-2", doc_type: "requirement", status: "delivering" }),
      // 已取消 → 已结束。
      "docs/02_需求设计/REQ-3-取消.md": doc({ id: "REQ-3", doc_type: "requirement", status: "cancelled" }),
      // 无状态、归档、常青不计入。
      "docs/02_需求设计/LK-4-无状态.md": doc({ id: "LK-4", doc_type: "requirement" }),
      "docs/99_归档/LK-5-旧.md": doc({ id: "LK-5", doc_type: "requirement", status: "delivered" }),
      "docs/01_架构设计/LK-6-架构.md": doc({ doc_type: "architecture", requirement: "LK-6", status: "superseded" }),
    });
    const knowledge = service(root);
    expect([...(await knowledge.endedRequirementKeys(PROJECT))].sort()).toEqual(["LK-1", "REQ-3"]);

    // 知识库未启用：返回空集合。
    knowledge.saveSettings(PROJECT, { enabled: false });
    expect([...(await knowledge.endedRequirementKeys(PROJECT))]).toEqual([]);

    // 没关联本机目录：返回空集合。
    expect([...(await service(null).endedRequirementKeys(PROJECT))]).toEqual([]);

    // 目录不存在：返回空集合。
    const noDocsRoot = project({ "README.md": "# 无 docs\n" });
    expect([...(await service(noDocsRoot).endedRequirementKeys(PROJECT))]).toEqual([]);

    // 清点出错：返回空集合，不抛。
    const database = openBetterSqlite3Database(":memory:");
    closers.push(() => database.close());
    runMigrations(database);
    const brokenScanner = {
      scan: async () => {
        throw new Error("EIO");
      },
    } as unknown as KnowledgeScanner;
    const broken = new ProjectKnowledgeService({
      settings: new ProjectKnowledgeSettingsRepository(database),
      rootOf: () => root,
      scanner: brokenScanner,
    });
    expect([...(await broken.endedRequirementKeys(PROJECT))]).toEqual([]);
  });
});

class IdleRuntime implements AgentRuntime {
  readonly runtimeId = "codex-local";
  readonly runtimeKind = "codex";
  async startThread(): Promise<StartThreadResult> {
    const thread = { threadRef: { runtimeId: this.runtimeId, runtimeKind: this.runtimeKind, threadId: "thread-1" }, role: "primary", metadata: {} };
    return { primaryThread: thread, threads: [thread] };
  }
  async startTurn(input: StartTurnInput): Promise<StartTurnResult> {
    return { turnRef: { threadId: input.threadRef.threadId, turnId: "turn-1" }, acceptedAt: Date.now() };
  }
  async approve(): Promise<ApproveResult> {
    return { acknowledged: true };
  }
  async interrupt(): Promise<void> {
    return undefined;
  }
  async *subscribe(): AsyncIterable<RuntimeEventDraft> {
    yield* [];
  }
}

describe("本机接口 /api/v1/project-knowledge", () => {
  it("清点、改设置、读单篇", async () => {
    const root = project({ "docs/00_项目总览.md": doc({ doc_type: "project_overview", title: "总览" }, "# 总览\n"), "kb/a.md": "# A\n" });
    const context = createMinimalHttpContext(new IdleRuntime(), { projectKnowledge: service(root) });
    closers.push(() => context.close());
    const call = (method: "GET" | "PUT", url: string, body?: unknown) =>
      context.server.inject({
        method,
        url,
        headers: { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
      });
    const base = `/api/v1/project-knowledge/${PROJECT}`;
    const overview = (await call("GET", base)).json() as ProjectKnowledgeResponse;
    expect(overview.location.state).toBe("ready");
    expect(overview.docs).toMatchObject([{ path: "docs/00_项目总览.md", title: "总览", docType: "project_overview", lifecycle: "evergreen" }]);

    expect((await call("GET", `${base}/doc?path=${encodeURIComponent("docs/00_项目总览.md")}`)).json()).toMatchObject({ content: expect.stringContaining("# 总览") as string, truncated: false });
    expect((await call("GET", `${base}/doc`)).statusCode).toBe(400);
    expect((await call("GET", `${base}/doc?path=${encodeURIComponent("../x.md")}`)).statusCode).toBe(400);

    expect((await call("PUT", `${base}/settings`, { docsPath: "kb" })).json()).toEqual({ enabled: true, docsPath: "kb" });
    expect(((await call("GET", base)).json() as ProjectKnowledgeResponse).docs.map((item) => item.path)).toEqual(["kb/a.md"]);
    expect((await call("PUT", `${base}/settings`, { docsPath: "/abs" })).statusCode).toBe(400);
    // 别的项目（没关联本机目录）：给状态，不报错。
    expect(((await call("GET", "/api/v1/project-knowledge/proj-2")).json() as ProjectKnowledgeResponse).location.state).toBe("unmapped");
  });
});
