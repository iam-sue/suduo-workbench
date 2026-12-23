import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelInfo, Options, PermissionResult, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JsonValue, RuntimeEventDraft, ThreadRef } from "@suduo/client-contracts";
import { OMITTED_IMAGE_URL } from "../src/infrastructure/runtime/suduo-tool-item.js";
import { snippetDiff } from "../src/infrastructure/runtime/snippet-diff.js";
import { claudePermissionOptions, sameQueryShape, suDuoHookDecision } from "../src/infrastructure/runtime/claude/claude-permissions.js";
import { ClaudeRuntime, claudeEffort, describePermission, sessionRules, suDuoMcpToolName, type ClaudeSdk, type ClaudeSessionTitleInfo } from "../src/infrastructure/runtime/claude/claude-runtime.js";
import { ClaudeTurnTranslator, type TranslatedEvent } from "../src/infrastructure/runtime/claude/claude-translator.js";
import type { SuDuoToolGate } from "../src/infrastructure/mcp/tool-gate.js";
import { testToolConsent } from "./helpers/tool-consent.js";
import { ToolConsentService } from "../src/application/session-tools/tool-consent.js";

/** 多 Agent S3：Claude Code 运行时（ADR-0014，技术设计 2.4、4.1、4.2；S0 实测）。 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const stream = (event: Record<string, JsonValue>, parent: string | null = null) => ({ type: "stream_event", event, parent_tool_use_id: parent });
const assistant = (id: string, content: JsonValue[], extra: Record<string, JsonValue> = {}) => ({ type: "assistant", message: { id, content, usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 5 } }, parent_tool_use_id: null, ...extra });
const toolResult = (toolUseId: string, content: JsonValue, isError = false) => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content, is_error: isError }] }, parent_tool_use_id: null });
const success = { type: "result", subtype: "success", is_error: false, result: "ok", usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 5 }, modelUsage: { "claude-x": { contextWindow: 200000 } } };

function items(events: TranslatedEvent[], type: string): Record<string, JsonValue>[] {
  return events.filter((event) => event.type === type).map((event) => (event.payload as Record<string, JsonValue>)["item"] as Record<string, JsonValue>);
}

describe("Claude 消息翻译成 SuDuo 的条目", () => {
  const translator = () => {
    let now = 1_000;
    const t = new ClaudeTurnTranslator({ threadId: "th-1", cwd: "/repo", now: () => (now += 100) });
    t.beginTurn("turn-1");
    return t;
  };

  it("流式文字与思考：开始、增量、完成；回合结束带用量与结局", () => {
    const t = translator();
    const events = [
      stream({ type: "message_start", message: { id: "msg-1" } }),
      stream({ type: "content_block_start", index: 0, content_block: { type: "thinking" } }),
      stream({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "想一想" } }),
      stream({ type: "content_block_stop", index: 0 }),
      stream({ type: "content_block_start", index: 1, content_block: { type: "text" } }),
      stream({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "你好" } }),
      stream({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "，世界" } }),
      stream({ type: "content_block_stop", index: 1 }),
      assistant("msg-1", [{ type: "thinking", thinking: "想一想" }, { type: "text", text: "你好，世界" }]),
      success,
    ].flatMap((message) => t.translate(message));
    expect(events.filter((event) => event.type === "message.delta").map((event) => (event.payload as Record<string, JsonValue>)["text"])).toEqual(["你好", "，世界"]);
    expect(items(events, "item.completed")).toEqual([
      { type: "reasoning", id: "msg-1:0", summary: ["想一想"], content: [] },
      { type: "agentMessage", id: "msg-1:1", text: "你好，世界" },
    ]);
    // 已经流式给过的消息不再整段补出
    expect(items(events, "item.started").filter((item) => item["type"] === "agentMessage")).toHaveLength(1);
    const usage = events.find((event) => event.type === "usage.updated")!.payload as Record<string, JsonValue>;
    expect(usage["tokenUsage"]).toMatchObject({ last: { totalTokens: 105 }, total: { totalTokens: 105 }, modelContextWindow: 200000 });
    expect(events.at(-1)).toEqual({ type: "turn.completed", payload: { threadId: "th-1", turn: { id: "turn-1", status: "completed", error: null } } });
    expect(t.activeTurnId).toBeNull();
  });

  it("工具：命令、查看、改文件、SuDuo 工具、其他 MCP、计划；ToolSearch 不显示", () => {
    const t = translator();
    const events = [
      assistant("msg-2", [
        { type: "tool_use", id: "tu-bash", name: "Bash", input: { command: "pnpm test" } },
        { type: "tool_use", id: "tu-read", name: "Read", input: { file_path: "/repo/src/a.ts" } },
        { type: "tool_use", id: "tu-edit", name: "Edit", input: { file_path: "/repo/src/a.ts", old_string: "a\nb\nc", new_string: "a\nB\nc" } },
        { type: "tool_use", id: "tu-suduo", name: "mcp__suduo__attachment_view", input: { attachmentId: "x" } },
        { type: "tool_use", id: "tu-gh", name: "mcp__github__get_issue", input: { n: 1 } },
        { type: "tool_use", id: "tu-todo", name: "TodoWrite", input: { todos: [{ content: "写测试", status: "in_progress" }, { content: "提交", status: "pending" }] } },
        { type: "tool_use", id: "tu-search", name: "ToolSearch", input: { query: "suduo" } },
      ]),
      toolResult("tu-bash", "1 failed", true),
      toolResult("tu-read", "file body"),
      toolResult("tu-edit", "ok"),
      toolResult("tu-suduo", [{ type: "text", text: "附件" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBOR" } }]),
      toolResult("tu-gh", [{ type: "text", text: "issue" }]),
      toolResult("tu-search", "loaded"),
    ].flatMap((message) => t.translate(message));
    expect(items(events, "item.started").map((item) => item["type"])).toEqual(["commandExecution", "commandExecution", "fileChange", "dynamicToolCall", "mcpToolCall"]);
    const plan = events.find((event) => event.type === "plan.updated")!.payload as Record<string, JsonValue>;
    expect(plan["plan"]).toEqual([{ step: "写测试", status: "inProgress" }, { step: "提交", status: "pending" }]);
    const done = items(events, "item.completed");
    expect(done[0]).toMatchObject({ type: "commandExecution", command: "pnpm test", cwd: "/repo", status: "failed", exitCode: 1, aggregatedOutput: "1 failed" });
    expect(done[1]).toMatchObject({ type: "commandExecution", commandActions: [{ type: "read", name: "a.ts", path: "/repo/src/a.ts" }], aggregatedOutput: null, status: "completed" });
    expect(done[2]).toMatchObject({ type: "fileChange", status: "completed", changes: [{ path: "/repo/src/a.ts", kind: { type: "update", move_path: null } }] });
    expect(String((done[2]!["changes"] as Array<Record<string, JsonValue>>)[0]!["diff"])).toContain("-b\n+B");
    expect(done[3]).toEqual({
      type: "dynamicToolCall",
      id: "tu-suduo",
      namespace: null,
      tool: "suduo_attachment_view",
      arguments: { attachmentId: "x" },
      status: "completed",
      contentItems: [{ type: "inputText", text: "附件" }, { type: "inputImage", imageUrl: OMITTED_IMAGE_URL }],
      success: true,
      durationMs: expect.any(Number) as unknown as JsonValue,
    });
    expect(done[4]).toMatchObject({ type: "mcpToolCall", server: "github", tool: "get_issue", status: "completed", error: null });
    expect(done).toHaveLength(5);
  });

  it("用户拒绝的调用记为 declined；子 Agent 内部的消息不展开", () => {
    const t = translator();
    t.translate(assistant("m", [{ type: "tool_use", id: "tu-1", name: "Bash", input: { command: "rm -rf build" } }]));
    t.markDeclined("tu-1");
    expect(items(t.translate(toolResult("tu-1", "The user declined this action.", true)), "item.completed")[0]).toMatchObject({ status: "declined" });
    expect(t.translate(stream({ type: "content_block_start", index: 0, content_block: { type: "text" } }, "tu-task"))).toEqual([]);
    expect(t.translate({ ...assistant("sub", [{ type: "text", text: "inner" }]), parent_tool_use_id: "tu-task" })).toEqual([]);
  });

  it("发过中断后 error_during_execution 记为 interrupted；其他错误记为失败并带说明", () => {
    const t = translator();
    t.markInterruptRequested();
    expect(t.translate({ ...success, subtype: "error_during_execution", is_error: true, errors: [] }).at(-1)).toMatchObject({ payload: { turn: { status: "interrupted", error: null } } });
    t.beginTurn("turn-2");
    expect(t.translate({ ...success, subtype: "error_max_turns", is_error: true, result: undefined, errors: ["max turns reached"] } as never).at(-1)).toMatchObject({
      payload: { turn: { id: "turn-2", status: "failed", error: { message: "max turns reached" } } },
    });
  });

  it("登录失效：报错并记下；SuDuo 工具服务没连上：提醒；没流式的文字整段补出", () => {
    const t = translator();
    const auth = t.translate(assistant("m", [{ type: "text", text: "Invalid API key · Please run /login" }], { error: "authentication_failed" }));
    expect(auth).toEqual([{ type: "runtime.error", payload: { message: "Invalid API key · Please run /login", code: "authentication_failed" } }]);
    expect(t.authFailed).toBe(true);
    expect(t.translate({ type: "system", subtype: "init", model: "claude-x", mcp_servers: [{ name: "suduo", status: "failed" }] })[0]).toMatchObject({ type: "runtime.warning" });
    expect(t.model).toBe("claude-x");
    expect(items(t.translate(assistant("m2", [{ type: "text", text: "整段" }])), "item.completed")).toEqual([{ type: "agentMessage", id: "m2:0", text: "整段" }]);
  });

  it("实际模型：init 报一次，之后以回复里带的为准（换了才报）；本地合成的消息、报错消息不算（A4）", () => {
    const t = translator();
    const settings = (events: TranslatedEvent[]) => events.filter((event) => event.type === "thread.settings-updated").map((event) => event.payload);
    expect(settings(t.translate({ type: "system", subtype: "init", model: "claude-opus-9", mcp_servers: [] }))).toEqual([{ threadId: "th-1", threadSettings: { model: "claude-opus-9" } }]);
    expect(settings(t.translate(assistant("a", [{ type: "text", text: "x" }], {}) as never))).toEqual([]);
    expect(settings(t.translate({ ...assistant("b", [{ type: "text", text: "x" }]), message: { id: "b", model: "claude-opus-9", content: [] } }))).toEqual([]);
    expect(settings(t.translate({ ...assistant("c", []), message: { id: "c", model: "<synthetic>", content: [{ type: "text", text: "No response requested." }] } }))).toEqual([]);
    expect(settings(t.translate({ ...assistant("d", [], { error: "model_not_found" }), message: { id: "d", model: "claude-nope", content: [{ type: "text", text: "There's an issue with the selected model" }] } }))).toEqual([]);
    expect(settings(t.translate({ ...assistant("e", []), message: { id: "e", model: "claude-sonnet-9", content: [] } }))).toEqual([{ threadId: "th-1", threadSettings: { model: "claude-sonnet-9" } }]);
    expect(t.model).toBe("claude-sonnet-9");
    // 子 Agent 的回复不算
    expect(settings(t.translate({ ...assistant("f", []), message: { id: "f", model: "claude-haiku-9", content: [] }, parent_tool_use_id: "tu-task" }))).toEqual([]);
  });

  it("收口时没回结果的工具不编结果（时间线按回合结局收口）、下一回合不再认它；闲下来收口记完成；Agent 自己继续的回合带 trigger", () => {
    const t = translator();
    t.translate(assistant("m", [{ type: "tool_use", id: "tu-1", name: "Bash", input: { command: "sleep 9" } }]));
    const aborted = t.abortTurn("Claude Code exited");
    expect(items(aborted, "item.completed")).toEqual([]);
    expect(aborted.at(-1)).toMatchObject({ type: "turn.completed", payload: { turn: { status: "failed" } } });
    expect(t.endTurn()).toEqual([]);
    expect(t.beginTurn("turn-2", "agent")[0]).toMatchObject({ type: "turn.started", payload: { turn: { id: "turn-2", status: "inProgress", trigger: "agent" } } });
    expect(t.translate(toolResult("tu-1", "迟到的结果"))).toEqual([]);
    const ended = t.endTurn();
    expect(ended.at(-1)).toMatchObject({ type: "turn.completed", payload: { turn: { id: "turn-2", status: "completed", error: null } } });
  });

  it("进程断开时收口：未完成的文字补完，回合失败", () => {
    const t = translator();
    t.translate(stream({ type: "message_start", message: { id: "m" } }));
    t.translate(stream({ type: "content_block_start", index: 0, content_block: { type: "text" } }));
    t.translate(stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "半句" } }));
    const events = t.abortTurn("Claude Code exited");
    expect(items(events, "item.completed")).toEqual([{ type: "agentMessage", id: "m:0", text: "半句" }]);
    expect(events.at(-1)).toMatchObject({ payload: { turn: { status: "failed", error: { message: "Claude Code exited" } } } });
  });
});

describe("权限档位与审批卡", () => {
  it("四档映射；SuDuo 工具不再整体放行（只读档除外，C1-2）；只读只加载用户级设置、关 hooks、只用 SuDuo 的 MCP、禁写", () => {
    // 询问 / 自动 / 完全访问：SuDuo 工具交给 canUseTool 按只读 / 写判定（ADR-0020）
    expect(claudePermissionOptions("ask")).toMatchObject({ permissionMode: "default", settingSources: ["user", "project", "local"], strictMcpConfig: false, allowedTools: [] });
    expect(claudePermissionOptions("full").allowedTools).not.toContain("mcp__suduo");
    expect(claudePermissionOptions("auto")).toMatchObject({ permissionMode: "acceptEdits" });
    // 自动档：命令在沙箱里跑、不再逐条问；SuDuo 的密钥目录、受保护目录配成沙箱的拒读 / 拒写（只靠 Read / Edit 拒绝规则挡不住命令行，实测）。
    expect(claudePermissionOptions("auto", { dirs: ["/data/secrets"], files: ["/data/cloud-token.json"] }, ["/data/capabilities/skills"]).sandbox).toEqual({
      enabled: true,
      autoAllowBashIfSandboxed: true,
      failIfUnavailable: false,
      allowUnsandboxedCommands: true,
      filesystem: { denyRead: ["/data/secrets", "/data/cloud-token.json"], denyWrite: ["/data/capabilities/skills"] },
      // 接入用的 Key 在 Claude 进程的环境里：沙箱里的命令看不到。
      credentials: { envVars: [{ name: "ANTHROPIC_API_KEY", mode: "deny" }, { name: "ANTHROPIC_AUTH_TOKEN", mode: "deny" }] },
    });
    // 路径里的通配字符换成「?」：沙箱按通配解释，原样传进去拒读不生效（实测）。
    expect(claudePermissionOptions("auto", ["/Users/me/data [1]/secrets"]).sandbox?.filesystem.denyRead).toEqual(["/Users/me/data ?1?/secrets"]);
    // 别的档位不带沙箱：询问档照旧逐条问，完全访问档照旧都不问。
    expect(claudePermissionOptions("ask").sandbox).toBeUndefined();
    expect(claudePermissionOptions("full").sandbox).toBeUndefined();
    expect(claudePermissionOptions("readonly").sandbox).toBeUndefined();
    expect(claudePermissionOptions("full")).toMatchObject({ permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true });
    const readonly = claudePermissionOptions("readonly");
    // 用户级设置里的 Key / 网关要生效（否则评审、讨论报 Not logged in）；项目设置不加载，hooks 关掉（技术设计 D-T4）。
    expect(readonly).toMatchObject({
      permissionMode: "dontAsk",
      settingSources: ["user"],
      settings: { disableAllHooks: true },
      strictMcpConfig: true,
      env: { ENABLE_CLAUDEAI_MCP_SERVERS: "false" },
    });
    expect(claudePermissionOptions("ask")).not.toHaveProperty("settings");
    // 内置工具限定在只读集合：用户设置里攒下的放行规则（PowerShell、Monitor 等）找不到工具；ToolSearch 要留着，SuDuo 的 MCP 工具靠它加载
    expect(readonly.tools).toEqual(["Read", "Grep", "Glob", "LS", "WebSearch", "WebFetch", "TodoWrite", "ToolSearch"]);
    expect(readonly.disallowedTools).toEqual(expect.arrayContaining(["PowerShell", "Monitor", "EnterWorktree", "ExitWorktree", "CronCreate", "Workflow", "Agent", "Task"]));
    expect(claudePermissionOptions("ask")).not.toHaveProperty("tools");
    expect(readonly.allowedTools).toEqual(expect.arrayContaining(["Read", "Grep", "Glob", "mcp__suduo"]));
    expect(readonly.allowedTools).not.toContain("Bash");
    expect(readonly.disallowedTools).toEqual(expect.arrayContaining(["Write", "Edit", "Bash"]));
  });

  it("命令卡带命令与目录（写到某路径时也是命令卡）；改文件卡带 itemId；其他工具说清是哪个", () => {
    expect(describePermission("Bash", { command: "echo x > out.txt" }, { cwd: "/repo", toolUseId: "tu", blockedPath: "/repo/out.txt" })).toMatchObject({
      kind: "command",
      subject: "command",
      request: { command: "echo x > out.txt", cwd: "/repo" },
      display: { command: "echo x > out.txt", paths: ["/repo/out.txt"] },
    });
    expect(describePermission("Write", { file_path: "/repo/a.md" }, { cwd: "/repo", toolUseId: "tu-9", title: "Claude wants to write a.md" })).toMatchObject({
      kind: "file-change",
      subject: "file",
      request: { itemId: "tu-9", path: "/repo/a.md", reason: "Claude wants to write a.md" },
    });
    expect(describePermission("mcp__github__create_issue", {}, { cwd: "/repo", toolUseId: "tu" })).toMatchObject({ kind: "other", subject: "tool", request: { command: "github · create_issue" } });
    expect(describePermission("WebFetch", { url: "https://x.test" }, { cwd: "/repo", toolUseId: "tu" })).toMatchObject({ request: { command: "WebFetch https://x.test" } });
    // 自动档的沙箱里命令要联网：按主机问。
    expect(describePermission("SandboxNetworkAccess", { host: "registry.npmjs.org" }, { cwd: "/repo", toolUseId: "tu" })).toMatchObject({
      kind: "other",
      subject: "permission",
      request: { toolName: "SandboxNetworkAccess", host: "registry.npmjs.org", command: "registry.npmjs.org" },
      display: { command: "registry.npmjs.org" },
    });
    // 带端口的显示端口；带了被拦路径也仍是联网确认；认不出地址时退回通用的确认卡（不弹没有地址的联网确认）。
    expect(describePermission("SandboxNetworkAccess", { host: "db.internal", port: 5432 }, { cwd: "/repo", toolUseId: "tu", blockedPath: "/x" })).toMatchObject({ request: { host: "db.internal", command: "db.internal:5432" } });
    expect(describePermission("SandboxNetworkAccess", {}, { cwd: "/repo", toolUseId: "tu" })).toMatchObject({ subject: "tool", request: { toolName: "SandboxNetworkAccess" } });
    expect(describePermission("SandboxNetworkAccess", {}, { cwd: "/repo", toolUseId: "tu" }).request).not.toHaveProperty("host");
  });

  it("片段 diff：首尾相同的行作上下文，只标改动行", () => {
    expect(snippetDiff("a.ts", "x\ny\nz\n", "x\nY\nz\n")).toBe("--- a/a.ts\n+++ b/a.ts\n@@ -1,3 +1,3 @@\n x\n-y\n+Y\n z\n");
    expect(snippetDiff("b.ts", "", "new")).toBe("--- a/b.ts\n+++ b/b.ts\n@@ -1,0 +1,1 @@\n+new\n");
  });
});

/** 可控的假查询：测试往里推 SDK 消息；记下收到的用户消息与控制请求。 */
class FakeQuery {
  readonly calls: string[] = [];
  readonly received: SDKUserMessage[] = [];
  private readonly queue: Array<{ value?: unknown; error?: unknown; done?: boolean }> = [];
  private wake: (() => void) | null = null;
  closed = false;

  constructor(
    readonly options: Options,
    prompt: AsyncIterable<SDKUserMessage>,
    private readonly models: ModelInfo[] | null = null,
    /** 按条撤回的结果：ok = 撤掉了，taken = 已被取走；不给 = 没有这个方法。 */
    private readonly cancel: "ok" | "taken" | null = null,
  ) {
    void (async () => {
      for await (const message of prompt) this.received.push(message);
    })();
  }

  emit(value: unknown): void {
    this.queue.push({ value });
    this.wake?.();
  }

  fail(error: unknown): void {
    this.queue.push({ error });
    this.wake?.();
  }

  async *iterate(): AsyncGenerator<unknown> {
    for (;;) {
      const next = this.queue.shift();
      if (next === undefined) {
        if (this.closed) return;
        await new Promise<void>((resolve) => (this.wake = resolve));
        continue;
      }
      if (next.error !== undefined) throw next.error;
      yield next.value;
    }
  }

  asQuery(): Query {
    const generator = this.iterate();
    return Object.assign(generator, {
      interrupt: async () => {
        this.calls.push("interrupt");
        return undefined;
      },
      setPermissionMode: async (mode: string) => {
        this.calls.push("setPermissionMode:" + mode);
      },
      setModel: async (model?: string) => {
        this.calls.push("setModel:" + String(model));
      },
      applyFlagSettings: async (settings: Record<string, unknown>) => {
        this.calls.push("applyFlagSettings:" + JSON.stringify(settings));
      },
      setMcpServers: async () => {
        this.calls.push("setMcpServers");
        return { added: [], removed: [], errors: {} };
      },
      // 没给模型列表时不提供这个方法（老版本 SDK 的样子）。
      ...(this.models === null
        ? {}
        : {
            supportedModels: async () => {
              this.calls.push("supportedModels");
              return this.models;
            },
          }),
      ...(this.cancel === null
        ? {}
        : {
            cancelAsyncMessage: async (uuid: string) => {
              this.calls.push("cancelAsyncMessage:" + uuid);
              return this.cancel === "ok";
            },
          }),
      close: () => {
        this.closed = true;
        this.calls.push("close");
        this.wake?.();
      },
    }) as unknown as Query;
  }
}

function setup(options: { exists?: boolean; executable?: string | null; startDelayMs?: number; idleMs?: number; backgroundIdleMaxMs?: number; agentReserveMs?: number; unhandledGraceMs?: number; models?: ModelInfo[]; toolGate?: SuDuoToolGate; cancel?: "ok" | "taken" } = {}) {
  const queries: FakeQuery[] = [];
  const reportedModels: ModelInfo[][] = [];
  const sdk: ClaudeSdk = {
    query: ({ prompt, options: queryOptions }) => {
      const fake = new FakeQuery(queryOptions, prompt, options.models ?? null, options.cancel ?? null);
      queries.push(fake);
      return fake.asQuery();
    },
    sessionExists: async () => {
      if (options.startDelayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.startDelayMs));
      return options.exists ?? false;
    },
  };
  let authRequired = 0;
  const runtime = new ClaudeRuntime({
    resolveExecutable: () => (options.executable === undefined ? "/usr/local/bin/claude" : options.executable),
    env: () => ({ PATH: "/bin", HTTPS_PROXY: "http://proxy.test:8080" }),
    sdk,
    onAuthRequired: () => (authRequired += 1),
    onSupportedModels: (models) => reportedModels.push(models),
    ...(options.idleMs === undefined ? {} : { idleMs: options.idleMs }),
    ...(options.backgroundIdleMaxMs === undefined ? {} : { backgroundIdleMaxMs: options.backgroundIdleMaxMs }),
    ...(options.agentReserveMs === undefined ? {} : { agentReserveMs: options.agentReserveMs }),
    ...(options.unhandledGraceMs === undefined ? {} : { unhandledGraceMs: options.unhandledGraceMs }),
    ...(options.toolGate === undefined ? {} : { toolGate: options.toolGate }),
  });
  const abort = new AbortController();
  const events: RuntimeEventDraft[] = [];
  void (async () => {
    for await (const event of runtime.subscribe({ signal: abort.signal })) events.push(event);
  })();
  const ofType = (type: string) => events.filter((event) => event.type === type);
  return { runtime, queries, events, ofType, abort, authRequired: () => authRequired, reportedModels };
}

const toolServer = { url: "http://127.0.0.1:8787/mcp", token: "tok-1", toolTimeoutSec: 600 };

async function started(context: ReturnType<typeof setup>, approvalMode: "ask" | "readonly" = "ask") {
  const result = await context.runtime.startThread({ mode: "create", sessionId: "s-1", projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode, developerInstructions: "需求卡", toolServer });
  return result.primaryThread.threadRef;
}

const turnInput = (threadRef: ThreadRef, text: string, approvalMode: "ask" | "auto" | "full" | "readonly" = "ask") => ({
  sessionId: "s-1",
  threadRef,
  clientTurnId: "c",
  input: [{ type: "text" as const, text }],
  projectRoot: "/repo",
  workspaceRoots: ["/repo"],
  approvalMode,
});

describe("Claude 运行时", () => {
  it("建线程不启动进程；首个回合按会话参数启动查询（新会话用指定 ID、SuDuo 工具服务、说明追加、本机直连）", async () => {
    const context = setup();
    const threadRef = await started(context);
    expect(threadRef).toMatchObject({ runtimeId: "claude-local", runtimeKind: "claude-sdk" });
    expect(context.queries).toHaveLength(0);
    await vi.waitFor(() => expect(context.ofType("thread.started")).toHaveLength(1));
    expect(context.events[0]).toMatchObject({ sessionHint: "s-1", threadRef });
    const { turnRef } = await context.runtime.startTurn(turnInput(threadRef, "你好"));
    await vi.waitFor(() => expect(context.queries).toHaveLength(1));
    const options = context.queries[0]!.options;
    expect(options).toMatchObject({
      cwd: "/repo",
      pathToClaudeCodeExecutable: "/usr/local/bin/claude",
      sessionId: threadRef.threadId,
      permissionMode: "default",
      includePartialMessages: true,
      systemPrompt: { type: "preset", preset: "claude_code", append: "需求卡" },
      mcpServers: { suduo: { type: "http", url: toolServer.url, headers: { Authorization: "Bearer tok-1" }, timeout: 600_000 } },
    });
    expect(options).not.toHaveProperty("resume");
    expect(options.env).toMatchObject({ NO_PROXY: "127.0.0.1,localhost,::1", HTTPS_PROXY: "http://proxy.test:8080", CLAUDE_AGENT_SDK_CLIENT_APP: "suduo", CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1" });
    expect(options.env).not.toHaveProperty("ENABLE_CLAUDEAI_MCP_SERVERS");
    await vi.waitFor(() => expect(context.queries[0]!.received).toHaveLength(1));
    expect(context.queries[0]!.received[0]!.message.content).toEqual([{ type: "text", text: "你好" }]);
    expect(context.ofType("turn.started")[0]).toMatchObject({ turnRef });
  });

  it("续接已有记录的会话用 resume；没装 claude 时建线程直接报错", async () => {
    const context = setup({ exists: true });
    await context.runtime.startThread({ mode: "resume", sessionId: "s-1", threadRef: { runtimeId: "claude-local", runtimeKind: "claude-sdk", threadId: "th-old" }, projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: "ask", toolServer });
    await context.runtime.startTurn(turnInput({ runtimeId: "claude-local", runtimeKind: "claude-sdk", threadId: "th-old" }, "继续"));
    await vi.waitFor(() => expect(context.queries).toHaveLength(1));
    expect(context.queries[0]!.options).toMatchObject({ resume: "th-old" });
    expect(context.queries[0]!.options).not.toHaveProperty("sessionId");
    // 记录还在：不提示
    expect(context.ofType("runtime.warning")).toHaveLength(0);
    await expect(setup({ executable: null }).runtime.startThread({ mode: "create", sessionId: "s", projectRoot: "/r", workspaceRoots: ["/r"], approvalMode: "ask" })).rejects.toThrow(/not_installed/);
  });

  it("续接的会话找不到 Claude 自己的记录：用同一 ID 新开，并提示之前的上下文 Agent 看不到；新建的、没有过消息的会话不提示", async () => {
    const context = setup({ exists: false });
    const old = { runtimeId: "claude-local", runtimeKind: "claude-sdk", threadId: "th-gone" };
    await context.runtime.startThread({ mode: "resume", sessionId: "s-1", threadRef: old, projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: "ask", toolServer, hasHistory: true });
    await context.runtime.startTurn(turnInput(old, "继续"));
    await vi.waitFor(() => expect(context.queries).toHaveLength(1));
    expect(context.queries[0]!.options).toMatchObject({ sessionId: "th-gone" });
    await vi.waitFor(() => expect(context.ofType("runtime.warning")).toHaveLength(1));
    expect(context.ofType("runtime.warning")[0]).toMatchObject({
      payload: { code: "agent-history-missing", params: { agent: "Claude Code" } },
      threadRef: old,
      sessionHint: "s-1",
    });

    const fresh = setup({ exists: false });
    const threadRef = await started(fresh);
    await fresh.runtime.startTurn(turnInput(threadRef, "你好"));
    await vi.waitFor(() => expect(fresh.queries).toHaveLength(1));
    expect(fresh.ofType("runtime.warning")).toHaveLength(0);

    // 建好线程、还没发过消息就重启：续接时没有历史，不提示
    const empty = setup({ exists: false });
    const idle = { runtimeId: "claude-local", runtimeKind: "claude-sdk", threadId: "th-idle" };
    await empty.runtime.startThread({ mode: "resume", sessionId: "s-1", threadRef: idle, projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: "ask", toolServer, hasHistory: false });
    await empty.runtime.startTurn(turnInput(idle, "第一句"));
    await vi.waitFor(() => expect(empty.queries).toHaveLength(1));
    expect(empty.ofType("runtime.warning")).toHaveLength(0);
  });

  it("审批：卡片带中立字段；同意 / 本会话同意 / 拒绝 / 拒绝并停止各回给 Claude 对应结果", async () => {
    const context = setup();
    const threadRef = await started(context);
    await context.runtime.startTurn(turnInput(threadRef, "改文件"));
    await vi.waitFor(() => expect(context.queries).toHaveLength(1));
    const canUseTool = context.queries[0]!.options.canUseTool!;
    const ask = (toolUseID: string) =>
      canUseTool("Bash", { command: "pnpm build" }, {
        signal: new AbortController().signal,
        toolUseID,
        requestId: "req-" + toolUseID,
        suggestions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "pnpm build" }], behavior: "allow", destination: "localSettings" }],
      } as never);
    const results: Array<Promise<PermissionResult | null>> = ["a", "b", "c", "d"].map(ask);
    await vi.waitFor(() => expect(context.ofType("approval.requested")).toHaveLength(4));
    const card = context.ofType("approval.requested")[0]!.payload as Record<string, JsonValue>;
    expect(card).toMatchObject({ kind: "command", subject: "command", nativeMethod: "claude/canUseTool", requestId: "req-a", display: { command: "pnpm build", cwd: "/repo" } });
    expect((card["options"] as Array<Record<string, JsonValue>>).map((option) => option["id"])).toEqual(["accept", "acceptForSession", "decline", "cancel"]);
    const refs = context.ofType("approval.requested").map((event) => (event.payload as Record<string, JsonValue>)["approvalRef"] as string);
    for (const [index, decision] of (["accept", "acceptForSession", "decline", "cancel"] as const).entries()) {
      await context.runtime.approve({ sessionId: "s-1", threadRef, approvalRef: refs[index]!, decision });
    }
    const [accept, session, decline, cancel] = await Promise.all(results);
    expect(accept).toEqual({ behavior: "allow", updatedInput: { command: "pnpm build" } });
    // 本会话同意：Claude 建议的规则改记到 session，不写用户的设置文件
    expect(session).toMatchObject({ behavior: "allow", updatedPermissions: [{ type: "addRules", destination: "session" }] });
    expect(decline).toMatchObject({ behavior: "deny" });
    expect(cancel).toMatchObject({ behavior: "deny", interrupt: true });
    await expect(context.runtime.approve({ sessionId: "s-1", threadRef, approvalRef: refs[0]!, decision: "accept" })).rejects.toThrow(/not pending/);
  });

  it("回合运行途中 setApprovalMode：当前回合后续 canUseTool 立即按新档位放行或拒写，且不漏掉下一回合查询重启", async () => {
    const context = setup();
    const threadRef = await started(context);
    await context.runtime.startTurn(turnInput(threadRef, "跑长任务", "ask"));
    await vi.waitFor(() => expect(context.queries).toHaveLength(1));
    const canUseTool = context.queries[0]!.options.canUseTool!;
    const opts = { signal: new AbortController().signal, toolUseID: "tu-live", requestId: "req-live" } as never;

    await context.runtime.setApprovalMode({ threadRef, approvalMode: "full" });
    expect(await canUseTool("Bash", { command: "curl https://example.com" }, opts)).toEqual({
      behavior: "allow",
      updatedInput: { command: "curl https://example.com" },
    });
    expect(context.ofType("approval.requested")).toHaveLength(0);

    await context.runtime.setApprovalMode({ threadRef, approvalMode: "readonly" });
    expect(await canUseTool("Bash", { command: "rm -rf dist" }, opts)).toMatchObject({ behavior: "deny" });
    expect(await canUseTool("Read", { file_path: "/repo/a.ts" }, opts)).toEqual({
      behavior: "allow",
      updatedInput: { file_path: "/repo/a.ts" },
    });

    await context.runtime.setApprovalMode({ threadRef, approvalMode: "full" });
    context.queries[0]!.emit(success);
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    await context.runtime.startTurn(turnInput(threadRef, "第二轮", "full"));
    await vi.waitFor(() => expect(context.queries).toHaveLength(2));
    expect(context.queries[1]!.options).toMatchObject({ permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true });
  });

  it("Claude 撤回请求时卡片作废；查询断开时这条连接上的卡作废、回合失败，下个回合重新启动", async () => {
    const context = setup();
    const threadRef = await started(context);
    await context.runtime.startTurn(turnInput(threadRef, "一"));
    await vi.waitFor(() => expect(context.queries).toHaveLength(1));
    const abort = new AbortController();
    void context.queries[0]!.options.canUseTool!("Bash", { command: "x" }, { signal: abort.signal, toolUseID: "tu", requestId: "r" } as never);
    await vi.waitFor(() => expect(context.ofType("approval.requested")).toHaveLength(1));
    abort.abort();
    await vi.waitFor(() => expect(context.ofType("approval.withdrawn")).toHaveLength(1));
    expect(context.ofType("approval.withdrawn")[0]!.payload).toMatchObject({ approvalRef: (context.ofType("approval.requested")[0]!.payload as Record<string, JsonValue>)["approvalRef"] });

    context.queries[0]!.fail(new Error("claude crashed"));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    expect(context.ofType("runtime.connection-closed")[0]!.payload).toEqual({ connectionId: (context.ofType("approval.requested")[0]!.payload as Record<string, JsonValue>)["connectionId"] });
    expect(context.ofType("turn.completed")[0]!.payload).toMatchObject({ turn: { status: "failed", error: { message: "claude crashed" } } });

    await context.runtime.startTurn(turnInput(threadRef, "二"));
    await vi.waitFor(() => expect(context.queries).toHaveLength(2));
  });

  it("一次只跑一个回合，后来的排队；中断当前回合；排队中的回合中断即拿掉", async () => {
    const context = setup();
    const threadRef = await started(context);
    const first = await context.runtime.startTurn(turnInput(threadRef, "一"));
    const second = await context.runtime.startTurn(turnInput(threadRef, "二"));
    const third = await context.runtime.startTurn(turnInput(threadRef, "三"));
    await vi.waitFor(() => expect(context.queries[0]?.received).toHaveLength(1));
    await context.runtime.interrupt({ sessionId: "s-1", threadRef, turnId: third.turnRef.turnId });
    // 排队中的回合拿掉时给终态
    await vi.waitFor(() => expect(context.ofType("turn.interrupted")[0]).toMatchObject({ turnRef: third.turnRef }));
    await context.runtime.interrupt({ sessionId: "s-1", threadRef, turnId: first.turnRef.turnId });
    expect(context.queries[0]!.calls).toContain("interrupt");
    context.queries[0]!.emit({ ...success, subtype: "error_during_execution", is_error: true, errors: [] });
    await vi.waitFor(() => expect(context.queries[0]!.received).toHaveLength(2));
    // 与 Codex 一致：中断的回合是 turn.interrupted（队列据此暂停）
    expect(context.ofType("turn.interrupted")[1]).toMatchObject({ turnRef: first.turnRef, payload: { turn: { status: "interrupted" } } });
    context.queries[0]!.emit(success);
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    expect(context.ofType("turn.completed")[0]).toMatchObject({ turnRef: second.turnRef, payload: { turn: { status: "completed" } } });
    // 不认识的回合：报「已经停了」，中断服务据此补终态
    await expect(context.runtime.interrupt({ sessionId: "s-1", threadRef, turnId: "gone" })).rejects.toThrow(/no active turn/);
    // 第三个回合被拿掉了
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(context.queries[0]!.received).toHaveLength(2);
  });

  it("档位：询问 → 自动要重启查询（自动档带沙箱，启动时定）；跨只读也重启；改模型；续接时令牌换到活着的查询上；登录失效回调", async () => {
    const context = setup();
    const threadRef = await started(context);
    await context.runtime.startTurn(turnInput(threadRef, "一"));
    await vi.waitFor(() => expect(context.queries).toHaveLength(1));
    context.queries[0]!.emit(success);
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    await context.runtime.startTurn({ ...turnInput(threadRef, "二", "auto"), model: "claude-opus-x" });
    // 自动档：命令在沙箱里跑、不再逐条问（ADR-0031）。沙箱是启动参数，所以换一条查询（续接，历史不丢），模型随新查询生效。
    await vi.waitFor(() => expect(context.queries).toHaveLength(2));
    expect(context.queries[0]!.calls).toContain("close");
    expect(context.queries[1]!.options).toMatchObject({
      permissionMode: "acceptEdits",
      model: "claude-opus-x",
      sandbox: { enabled: true, autoAllowBashIfSandboxed: true, failIfUnavailable: false, allowUnsandboxedCommands: true },
    });
    context.queries[1]!.emit(assistant("m", [{ type: "text", text: "Please run /login" }], { error: "authentication_failed" }));
    context.queries[1]!.emit({ ...success, is_error: true, result: "Please run /login" });
    await vi.waitFor(() => expect(context.authRequired()).toBe(1));

    await context.runtime.startThread({ mode: "resume", sessionId: "s-1", threadRef, projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: "auto", toolServer: { ...toolServer, token: "tok-2" } });
    expect(context.queries[1]!.calls).toContain("setMcpServers");

    // 完全访问要在启动时允许跳过权限检查：也重启查询
    expect(sameQueryShape("auto", "full")).toBe(false);
    expect(sameQueryShape("ask", "auto")).toBe(false);
    expect(sameQueryShape("auto", "auto")).toBe(true);
    await context.runtime.startTurn(turnInput(threadRef, "三", "readonly"));
    await vi.waitFor(() => expect(context.queries).toHaveLength(3));
    expect(context.queries[1]!.calls).toContain("close");
    expect(context.queries[2]!.options).toMatchObject({
      permissionMode: "dontAsk",
      strictMcpConfig: true,
      settingSources: ["user"],
      settings: { disableAllHooks: true },
      tools: expect.arrayContaining(["Read", "ToolSearch"]),
      env: { ENABLE_CLAUDEAI_MCP_SERVERS: "false", CLAUDE_AGENT_SDK_CLIENT_APP: "suduo" },
      mcpServers: { suduo: { headers: { Authorization: "Bearer tok-2" } } },
    });
  });

  it("本机图片转成 base64 内容块；技能提示去读说明", async () => {
    const dir = mkdtempSync(join(tmpdir(), "suduo-claude-img-"));
    dirs.push(dir);
    const image = join(dir, "shot.jpg");
    writeFileSync(image, Buffer.from([0xff, 0xd8, 0xff]));
    const context = setup();
    const threadRef = await started(context);
    await context.runtime.startTurn({
      ...turnInput(threadRef, "看图"),
      input: [{ type: "local-image", path: image }, { type: "skill", name: "gate-c", path: "/repo/.codex/skills/gate-c/SKILL.md" }],
    });
    await vi.waitFor(() => expect(context.queries[0]?.received).toHaveLength(1));
    expect(context.queries[0]!.received[0]!.message.content).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "/9j/" } },
      { type: "text", text: 'Use the "gate-c" skill: read /repo/.codex/skills/gate-c/SKILL.md and follow it.' },
    ]);
  });

  it("查询启动期间点停止：这条消息不发出，紧接着的回合共用同一条查询（复核第 6 条）", async () => {
    const context = setup({ startDelayMs: 80 });
    const threadRef = await started(context);
    const first = await context.runtime.startTurn(turnInput(threadRef, "一"));
    await context.runtime.interrupt({ sessionId: "s-1", threadRef, turnId: first.turnRef.turnId });
    await context.runtime.startTurn(turnInput(threadRef, "二"));
    await vi.waitFor(() => expect(context.queries[0]?.received).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(context.queries).toHaveLength(1);
    expect(context.queries[0]!.received.map((message) => message.message.content)).toEqual([[{ type: "text", text: "二" }]]);
    expect(context.ofType("turn.interrupted")).toHaveLength(1);
  });

  it("本会话同意只带回规则与目录（不收切换模式的建议）；线程元数据记下说明；闲置关查询（复核第 4、5、8 条）", async () => {
    expect(
      sessionRules([
        { type: "setMode", mode: "acceptEdits", destination: "session" },
        { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "pnpm test" }], behavior: "allow", destination: "localSettings" },
        { type: "addDirectories", directories: ["/tmp"], destination: "localSettings" },
      ]),
    ).toEqual([
      { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "pnpm test" }], behavior: "allow", destination: "session" },
      { type: "addDirectories", directories: ["/tmp"], destination: "session" },
    ]);
    const context = setup({ idleMs: 30 });
    const created = await context.runtime.startThread({ mode: "create", sessionId: "s-1", projectRoot: "/repo", workspaceRoots: ["/repo"], approvalMode: "ask", developerInstructions: "需求卡", toolServer });
    expect(created.primaryThread.metadata).toMatchObject({ suDuoInstructions: "需求卡" });
    const threadRef = created.primaryThread.threadRef;
    await context.runtime.startTurn(turnInput(threadRef, "一"));
    await vi.waitFor(() => expect(context.queries).toHaveLength(1));
    // 只有切换模式的建议时不给「本会话同意」
    void context.queries[0]!.options.canUseTool!("Edit", { file_path: "/repo/a" }, { signal: new AbortController().signal, toolUseID: "tu", requestId: "r", suggestions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }] } as never);
    await vi.waitFor(() => expect(context.ofType("approval.requested")).toHaveLength(1));
    expect(((context.ofType("approval.requested")[0]!.payload as Record<string, JsonValue>)["options"] as Array<Record<string, JsonValue>>).map((option) => option["id"])).toEqual(["accept", "decline", "cancel"]);
    context.queries[0]!.emit(success);
    await vi.waitFor(() => expect(context.queries[0]!.calls).toContain("close"));
  });

  it("查询起来后问一遍可用模型并报出去（A4）；SDK 没有这个方法时不报", async () => {
    const models: ModelInfo[] = [{ value: "default", displayName: "Default", description: "" }, { value: "opus", displayName: "Opus", description: "", supportedEffortLevels: ["high"] }];
    const context = setup({ models });
    const threadRef = await started(context);
    await context.runtime.startTurn(turnInput(threadRef, "一"));
    await vi.waitFor(() => expect(context.reportedModels).toEqual([models]));
    expect(context.queries[0]!.calls).toContain("supportedModels");

    const old = setup();
    const oldRef = await started(old);
    await old.runtime.startTurn(turnInput(oldRef, "一"));
    await vi.waitFor(() => expect(old.queries[0]?.received).toHaveLength(1));
    expect(old.reportedModels).toEqual([]);
  });

  it("升级后探测模型（Agent 升级 R12）：不发消息、不留会话记录、不读用户设置，拿到就关；进程数按活着的查询算", async () => {
    const models: ModelInfo[] = [{ value: "claude-fable-5-2", displayName: "Fable 5.2", description: "" }];
    const context = setup({ models });
    expect(await context.runtime.probeModels({ settleMs: 0 })).toBe(true);
    expect(context.queries).toHaveLength(2);
    for (const probe of context.queries) {
      expect(probe.options).toMatchObject({ persistSession: false, settingSources: [], strictMcpConfig: true, mcpServers: {} });
      expect(probe.calls).toEqual(["supportedModels", "close"]);
      expect(probe.received).toEqual([]);
    }
    expect(context.runtime.liveProcessCount()).toBe(0);

    const missing = setup({ executable: null, models });
    expect(await missing.runtime.probeModels()).toBe(false);
    expect(missing.queries).toEqual([]);
  });

  it("升级后探测模型问两轮：第一轮是升级前缓存的旧目录，等它下载完新目录才关，第二轮另起进程拿到新的", async () => {
    const model = (value: string): ModelInfo => ({ value, displayName: value, description: "" });
    let catalog = [model("opus-old")];
    const reported: ModelInfo[][] = [];
    const logs: Array<Record<string, unknown>> = [];
    let round = 0;
    let failFirst = false;
    const sdk = {
      query: () => {
        round += 1;
        const failing = failFirst && round === 1;
        // 启动时就定下这个进程的答案；新目录稍后才下载好，进程关早了就没有。
        const answer = catalog;
        const download = setTimeout(() => (catalog = [model("opus-new")]), 10);
        return {
          supportedModels: () => (failing ? new Promise(() => undefined) : Promise.resolve(answer)),
          close: () => clearTimeout(download),
        };
      },
      sessionExists: async () => false,
    } as unknown as ClaudeSdk;
    const runtime = new ClaudeRuntime({ resolveExecutable: () => "/usr/local/bin/claude", env: () => ({}), sdk, onSupportedModels: (models) => reported.push([...models] as ModelInfo[]), log: (line) => logs.push(line) });
    expect(await runtime.probeModels({ settleMs: 60 })).toBe(true);
    expect(reported.map((models) => models[0]!.value)).toEqual(["opus-old", "opus-new"]);
    expect(logs).toEqual([]);

    // 第一轮超时：记日志，第二轮照问。
    round = 0;
    failFirst = true;
    expect(await runtime.probeModels({ timeoutMs: 30, settleMs: 0 })).toBe(true);
    expect(reported).toHaveLength(3);
    expect(logs).toEqual([expect.objectContaining({ event: "claude.probe_models_failed", round: 1 })]);
  });

  it("推理强度：启动时带上，回合间改了就实时下发；SuDuo 的档位换算成 Claude 的（多 Agent S5）", async () => {
    expect([claudeEffort("minimal"), claudeEffort("medium"), claudeEffort("ultra"), claudeEffort(null), claudeEffort(undefined)]).toEqual(["low", "medium", "max", null, null]);
    const context = setup();
    const threadRef = await started(context);
    await context.runtime.startTurn({ ...turnInput(threadRef, "一"), reasoningEffort: "high" });
    await vi.waitFor(() => expect(context.queries).toHaveLength(1));
    expect(context.queries[0]!.options).toMatchObject({ effort: "high" });
    context.queries[0]!.emit(success);
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    await context.runtime.startTurn({ ...turnInput(threadRef, "二"), reasoningEffort: "low" });
    await vi.waitFor(() => expect(context.queries[0]!.calls).toContain('applyFlagSettings:{"effortLevel":"low"}'));
  });
});

describe("SuDuo 工具调用前确认（能力层一期 C1-2）", () => {
  const suduo = { name: "suduo", source: "dynamic" };
  const ask = (context: ReturnType<typeof setup>, tool: string, input: Record<string, unknown>, toolUseID: string, signal = new AbortController().signal) =>
    context.queries[0]!.options.canUseTool!(`mcp__suduo__${tool}`, input, {
      signal,
      toolUseID,
      requestId: "req-" + toolUseID,
      mcpServer: suduo,
      suggestions: [{ type: "addRules", rules: [{ toolName: `mcp__suduo__${tool}` }], behavior: "allow", destination: "localSettings" }],
    } as never);
  const cards = (context: ReturnType<typeof setup>) => context.ofType("approval.requested").map((event) => event.payload as Record<string, JsonValue>);

  it("canUseTool：只读直接放行；写弹 SuDuo 的确认卡，同意 / 完全同意只回 allow（不带 updatedPermissions），拒绝回 deny；完全同意后不再问", async () => {
    const consent = testToolConsent();
    const context = setup({ toolGate: consent });
    const threadRef = await started(context);
    await context.runtime.startTurn(turnInput(threadRef, "写"));
    await vi.waitFor(() => expect(context.queries).toHaveLength(1));
    // 询问档不再整体放行 SuDuo 工具：交给 canUseTool
    expect(context.queries[0]!.options.allowedTools).not.toContain("mcp__suduo");
    expect(await ask(context, "requirement_get", {}, "tu-r")).toEqual({ behavior: "allow", updatedInput: {} });
    expect(await ask(context, "shop_db__lookup", { id: "1" }, "tu-l")).toEqual({ behavior: "allow", updatedInput: { id: "1" } });
    expect(cards(context)).toHaveLength(0);

    const pending = ["a", "b", "c"].map((id) => ask(context, "shop_db__create_item", { title: id }, "tu-" + id));
    await vi.waitFor(() => expect(cards(context)).toHaveLength(3));
    expect(cards(context)[0]).toMatchObject({
      kind: "other",
      subject: "tool",
      nativeMethod: "claude/canUseTool",
      request: { itemId: "tu-a", tool: "shop_db__create_item" },
      display: { toolName: "Shop DB · create_item" },
      toolCall: { tool: "shop_db__create_item", upstreamTool: "create_item", source: { kind: "capability", name: "Shop DB" }, arguments: { title: "a" }, agentId: "claude-code", agentName: "Claude Code", channel: "agent" },
    });
    expect((cards(context)[0]!["options"] as Array<Record<string, JsonValue>>).map((option) => option["id"])).toEqual(["accept", "acceptForSession", "decline"]);
    const refs = cards(context).map((card) => String(card["approvalRef"]));
    for (const [index, decision] of (["accept", "acceptForSession", "decline"] as const).entries()) {
      await context.runtime.approve({ sessionId: "s-1", threadRef, approvalRef: refs[index]!, decision });
    }
    const [accept, session, decline] = await Promise.all(pending);
    expect(accept).toEqual({ behavior: "allow", updatedInput: { title: "a" } });
    expect(session).toEqual({ behavior: "allow", updatedInput: { title: "b" } });
    expect(decline).toMatchObject({ behavior: "deny" });

    // 完全同意（由 ApprovalService 记进会话状态）之后：写也直接放行，留下通行票与标注
    consent.grantFullConsent("s-1");
    expect(await ask(context, "comment_submit", { body: "x" }, "tu-d")).toEqual({ behavior: "allow", updatedInput: { body: "x" } });
    expect(cards(context)).toHaveLength(3);
    expect(consent.takeTicket("s-1", "comment_submit")).toBe(true);
    expect(consent.takeConsentMark("s-1", "comment_submit")).toBe(true);
  });

  it("Claude 撤回等确认的 SuDuo 写调用：卡片作废", async () => {
    const context = setup({ toolGate: testToolConsent() });
    const threadRef = await started(context);
    await context.runtime.startTurn(turnInput(threadRef, "写"));
    await vi.waitFor(() => expect(context.queries).toHaveLength(1));
    const abort = new AbortController();
    const result = ask(context, "shop_db__create_item", { title: "x" }, "tu-x", abort.signal);
    await vi.waitFor(() => expect(cards(context)).toHaveLength(1));
    abort.abort();
    expect(await result).toMatchObject({ behavior: "deny" });
    await vi.waitFor(() => expect(context.ofType("approval.withdrawn")).toHaveLength(1));
  });

  it("备卡期间（出卡前的补充还没回来）Claude 撤回了这次请求：不出卡、回 deny（X4 复核）", async () => {
    const consent = testToolConsent();
    let release: () => void = () => undefined;
    const gate = {
      describe: consent.describe.bind(consent),
      preCall: consent.preCall.bind(consent),
      cardExtras: () => new Promise<{ options: Array<{ id: string; decision: string }> }>((resolve) => {
        release = () => resolve({ options: [{ id: "accept", decision: "accept" }, { id: "decline", decision: "decline" }] });
      }),
    };
    const context = setup({ toolGate: gate });
    const threadRef = await started(context);
    await context.runtime.startTurn(turnInput(threadRef, "写"));
    await vi.waitFor(() => expect(context.queries).toHaveLength(1));
    const abort = new AbortController();
    const result = ask(context, "comment_submit", { body: "x" }, "tu-w", abort.signal);
    abort.abort();
    release();
    expect(await result).toMatchObject({ behavior: "deny" });
    expect(cards(context)).toHaveLength(0);
  });

  it("PreToolUse 钩子：写工具在完全访问档回 ask（转进 canUseTool）、只读档回 deny；只读工具不表态", async () => {
    const hookOf = async (approvalMode: "ask" | "readonly" | "full") => {
      const context = setup({ toolGate: testToolConsent() });
      const threadRef = await started(context, approvalMode === "readonly" ? "readonly" : "ask");
      await context.runtime.startTurn({ ...turnInput(threadRef, "一"), approvalMode });
      await vi.waitFor(() => expect(context.queries).toHaveLength(1));
      const matcher = context.queries[0]!.options.hooks!.PreToolUse![0]!;
      expect(matcher.matcher).toBe("^mcp__suduo__");
      return (tool: string) => matcher.hooks[0]!({ hook_event_name: "PreToolUse", tool_name: `mcp__suduo__${tool}`, tool_input: {}, tool_use_id: "tu", session_id: "x", transcript_path: "", cwd: "/repo" } as never, "tu", { signal: new AbortController().signal });
    };
    const full = await hookOf("full");
    expect(await full("shop_db__create_item")).toMatchObject({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask" } });
    expect(await full("comment_submit")).toMatchObject({ hookSpecificOutput: { permissionDecision: "ask" } });
    expect(await full("unknown_tool")).toMatchObject({ hookSpecificOutput: { permissionDecision: "ask" } });
    expect(await full("shop_db__lookup")).toEqual({});
    const readonly = await hookOf("readonly");
    expect(await readonly("shop_db__create_item")).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    expect(await readonly("requirement_get")).toEqual({});
  });

  it("认 SuDuo 工具看服务名：别家叫别的名字的服务不算；老 CLI 不带服务名时看前缀", () => {
    expect(suDuoMcpToolName("mcp__suduo__shop_db__create_item", { name: "suduo", source: "dynamic" })).toBe("shop_db__create_item");
    expect(suDuoMcpToolName("mcp__suduo__requirement_get", undefined)).toBe("requirement_get");
    expect(suDuoMcpToolName("mcp__suduo__x", { name: "other", source: "user" })).toBeNull();
    expect(suDuoMcpToolName("mcp__github__x", { name: "github", source: "user" })).toBeNull();
    expect(suDuoHookDecision("auto", "write")).toBe("ask");
    expect(suDuoHookDecision("readonly", "read")).toBeNull();
  });
});

describe("SuDuo 工具调用前确认 · 复核第二轮（C1-2）", () => {
  it("只读档里完全同意也不放行写（canUseTool 回 deny、不出卡）；钩子遇到工具表还没列出的工具先去列，只读的不当成写拒掉", async () => {
    let listed = false;
    const consent = new ToolConsentService({
      grantFor: (sessionId) => (sessionId === "s-1" ? { sessionId, toolNames: ["suduo_requirement_get"], toolTimeoutSec: 600, capabilityIds: ["cap-1"] } : null),
      capabilityTool: (_ids, name) =>
        listed && name === "shop_db__lookup"
          ? { capabilityId: "cap-1", capabilityName: "Shop DB", shortName: "shop_db", exposedName: name, upstreamName: "lookup", risk: "read", tool: { name: "lookup" } }
          : listed && name === "shop_db__create_item"
            ? { capabilityId: "cap-1", capabilityName: "Shop DB", shortName: "shop_db", exposedName: name, upstreamName: "create_item", risk: "write", tool: { name: "create_item" } }
            : null,
      resolveCapabilityTool: async () => {
        listed = true;
        return null;
      },
      approvals: { listBySession: () => [] },
    });
    consent.grantFullConsent("s-1");
    const context = setup({ toolGate: consent });
    const threadRef = await started(context, "readonly");
    await context.runtime.startTurn(turnInput(threadRef, "读", "readonly"));
    await vi.waitFor(() => expect(context.queries).toHaveLength(1));
    const hook = context.queries[0]!.options.hooks!.PreToolUse![0]!.hooks[0]!;
    const run = (tool: string) => hook({ hook_event_name: "PreToolUse", tool_name: `mcp__suduo__${tool}`, tool_input: {}, tool_use_id: "tu", session_id: "x", transcript_path: "", cwd: "/repo" } as never, "tu", { signal: new AbortController().signal });
    expect(await run("shop_db__lookup")).toEqual({});
    expect(listed).toBe(true);
    expect(await run("shop_db__create_item")).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    const result = await context.queries[0]!.options.canUseTool!("mcp__suduo__shop_db__create_item", { title: "x" }, { signal: new AbortController().signal, toolUseID: "tu-w", requestId: "r", mcpServer: { name: "suduo", source: "dynamic" } } as never);
    expect(result).toMatchObject({ behavior: "deny" });
    expect(context.ofType("approval.requested")).toHaveLength(0);
    expect(consent.takeTicket("s-1", "shop_db__create_item")).toBe(false);
  });
});

describe("会话自动命名", () => {
  it("读 Claude 自己起好的名字：回合刚结束还没起好就隔一会儿再读（最多 4 次）；只取已有的读 1 次；读不到返回 null", async () => {
    const reads: Array<{ sessionId: string; cwd: string }> = [];
    const answers: Array<ClaudeSessionTitleInfo | undefined | Error> = [];
    const sdk: ClaudeSdk = {
      query: () => {
        throw new Error("no query in this test");
      },
      sessionExists: async () => false,
      sessionInfo: async (sessionId, cwd) => {
        reads.push({ sessionId, cwd });
        const next = answers.shift();
        if (next instanceof Error) throw next;
        return next;
      },
    };
    const logs: Array<Record<string, unknown>> = [];
    const runtime = new ClaudeRuntime({ resolveExecutable: () => "/usr/local/bin/claude", env: () => ({}), sdk, titlePollMs: 1, log: (line) => logs.push(line) });
    const threadRef = { runtimeId: "claude-code", runtimeKind: "claude", threadId: "claude-thread" };
    const ask = (mayGenerate?: boolean) =>
      runtime.sessionTitle({ sessionId: "s-1", threadRef, cwd: "/repo", firstMessage: "梳理一下当前情况", model: null, ...(mayGenerate === undefined ? {} : { mayGenerate }) });

    answers.push(undefined, new Error("disk"), { customTitle: "" }, { customTitle: "当前情况梳理" });
    expect(await ask()).toBe("当前情况梳理");
    expect(reads).toHaveLength(4);
    expect(reads[0]).toEqual({ sessionId: "claude-thread", cwd: "/repo" });
    expect(logs.map((line) => line["event"])).toEqual(["claude.session_info_failed"]);

    answers.push(undefined, { customTitle: "迟到的名字" });
    expect(await ask(false)).toBeNull();
    expect(reads).toHaveLength(5);

    answers.length = 0;
    expect(await ask()).toBeNull();
    expect(reads).toHaveLength(9);

    const withoutInfo = new ClaudeRuntime({ resolveExecutable: () => "/usr/local/bin/claude", env: () => ({}), sdk: { query: sdk.query, sessionExists: sdk.sessionExists } });
    expect(await withoutInfo.sessionTitle({ sessionId: "s-1", threadRef, cwd: "/repo", firstMessage: "x", model: null })).toBeNull();
  });
});

describe("Claude Code 跟随默认时实际会用的模型", () => {
  const runtimeWith = (settings: { model?: string; env?: Record<string, string> } | Error | null, env: Record<string, string> = {}) => {
    const calls: unknown[] = [];
    const sdk: ClaudeSdk = {
      query: () => {
        throw new Error("不该起查询");
      },
      sessionExists: async () => false,
      ...(settings === null
        ? {}
        : {
            resolveSettings: async (options: unknown) => {
              calls.push(options);
              if (settings instanceof Error) throw settings;
              return { effective: settings };
            },
          }),
    };
    return { runtime: new ClaudeRuntime({ resolveExecutable: () => "/usr/local/bin/claude", env: () => env, sdk }), calls };
  };

  it("设置里的 model（终端 /model 写的）；只读用户级设置，不起进程", async () => {
    const { runtime, calls } = runtimeWith({ model: " opus " });
    expect(await runtime.defaultModel()).toBe("opus");
    expect(calls).toEqual([{ settingSources: ["user"] }]);
  });

  it("先后：设置 env 的 ANTHROPIC_MODEL > 启动环境的 ANTHROPIC_MODEL > 设置的 model", async () => {
    expect(await runtimeWith({ model: "opus", env: { ANTHROPIC_MODEL: "claude-fable-5-1" } }, { ANTHROPIC_MODEL: "sonnet" }).runtime.defaultModel()).toBe("claude-fable-5-1");
    expect(await runtimeWith({ model: "opus" }, { ANTHROPIC_MODEL: "sonnet" }).runtime.defaultModel()).toBe("sonnet");
    expect(await runtimeWith(null, { ANTHROPIC_MODEL: "sonnet" }).runtime.defaultModel()).toBe("sonnet");
  });

  it("没设、读不到、SDK 没有这个函数：null（界面照 Claude 报的账号推荐默认）", async () => {
    expect(await runtimeWith({}).runtime.defaultModel()).toBeNull();
    expect(await runtimeWith({ model: "  " }).runtime.defaultModel()).toBeNull();
    expect(await runtimeWith(new Error("坏的设置文件")).runtime.defaultModel()).toBeNull();
    expect(await runtimeWith(null).runtime.defaultModel()).toBeNull();
  });
});

describe("后台任务与 Agent 自己继续（会话莫名中断、一直显示在跑）", () => {
  const taskNotification = (taskId: string) => ({
    type: "user",
    message: { role: "user", content: `<task-notification>\n<task-id>${taskId}</task-id>\n<status>completed</status>\n</task-notification>` },
    parent_tool_use_id: null,
  });
  const tasksChanged = (ids: string[]) => ({ type: "system", subtype: "background_tasks_changed", tasks: ids.map((id) => ({ task_id: id, type: "local_bash" })) });
  const turnIdOf = (event: RuntimeEventDraft) => ((event.payload as Record<string, JsonValue>)["turn"] as Record<string, JsonValue>)["id"];

  async function firstTurnDone(context: ReturnType<typeof setup>, messages: unknown[] = []) {
    const threadRef = await started(context);
    await context.runtime.startTurn(turnInput(threadRef, "跑个后台脚本"));
    await vi.waitFor(() => expect(context.queries).toHaveLength(1));
    const query = context.queries[0]!;
    for (const message of messages) query.emit(message);
    query.emit(success);
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    return { threadRef, query };
  }

  it("回合结束后 Claude 收到后台任务的通知自己接着干：补一个 trigger = agent 的回合，条目归到它下面，result 到了照常收口", async () => {
    const context = setup();
    const { query } = await firstTurnDone(context);
    query.emit(taskNotification("b1"));
    query.emit(stream({ type: "message_start", message: { id: "m-agent" } }));
    query.emit(assistant("m-agent", [{ type: "text", text: "后台脚本跑完了" }]));
    query.emit(success);
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(2));
    const agentStarted = context.ofType("turn.started").at(-1)!;
    expect(agentStarted.payload).toMatchObject({ turn: { status: "inProgress", trigger: "agent" } });
    const agentTurnId = turnIdOf(agentStarted);
    expect(turnIdOf(context.ofType("turn.completed").at(-1)!)).toBe(agentTurnId);
    const message = context.ofType("item.completed").find((event) => ((event.payload as Record<string, JsonValue>)["item"] as Record<string, JsonValue>)["type"] === "agentMessage");
    expect(message?.turnRef).toEqual({ threadId: agentStarted.threadRef!.threadId, turnId: agentTurnId });
  });

  it("Claude 自己接着干的那段没给 result 就说闲下来了（session_state_changed idle）：照常记完成；只有状态变化、没调模型的不补回合", async () => {
    const context = setup();
    const { query } = await firstTurnDone(context);
    query.emit({ type: "system", subtype: "session_state_changed", state: "idle" });
    query.emit({ type: "system", subtype: "session_state_changed", state: "running" });
    query.emit({ ...success, result: "", origin: { kind: "task-notification" } });
    query.emit(taskNotification("b1"));
    query.emit(assistant("m-agent", [{ type: "text", text: "好了" }]));
    query.emit({ type: "system", subtype: "session_state_changed", state: "idle" });
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(2));
    expect(context.ofType("turn.completed").at(-1)!.payload).toMatchObject({ turn: { status: "completed" } });
    expect(context.ofType("turn.started")).toHaveLength(2);
  });

  it("发出的消息带回合 ID；不是这个回合的 result（Claude 自己那段的、带的是别的 ID）不收口，带它 ID 的才收口（2026-10-23 实测）", async () => {
    const context = setup();
    const threadRef = await started(context);
    const { turnRef } = await context.runtime.startTurn(turnInput(threadRef, "进度如何"));
    await vi.waitFor(() => expect(context.queries[0]?.received).toHaveLength(1));
    const query = context.queries[0]!;
    expect(query.received[0]!.uuid).toBe(turnRef.turnId);
    // 续接时 Claude 先为被杀掉的后台任务补报一个空 result（来源 task-notification、不带 ID）。
    query.emit({ type: "system", subtype: "task_notification", task_id: "a1", status: "stopped" });
    query.emit({ ...success, result: "", origin: { kind: "task-notification" } });
    query.emit({ ...success, user_message_uuids: ["别的消息"] });
    query.emit(stream({ type: "message_start", message: { id: "m-reply" } }));
    query.emit({ ...assistant("m-reply", [{ type: "text", text: "8 个任务被中断了" }]), user_message_uuid: turnRef.turnId, user_message_uuids: [turnRef.turnId] });
    await vi.waitFor(() => expect(context.ofType("item.completed")).toHaveLength(2));
    expect(context.ofType("turn.completed")).toHaveLength(0);
    expect(context.ofType("turn.started")).toHaveLength(1);
    expect(context.ofType("usage.updated").length).toBeGreaterThanOrEqual(2);
    expect(context.ofType("item.completed")[1]!.turnRef).toEqual({ threadId: threadRef.threadId, turnId: turnRef.turnId });
    query.emit({ ...success, user_message_uuid: turnRef.turnId, user_message_uuids: [turnRef.turnId] });
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    expect(turnIdOf(context.ofType("turn.completed")[0]!)).toBe(turnRef.turnId);
  });

  it("回过这个回合的消息却没给 result 就说闲下来了：以闲下来收口；还没回过（消息可能还在排队）时不按它收口", async () => {
    const context = setup();
    const threadRef = await started(context);
    const { turnRef } = await context.runtime.startTurn(turnInput(threadRef, "一"));
    await vi.waitFor(() => expect(context.queries[0]?.received).toHaveLength(1));
    const query = context.queries[0]!;
    query.emit({ type: "system", subtype: "session_state_changed", state: "idle" });
    query.emit(stream({ type: "message_start", message: { id: "m" } }, null));
    query.emit({ ...stream({ type: "message_start", message: { id: "m" } }), user_message_uuid: turnRef.turnId });
    query.emit({ type: "system", subtype: "session_state_changed", state: "idle" });
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    expect(turnIdOf(context.ofType("turn.completed")[0]!)).toBe(turnRef.turnId);
    expect(context.ofType("turn.started")).toHaveLength(1);
  });

  it("Claude 说开始干活（running）就占住回合：这时发的消息排在它后面，它的过程不算到这条消息上；它做完了才发出去", async () => {
    const context = setup();
    const { threadRef, query } = await firstTurnDone(context);
    query.emit({ type: "system", subtype: "session_state_changed", state: "running" });
    query.emit({ type: "system", subtype: "init", model: "claude-x" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const { turnRef } = await context.runtime.startTurn(turnInput(threadRef, "进度如何"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(query.received).toHaveLength(1);
    expect(context.ofType("turn.started")).toHaveLength(1);
    query.emit(stream({ type: "message_start", message: { id: "m-agent" } }));
    query.emit(assistant("m-agent", [{ type: "text", text: "后台任务跑完了" }]));
    query.emit({ ...success, origin: { kind: "task-notification" } });
    await vi.waitFor(() => expect(query.received).toHaveLength(2));
    expect(query.received[1]!.uuid).toBe(turnRef.turnId);
    const starts = context.ofType("turn.started");
    expect(starts.map((event) => ((event.payload as Record<string, JsonValue>)["turn"] as Record<string, JsonValue>)["trigger"] ?? null)).toEqual([null, "agent", null]);
    const agentTurnId = turnIdOf(starts[1]!);
    const reply = context.ofType("item.completed").find((event) => ((event.payload as Record<string, JsonValue>)["item"] as Record<string, JsonValue>)["text"] === "后台任务跑完了");
    expect(reply?.turnRef?.turnId).toBe(agentTurnId);
    expect(turnIdOf(starts[2]!)).toBe(turnRef.turnId);
    // 占住期间 init 报的事件不挂在还没报出去的回合上。
    expect(context.events.filter((event) => event.turnRef?.turnId === agentTurnId).at(0)?.type).toBe("turn.started");
  });

  it("占住了却没真干活（空 result、闲下来）：不报回合，静默收口后才把排着的消息发出去", async () => {
    const context = setup({ agentReserveMs: 10_000 });
    const { threadRef, query } = await firstTurnDone(context);
    const running = { type: "system", subtype: "session_state_changed", state: "running" };
    const pause = () => new Promise((resolve) => setTimeout(resolve, 30));
    query.emit(running);
    await pause();
    expect(context.runtime.backgroundOnlySessions()).toBe(1);
    await context.runtime.startTurn(turnInput(threadRef, "二"));
    await pause();
    expect(query.received).toHaveLength(1);
    query.emit({ ...success, result: "", origin: { kind: "task-notification" } });
    await vi.waitFor(() => expect(query.received).toHaveLength(2));
    query.emit(success);
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(2));
    query.emit(running);
    await pause();
    await context.runtime.startTurn(turnInput(threadRef, "三"));
    await pause();
    expect(query.received).toHaveLength(2);
    query.emit({ type: "system", subtype: "session_state_changed", state: "idle" });
    await vi.waitFor(() => expect(query.received).toHaveLength(3));
    expect(context.ofType("turn.started").every((event) => ((event.payload as Record<string, JsonValue>)["turn"] as Record<string, JsonValue>)["trigger"] === undefined)).toBe(true);
  });

  it("占住后迟迟不回话：Claude 还在动（请求模型、重试）就顺延，没动静到点放开；开始压缩上下文算真干活", async () => {
    const context = setup({ agentReserveMs: 300 });
    const { threadRef, query } = await firstTurnDone(context);
    query.emit({ type: "system", subtype: "session_state_changed", state: "running" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await context.runtime.startTurn(turnInput(threadRef, "二"));
    for (let i = 0; i < 10; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 60));
      query.emit({ type: "system", subtype: "status", status: "requesting" });
    }
    expect(query.received).toHaveLength(1);
    await vi.waitFor(() => expect(query.received).toHaveLength(2), { timeout: 2_000 });
    query.emit(success);
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(2));
    // 自己接着干、先压缩上下文：报出回合，压缩提示归在它下面。
    query.emit({ type: "system", subtype: "session_state_changed", state: "running" });
    query.emit({ type: "system", subtype: "status", status: "compacting" });
    await vi.waitFor(() => expect(context.ofType("turn.started")).toHaveLength(3));
    expect(context.ofType("turn.started").at(-1)!.payload).toMatchObject({ turn: { trigger: "agent" } });
  });

  it("关进程时还占着没报出的那段：一起放掉，不再拉起进程", async () => {
    const context = setup({ agentReserveMs: 40 });
    const { threadRef, query } = await firstTurnDone(context);
    query.emit({ type: "system", subtype: "session_state_changed", state: "running" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await context.runtime.startTurn(turnInput(threadRef, "二"));
    context.runtime.close();
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(context.queries).toHaveLength(1);
    expect(context.runtime.backgroundOnlySessions()).toBe(0);
  });

  it("有后台任务在跑时不按闲置关进程；任务都结束后照常计闲置", async () => {
    const context = setup({ idleMs: 30, backgroundIdleMaxMs: 60_000 });
    const { query } = await firstTurnDone(context, [tasksChanged(["b1"])]);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(query.calls).not.toContain("close");
    query.emit(tasksChanged([]));
    await vi.waitFor(() => expect(query.calls).toContain("close"));
    expect(context.ofType("runtime.warning").filter((event) => (event.payload as Record<string, JsonValue>)["code"] === "agent-background-tasks-ended")).toHaveLength(0);
  });

  it("后台任务等太久到了上限：关掉时在时间线上说一声结束了几个后台任务；没有任务列表的 CLI 按 task_started / task_notification 记；读到的文件里有那句话不算", async () => {
    const context = setup({ idleMs: 30, backgroundIdleMaxMs: 60 });
    const { query } = await firstTurnDone(context, [
      { type: "system", subtype: "task_started", task_id: "bash_1" },
      { type: "system", subtype: "task_started", task_id: "bash_2" },
      { type: "system", subtype: "task_started", task_id: "watch_1", ambient: true },
      assistant("m", [{ type: "tool_use", id: "tu-3", name: "Read", input: { file_path: "/repo/claude-runtime.test.ts" } }]),
      toolResult("tu-3", "Command running in background with ID: bash_9.\n<task-notification><task-id>bash_2</task-id></task-notification>"),
    ]);
    query.emit({ type: "system", subtype: "task_notification", task_id: "bash_1", status: "completed" });
    query.emit(assistant("m-agent", [{ type: "text", text: "bash_1 跑完了" }]));
    query.emit({ ...success, origin: { kind: "task-notification" } });
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(2));
    await vi.waitFor(() => expect(query.calls).toContain("close"));
    const warnings = context.ofType("runtime.warning").filter((event) => (event.payload as Record<string, JsonValue>)["code"] === "agent-background-tasks-ended");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.payload).toMatchObject({ params: { agent: "Claude Code", count: 1 } });
  });

  it("换权限档要重启进程、进程自己退出时：后台任务还在就说一声；闲着只剩后台任务的会话算作在运行", async () => {
    const context = setup();
    const { threadRef, query } = await firstTurnDone(context, [tasksChanged(["b1", "b2"])]);
    expect(context.runtime.backgroundOnlySessions()).toBe(1);
    // 跨只读档：重启进程（续接），两个后台任务随之结束。
    await context.runtime.startTurn(turnInput(threadRef, "只读看看", "readonly"));
    await vi.waitFor(() => expect(query.calls).toContain("close"));
    await vi.waitFor(() => expect(context.queries).toHaveLength(2));
    const ended = () => context.ofType("runtime.warning").filter((event) => (event.payload as Record<string, JsonValue>)["code"] === "agent-background-tasks-ended");
    expect(ended().map((event) => (event.payload as Record<string, JsonValue>)["params"])).toEqual([{ agent: "Claude Code", count: 2 }]);
    expect(context.runtime.backgroundOnlySessions()).toBe(0);
    const second = context.queries[1]!;
    second.emit(tasksChanged(["b3"]));
    second.emit(success);
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(2));
    second.closed = true;
    second.fail(new Error("claude exited"));
    await vi.waitFor(() => expect(ended()).toHaveLength(2));
  });

  it("查询启动期间点了停止：启动完成后照样按闲置关进程", async () => {
    const context = setup({ idleMs: 30, startDelayMs: 50 });
    const threadRef = await started(context);
    const { turnRef } = await context.runtime.startTurn(turnInput(threadRef, "一"));
    await context.runtime.interrupt({ sessionId: "s-1", threadRef, turnId: turnRef.turnId });
    await vi.waitFor(() => expect(context.queries).toHaveLength(1));
    await vi.waitFor(() => expect(context.queries[0]!.calls).toContain("close"));
    expect(context.queries[0]!.received).toHaveLength(0);
  });
});

describe("回合进行中发的消息照常交给 Claude（需求「运行中发消息」；2026-12-12 实测 Claude Code 2.1.337）", () => {
  const init = { type: "system", subtype: "init", model: "claude-x", capabilities: ["interrupt_receipt_v1", "msg_lifecycle_v1"] };
  const lifecycle = (uuid: string, state: "queued" | "started" | "completed" | "cancelled") => ({ type: "command_lifecycle", command_uuid: uuid, state });
  const idle = { type: "system", subtype: "session_state_changed", state: "idle" };
  const send = (threadRef: ThreadRef, text: string, clientTurnId: string, extra: Record<string, unknown> = {}) => ({ ...turnInput(threadRef, text), clientTurnId, mayJoinRunningTurn: true, ...extra });
  const done = (uuid: string, uuids: string[] = [uuid]) => ({ ...success, user_message_uuid: uuid, user_message_uuids: uuids });
  const stopped = (uuid: string) => ({ ...done(uuid), subtype: "error_during_execution", is_error: true, errors: [] });
  const turnOf = (event: RuntimeEventDraft) => ((event.payload as Record<string, JsonValue>)["turn"] as Record<string, JsonValue>)["id"];
  const itemOf = (event: RuntimeEventDraft) => (event.payload as Record<string, JsonValue>)["item"] as Record<string, JsonValue>;
  /** 归属证据：哪条消息（clientId）被哪个回合收下。 */
  const evidence = (context: ReturnType<typeof setup>) =>
    context.ofType("item.completed").flatMap((event) => (itemOf(event)["type"] === "userMessage" ? [{ clientId: itemOf(event)["clientId"], turnId: event.turnRef?.turnId }] : []));
  const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

  /** 第一条在跑；Claude 已报能力（capabilities = false 模拟不报消息状态的老版本）。 */
  async function running(context: ReturnType<typeof setup>, capabilities = true) {
    const threadRef = await started(context);
    const first = await context.runtime.startTurn(send(threadRef, "一", "c-a"));
    await vi.waitFor(() => expect(context.queries[0]?.received).toHaveLength(1));
    const query = context.queries[0]!;
    if (capabilities) query.emit(init);
    await tick();
    const next = async (text: string, clientTurnId: string, extra: Record<string, unknown> = {}) => (await context.runtime.startTurn(send(threadRef, text, clientTurnId, extra))).turnRef.turnId;
    return { threadRef, query, a: first.turnRef.turnId, next };
  }

  it("工具轮之间被取走：立刻交给 Claude、不另开回合；它报取走时在当前回合上记归属证据，只收口一次", async () => {
    const context = setup();
    const { query, a, next } = await running(context);
    const b = await next("补充", "c-b");
    await vi.waitFor(() => expect(query.received).toHaveLength(2));
    expect(query.received[1]!.uuid).toBe(b);
    expect(context.ofType("turn.started")).toHaveLength(1);
    // 开回合的消息自己也有一条证据（界面据此分「新一轮」与「并入」）
    expect(evidence(context)).toEqual([{ clientId: "c-a", turnId: a }]);
    query.emit(lifecycle(b, "queued"));
    query.emit(lifecycle(b, "started"));
    await vi.waitFor(() => expect(evidence(context)).toEqual([{ clientId: "c-a", turnId: a }, { clientId: "c-b", turnId: a }]));
    expect(context.ofType("turn.completed")).toHaveLength(0);
    query.emit(lifecycle(b, "completed"));
    query.emit(done(a, [a, b]));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    expect(turnOf(context.ofType("turn.completed")[0]!)).toBe(a);
    await tick();
    expect(context.ofType("turn.started")).toHaveLength(1);
    expect(query.received).toHaveLength(2);
  });

  it("当前回合先结束：收口的同一刻接成下一轮（消息已在 Claude 手里，不再推一次），之后带它 ID 的帧与 result 归它", async () => {
    const context = setup();
    const { query, a, next } = await running(context);
    const b = await next("下一件事", "c-b");
    query.emit(lifecycle(b, "queued"));
    query.emit(done(a));
    await vi.waitFor(() => expect(context.ofType("turn.started")).toHaveLength(2));
    const types = context.events.map((event) => event.type);
    expect(types.indexOf("turn.completed")).toBeLessThan(types.lastIndexOf("turn.started"));
    expect(turnOf(context.ofType("turn.started")[1]!)).toBe(b);
    expect(evidence(context)).toEqual([{ clientId: "c-a", turnId: a }, { clientId: "c-b", turnId: b }]);
    query.emit(lifecycle(a, "completed"));
    query.emit(lifecycle(b, "started"));
    query.emit({ ...stream({ type: "message_start", message: { id: "m-b" } }), user_message_uuid: b });
    query.emit({ ...assistant("m-b", [{ type: "text", text: "好的" }]), user_message_uuid: b });
    query.emit(done(b));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(2));
    expect(turnOf(context.ofType("turn.completed")[1]!)).toBe(b);
    expect(context.ofType("item.completed").find((event) => itemOf(event)["text"] === "好的")?.turnRef?.turnId).toBe(b);
    expect(query.received).toHaveLength(2);
  });

  it("几条被 Claude 合成一轮：第一条接成当前回合，后面的记为并入它；带最后一条 ID 的帧与 result 归这一轮", async () => {
    const context = setup();
    const { query, a, next } = await running(context);
    const b = await next("二", "c-b");
    const c = await next("三", "c-c");
    query.emit(done(a));
    await vi.waitFor(() => expect(context.ofType("turn.started")).toHaveLength(2));
    query.emit(lifecycle(b, "started"));
    query.emit(lifecycle(c, "started"));
    await vi.waitFor(() => expect(evidence(context)).toContainEqual({ clientId: "c-c", turnId: b }));
    query.emit({ ...assistant("m-bc", [{ type: "text", text: "两件一起" }]), user_message_uuid: c });
    query.emit(idle);
    // 带的是并进来那条的 ID：算这一轮回过话了，空闲即收口
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(2));
    expect(turnOf(context.ofType("turn.completed")[1]!)).toBe(b);
    expect(context.ofType("turn.started")).toHaveLength(2);

    const again = setup();
    const other = await running(again);
    const d = await other.next("二", "c-b");
    const e = await other.next("三", "c-c");
    other.query.emit(done(other.a));
    await vi.waitFor(() => expect(again.ofType("turn.started")).toHaveLength(2));
    other.query.emit(lifecycle(d, "started"));
    other.query.emit(lifecycle(e, "started"));
    other.query.emit(done(e, [d, e]));
    await vi.waitFor(() => expect(again.ofType("turn.completed")).toHaveLength(2));
    expect(turnOf(again.ofType("turn.completed")[1]!)).toBe(d);
    await tick();
    expect(again.ofType("turn.started")).toHaveLength(2);
  });

  it("不能直接交的照旧排在后面：没带并入标记、这个版本不报消息状态、要换档位或模型、前面已有在等的", async () => {
    const plain = setup();
    const first = await running(plain);
    await plain.runtime.startTurn({ ...turnInput(first.threadRef, "二"), clientTurnId: "c-b" });
    await tick();
    expect(first.query.received).toHaveLength(1);

    const old = setup();
    const second = await running(old, false);
    await second.next("二", "c-b");
    await tick();
    expect(second.query.received).toHaveLength(1);

    const context = setup();
    const { query, a, next } = await running(context);
    const b = await next("只读看看", "c-b", { approvalMode: "readonly" });
    const c = await next("三", "c-c");
    await tick();
    expect(query.received).toHaveLength(1);
    // 当前回合结束后按原来的先后发出：只读要重启查询
    query.emit(done(a));
    await vi.waitFor(() => expect(context.queries).toHaveLength(2));
    await vi.waitFor(() => expect(context.queries[1]!.received).toHaveLength(1));
    expect(context.queries[1]!.received[0]!.uuid).toBe(b);
    context.queries[1]!.emit(done(b));
    await vi.waitFor(() => expect(context.queries).toHaveLength(3));
    await vi.waitFor(() => expect(context.queries[2]!.received).toHaveLength(1));
    expect(context.queries[2]!.received[0]!.uuid).toBe(c);

    const model = setup();
    const third = await running(model);
    await third.next("换个模型", "c-b", { model: "claude-y" });
    await tick();
    expect(third.query.received).toHaveLength(1);
  });

  it("停止只停当前这一轮：Claude 手里排着的消息不撤回，接着作为下一轮", async () => {
    const context = setup({ cancel: "ok" });
    const { threadRef, query, a, next } = await running(context);
    const b = await next("下一件事", "c-b");
    await context.runtime.interrupt({ sessionId: "s-1", threadRef, turnId: a });
    expect(query.calls).toContain("interrupt");
    expect(query.calls.some((call) => call.startsWith("cancelAsyncMessage"))).toBe(false);
    query.emit(stopped(a));
    await vi.waitFor(() => expect(context.ofType("turn.started")).toHaveLength(2));
    expect(turnOf(context.ofType("turn.interrupted")[0]!)).toBe(a);
    expect(turnOf(context.ofType("turn.started")[1]!)).toBe(b);
  });

  it("只停还排着的那一条：撤得回就给它终态、不动正在跑的回合；已被取走的归当前回合", async () => {
    const context = setup({ cancel: "ok" });
    const { threadRef, query, a, next } = await running(context);
    const b = await next("补充", "c-b");
    await context.runtime.interrupt({ sessionId: "s-1", threadRef, turnId: b });
    expect(query.calls).toContain("cancelAsyncMessage:" + b);
    expect(query.calls).not.toContain("interrupt");
    await vi.waitFor(() => expect(context.ofType("turn.interrupted")).toHaveLength(1));
    expect(turnOf(context.ofType("turn.interrupted")[0]!)).toBe(b);
    // Claude 随后报它取消：不重复给终态；当前回合照常结束，不再接它
    query.emit(lifecycle(b, "cancelled"));
    query.emit(done(a));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    await tick();
    expect(context.ofType("turn.started")).toHaveLength(1);
    expect(context.ofType("turn.interrupted")).toHaveLength(1);

    const taken = setup({ cancel: "taken" });
    const other = await running(taken);
    const c = await other.next("补充", "c-b");
    await expect(taken.runtime.interrupt({ sessionId: "s-1", threadRef: other.threadRef, turnId: c })).rejects.toThrow(/no active turn/);
    other.query.emit(lifecycle(c, "started"));
    await vi.waitFor(() => expect(evidence(taken)).toContainEqual({ clientId: "c-b", turnId: other.a }));
    expect(other.query.calls).not.toContain("interrupt");
  });

  it("接成了下一轮、Claude 还没开始它时点停止：撤回这条消息即可；没法按条撤回时等它真的开始再中断", async () => {
    const context = setup({ cancel: "ok" });
    const { threadRef, query, a, next } = await running(context);
    const b = await next("下一件事", "c-b");
    query.emit(done(a));
    await vi.waitFor(() => expect(context.ofType("turn.started")).toHaveLength(2));
    await context.runtime.interrupt({ sessionId: "s-1", threadRef, turnId: b });
    await vi.waitFor(() => expect(context.ofType("turn.interrupted")).toHaveLength(1));
    expect(context.ofType("turn.interrupted")[0]).toMatchObject({ payload: { turn: { id: b, status: "interrupted", error: null } } });
    expect(query.calls).not.toContain("interrupt");

    const bare = setup();
    const other = await running(bare);
    const c = await other.next("下一件事", "c-b");
    other.query.emit(done(other.a));
    await vi.waitFor(() => expect(bare.ofType("turn.started")).toHaveLength(2));
    await bare.runtime.interrupt({ sessionId: "s-1", threadRef: other.threadRef, turnId: c });
    expect(other.query.calls).not.toContain("interrupt");
    other.query.emit(lifecycle(c, "started"));
    await vi.waitFor(() => expect(other.query.calls).toContain("interrupt"));
    other.query.emit(stopped(c));
    await vi.waitFor(() => expect(bare.ofType("turn.interrupted")).toHaveLength(1));
    expect(turnOf(bare.ofType("turn.interrupted")[0]!)).toBe(c);
  });

  it("Claude 进程中途退出：手里排着的收回来，在新进程里按原顺序发出；接成当前回合还没开始的重推一次、不重复报开始", async () => {
    const context = setup();
    const { query, a, next } = await running(context);
    const b = await next("二", "c-b");
    const c = await next("三", "c-c");
    query.fail(new Error("boom"));
    await vi.waitFor(() => expect(context.queries).toHaveLength(2));
    await vi.waitFor(() => expect(context.queries[1]!.received).toHaveLength(1));
    expect(context.queries[1]!.received[0]!.uuid).toBe(b);
    expect(context.ofType("turn.completed")[0]).toMatchObject({ payload: { turn: { id: a, status: "failed" } } });
    expect(context.ofType("turn.started").map(turnOf)).toEqual([a, b]);
    context.queries[1]!.emit(done(b));
    await vi.waitFor(() => expect(context.queries[1]!.received).toHaveLength(2));
    expect(context.queries[1]!.received[1]!.uuid).toBe(c);

    const again = setup();
    const other = await running(again);
    const d = await other.next("二", "c-b");
    other.query.emit(done(other.a));
    await vi.waitFor(() => expect(again.ofType("turn.started")).toHaveLength(2));
    other.query.fail(new Error("boom"));
    await vi.waitFor(() => expect(again.queries).toHaveLength(2));
    await vi.waitFor(() => expect(again.queries[1]!.received).toHaveLength(1));
    expect(again.queries[1]!.received[0]!.uuid).toBe(d);
    expect(again.ofType("turn.started")).toHaveLength(2);
    expect(again.ofType("turn.completed")).toHaveLength(1);
    // 再退出一次：不再重推，按失败收口
    again.queries[1]!.fail(new Error("boom again"));
    await vi.waitFor(() => expect(again.ofType("turn.completed")).toHaveLength(2));
    expect(again.ofType("turn.completed")[1]).toMatchObject({ payload: { turn: { id: d, status: "failed" } } });
    await tick();
    expect(again.queries).toHaveLength(2);
  });

  it("兜底：result 的名单里有而没报取走的按并入记在终态之前；Claude 确认收到却空闲了、或它自己取消了，如实记为没处理", async () => {
    const context = setup();
    const { query, a, next } = await running(context);
    const b = await next("补充", "c-b");
    query.emit(done(a, [a, b]));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    expect(evidence(context)).toEqual([{ clientId: "c-a", turnId: a }, { clientId: "c-b", turnId: a }]);
    const types = context.events.map((event) => event.type);
    expect(types.lastIndexOf("item.completed")).toBeLessThan(types.indexOf("turn.completed"));
    await tick();
    expect(context.ofType("turn.started")).toHaveLength(1);

    const unhandled = setup({ unhandledGraceMs: 60 });
    const other = await running(unhandled);
    const c = await other.next("下一件事", "c-b");
    other.query.emit(done(other.a));
    await vi.waitFor(() => expect(unhandled.ofType("turn.started")).toHaveLength(2));
    // 还没确认收到：说不清它拿没拿到，到点也不收口
    other.query.emit(idle);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(unhandled.ofType("turn.completed")).toHaveLength(1);
    other.query.emit(lifecycle(c, "queued"));
    other.query.emit(idle);
    // 不当场下结论（这次空闲可能是它取走消息之前报的），过一会儿还没动静才算
    await tick();
    expect(unhandled.ofType("turn.completed")).toHaveLength(1);
    await vi.waitFor(() => expect(unhandled.ofType("turn.completed")).toHaveLength(2));
    expect(unhandled.ofType("turn.completed")[1]).toMatchObject({ payload: { turn: { id: c, status: "failed", error: { message: expect.stringMatching(/without handling.*It wasn't run; send it again/) as unknown as string } } } });

    const dropped = setup();
    const third = await running(dropped);
    const e = await third.next("补充", "c-b");
    third.query.emit(lifecycle(e, "cancelled"));
    await vi.waitFor(() => expect(dropped.ofType("turn.completed")).toHaveLength(1));
    // 说明里的「It wasn't run; send it again」是界面认这类失败、换成看的人的语言的依据（web 的 turnErrorKind）
    expect(dropped.ofType("turn.completed")[0]).toMatchObject({ payload: { turn: { id: e, status: "failed", error: { message: expect.stringContaining("It wasn't run; send it again") as unknown as string } } } });
    // 失败的回合和这条消息对得上（界面的「重试」据此找到它），证据挂在它自己的回合上、不落到正在跑的那一轮
    expect(evidence(dropped)).toEqual([{ clientId: "c-a", turnId: third.a }, { clientId: "c-b", turnId: e }]);
    third.query.emit(done(third.a));
    await vi.waitFor(() => expect(dropped.ofType("turn.completed")).toHaveLength(2));
    await tick();
    expect(dropped.ofType("turn.started")).toHaveLength(1);
  });

  it("空闲之后它开始了就不算没处理：报空闲后才取走的、让上一轮以空闲收口的那一次，都不把接过来的这条判成失败", async () => {
    const late = setup({ unhandledGraceMs: 60 });
    const { query, a, next } = await running(late);
    const b = await next("下一件事", "c-b");
    query.emit(lifecycle(b, "queued"));
    query.emit(done(a));
    await vi.waitFor(() => expect(late.ofType("turn.started")).toHaveLength(2));
    query.emit(idle);
    query.emit(lifecycle(b, "started"));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(late.ofType("turn.completed")).toHaveLength(1);
    query.emit(done(b));
    await vi.waitFor(() => expect(late.ofType("turn.completed")).toHaveLength(2));
    expect(late.ofType("turn.completed")[1]).toMatchObject({ payload: { turn: { id: b, status: "completed" } } });

    // 当前回合回过话、没给 result 就空闲了（以空闲收口）：同一次空闲不把刚接过来的那条判成没处理
    const closing = setup({ unhandledGraceMs: 10_000 });
    const other = await running(closing);
    const c = await other.next("下一件事", "c-b");
    other.query.emit(lifecycle(c, "queued"));
    other.query.emit({ ...stream({ type: "message_start", message: { id: "m-1" } }), user_message_uuid: other.a });
    other.query.emit(idle);
    await vi.waitFor(() => expect(closing.ofType("turn.started")).toHaveLength(2));
    await tick();
    expect(closing.ofType("turn.completed")).toHaveLength(1);
    expect(turnOf(closing.ofType("turn.completed")[0]!)).toBe(other.a);
    other.query.emit(lifecycle(c, "started"));
    other.query.emit(done(c));
    await vi.waitFor(() => expect(closing.ofType("turn.completed")).toHaveLength(2));
    expect(closing.ofType("turn.completed")[1]).toMatchObject({ payload: { turn: { id: c, status: "completed" } } });
  });

  it("交出之后换了档位：还排着的收回来、等当前回合结束后在新档位的查询里发；撤不回的也不在旧查询里接成下一轮", async () => {
    const context = setup({ cancel: "ok" });
    const { threadRef, query, a, next } = await running(context);
    const b = await next("补充", "c-b");
    await vi.waitFor(() => expect(query.received).toHaveLength(2));
    await context.runtime.setApprovalMode({ threadRef, approvalMode: "readonly" });
    expect(query.calls).toContain("cancelAsyncMessage:" + b);
    // Claude 随后报它取消：这是我们收回的，不给终态
    query.emit(lifecycle(b, "cancelled"));
    // 收回之后再发的排在它后面，不抢先
    const c = await next("三", "c-c", { approvalMode: "readonly" });
    await tick();
    expect(query.received).toHaveLength(2);
    expect(context.ofType("turn.interrupted")).toHaveLength(0);
    expect(context.ofType("turn.completed")).toHaveLength(0);
    query.emit(done(a));
    // 当前回合结束：换一条只读的查询，按原来的先后发
    await vi.waitFor(() => expect(context.queries).toHaveLength(2));
    expect(query.calls).toContain("close");
    await vi.waitFor(() => expect(context.queries[1]!.received).toHaveLength(1));
    expect(context.queries[1]!.received[0]!.uuid).toBe(b);
    expect(context.ofType("turn.started").map(turnOf)).toEqual([a, b]);
    expect(evidence(context)).toEqual([{ clientId: "c-a", turnId: a }, { clientId: "c-b", turnId: b }]);
    context.queries[1]!.emit(done(b));
    await vi.waitFor(() => expect(context.queries[1]!.received).toHaveLength(2));
    expect(context.queries[1]!.received[1]!.uuid).toBe(c);

    // 没法按条撤回：它留在 Claude 手里；当前回合结束时不接（接了就是在旧档位的查询里跑），关掉查询、在新档位的查询里发
    const stuck = setup();
    const other = await running(stuck);
    const d = await other.next("补充", "c-b");
    await vi.waitFor(() => expect(other.query.received).toHaveLength(2));
    await stuck.runtime.setApprovalMode({ threadRef: other.threadRef, approvalMode: "readonly" });
    other.query.emit(done(other.a));
    await vi.waitFor(() => expect(stuck.queries).toHaveLength(2));
    expect(other.query.calls).toContain("close");
    await vi.waitFor(() => expect(stuck.queries[1]!.received).toHaveLength(1));
    expect(stuck.queries[1]!.received[0]!.uuid).toBe(d);
    expect(stuck.ofType("turn.started").map(turnOf)).toEqual([other.a, d]);
    expect(evidence(stuck)).toEqual([{ clientId: "c-a", turnId: other.a }, { clientId: "c-b", turnId: d }]);

    // 换档之前就被取走的：归当前回合，不收回、不重发
    const joined = setup({ cancel: "taken" });
    const third = await running(joined);
    const e = await third.next("补充", "c-b");
    third.query.emit(lifecycle(e, "started"));
    await vi.waitFor(() => expect(evidence(joined)).toContainEqual({ clientId: "c-b", turnId: third.a }));
    await joined.runtime.setApprovalMode({ threadRef: third.threadRef, approvalMode: "readonly" });
    third.query.emit(done(third.a, [third.a, e]));
    await vi.waitFor(() => expect(joined.ofType("turn.completed")).toHaveLength(1));
    await tick();
    expect(joined.queries).toHaveLength(1);
    expect(joined.ofType("turn.started")).toHaveLength(1);
  });

  it("当前回合自己的消息还没推出去时不往前插：紧跟着来的那条排在它后面", async () => {
    const context = setup();
    const { threadRef, query, a } = await running(context);
    query.emit(done(a));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    // 换模型的一条（先套用设置、再推消息）与紧跟着的一条同时到
    const [b, c] = await Promise.all([
      context.runtime.startTurn(send(threadRef, "二", "c-b", { model: "claude-y" })),
      context.runtime.startTurn(send(threadRef, "三", "c-c", { model: "claude-y" })),
    ]);
    await vi.waitFor(() => expect(query.received).toHaveLength(2));
    await tick();
    expect(query.received.map((message) => message.uuid)).toEqual([a, b.turnRef.turnId]);
    expect(context.ofType("turn.started").map(turnOf)).toEqual([a, b.turnRef.turnId]);
    query.emit(done(b.turnRef.turnId));
    await vi.waitFor(() => expect(query.received).toHaveLength(3));
    expect(query.received[2]!.uuid).toBe(c.turnRef.turnId);
  });

  it("已经并进当前回合的消息：进程退出后随那一轮一起收口，不在新进程里再发一遍", async () => {
    const context = setup();
    const { query, a, next } = await running(context);
    const b = await next("补充", "c-b");
    query.emit(lifecycle(b, "started"));
    await vi.waitFor(() => expect(evidence(context)).toContainEqual({ clientId: "c-b", turnId: a }));
    query.fail(new Error("boom"));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    expect(context.ofType("turn.completed")[0]).toMatchObject({ payload: { turn: { id: a, status: "failed" } } });
    await tick();
    expect(context.queries).toHaveLength(1);
    expect(context.ofType("turn.started")).toHaveLength(1);
  });

  it("接成了下一轮、还没开始时点停止而撤不回（刚被取走）：按正在跑的回合中断；记了「开始就停」的进程退出后不再发", async () => {
    const context = setup({ cancel: "taken" });
    const { threadRef, query, a, next } = await running(context);
    const b = await next("下一件事", "c-b");
    query.emit(done(a));
    await vi.waitFor(() => expect(context.ofType("turn.started")).toHaveLength(2));
    await context.runtime.interrupt({ sessionId: "s-1", threadRef, turnId: b });
    expect(query.calls).toContain("cancelAsyncMessage:" + b);
    expect(query.calls).toContain("interrupt");
    query.emit(stopped(b));
    await vi.waitFor(() => expect(context.ofType("turn.interrupted")).toHaveLength(1));
    expect(turnOf(context.ofType("turn.interrupted")[0]!)).toBe(b);

    // 没法按条撤回、记了「开始就停」；它还没开始进程就没了：按停止给终态，不在新进程里发
    const bare = setup();
    const other = await running(bare);
    const c = await other.next("补充", "c-b");
    await bare.runtime.interrupt({ sessionId: "s-1", threadRef: other.threadRef, turnId: c });
    expect(bare.ofType("turn.interrupted")).toHaveLength(0);
    other.query.fail(new Error("boom"));
    await vi.waitFor(() => expect(bare.ofType("turn.interrupted")).toHaveLength(1));
    expect(turnOf(bare.ofType("turn.interrupted")[0]!)).toBe(c);
    await vi.waitFor(() => expect(bare.ofType("turn.completed")).toHaveLength(1));
    await tick();
    expect(bare.queries).toHaveLength(1);
    expect(bare.ofType("turn.started")).toHaveLength(1);
  });

  it("Claude 刚说要自己接着干、还没报出回合时不提前交；它报出回合后发的可以并进去", async () => {
    const context = setup({ agentReserveMs: 10_000 });
    const { query, a, next } = await running(context);
    query.emit(done(a));
    await vi.waitFor(() => expect(context.ofType("turn.completed")).toHaveLength(1));
    query.emit({ type: "system", subtype: "session_state_changed", state: "running" });
    await tick();
    await next("进度如何", "c-b");
    await tick();
    expect(query.received).toHaveLength(1);

    const joined = setup({ agentReserveMs: 10_000 });
    const other = await running(joined);
    other.query.emit(done(other.a));
    await vi.waitFor(() => expect(joined.ofType("turn.completed")).toHaveLength(1));
    other.query.emit({ type: "system", subtype: "session_state_changed", state: "running" });
    other.query.emit(stream({ type: "message_start", message: { id: "m-agent" } }));
    await vi.waitFor(() => expect(joined.ofType("turn.started")).toHaveLength(2));
    const agentTurnId = turnOf(joined.ofType("turn.started")[1]!);
    const c = await other.next("顺便看下日志", "c-c");
    await vi.waitFor(() => expect(other.query.received).toHaveLength(2));
    other.query.emit(lifecycle(c, "started"));
    await vi.waitFor(() => expect(evidence(joined)).toContainEqual({ clientId: "c-c", turnId: agentTurnId }));
    other.query.emit({ ...success, user_message_uuid: c, user_message_uuids: [c] });
    await vi.waitFor(() => expect(joined.ofType("turn.completed")).toHaveLength(2));
    await tick();
    expect(joined.ofType("turn.started")).toHaveLength(2);
  });
});
