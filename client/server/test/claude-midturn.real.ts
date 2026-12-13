// 回合进行中发的消息照常交给 Claude：真实 Claude Code 实测（docs/02_需求设计/运行中发消息-Claude会话照常送达-需求.md）。
//
// 走 SuDuo 自己的 ClaudeRuntime（官方 Agent SDK → 本机已登录的 claude），在一个临时空目录里跑，只让它执行 `sleep N`。
// 会调用真实模型（默认 haiku，每种情形一两个回合，花费很小）。每种情形都看同一件事：SuDuo 报出的事件里，
// 每条消息恰好有一条归属证据（userMessage 条目，clientId = 这条消息），落在真正收下它的回合上，那个回合有终态。
//
//   fold      Claude 还有工具要跑时来的消息 → 并进当前回合（证据落在当前回合上，不另开回合）
//   next      Claude 不再调工具时来的消息 → 当前回合收口后接着作为下一轮
//   stop      有消息排着时停止当前回合 → 只停这一轮，排着的那条接着作为下一轮
//   withdraw  只停排着的那一条 → 它被撤回，当前回合不受影响
//   two       还有工具要跑时连发两条 → 两条各有着落
//   batch     不再调工具时连发两条 → 两条都排到之后，各有着落（合成一轮，或各成一轮）
//   agent     Claude 自己接着干的回合（后台任务结束后）进行中来的消息 → 同样有着落
//   agentnext Claude 自己接着干的回合不再调工具时来的消息 → 那一轮结束后接着作为下一轮，不被误判成「没有执行」
//   reclaim   消息交出之后换了档位 → 还排着的收回来，等当前回合结束后在新档位的查询里跑，不并进旧档位的这一轮
//   killed   有消息排着时 claude 进程没了 → 当前回合按失败收口，排着的那条在新进程里重发一次
//
// 运行：在 client/server 下 `SUDUO_CLAUDE_BIN=/path/to/claude pnpm verify:claude-midturn [情形...]`
// （不设时找 PATH 里的 claude；不写情形 = 全部）。MIDTURN_DEBUG=1 时把运行时日志打到 stderr。
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { JsonValue, RuntimeEventDraft, ThreadRef } from "@suduo/client-contracts";
import { agentChildEnv } from "../src/application/agents/agent-exec.js";
import { ClaudeRuntime } from "../src/infrastructure/runtime/claude/claude-runtime.js";

const executable = process.env["SUDUO_CLAUDE_BIN"] ?? "claude";
const model = process.env["MIDTURN_CLAUDE_MODEL"] ?? "haiku";
const SESSION = "claude-midturn";

const SLEEPS = (count: number) => `Use the Bash tool to run \`sleep 4\` ${count} times, one call at a time (never in parallel, never in the background). Then reply with the single word: done.`;
const BANANA = "Reply with the single word: banana.";

interface Landing {
  /** 这条消息的证据落在哪个回合上；null = 没有证据。 */
  turnId: string | null;
  /** 证据条数。 */
  count: number;
}

interface Harness {
  events: RuntimeEventDraft[];
  logs: Record<string, unknown>[];
  /** 发一条消息；join = 人在回合进行中直接发的（message-service 的 canSteer 分支）。 */
  send(text: string, clientId: string, join: boolean): Promise<string>;
  interrupt(turnId: string): Promise<void>;
  /** 运行中切换审批档（界面上切档走的就是这个）。 */
  setApprovalMode(mode: "ask" | "auto" | "full" | "readonly"): Promise<void>;
  until(label: string, done: () => boolean, timeoutMs?: number): Promise<void>;
  /** 某个回合的事件类型（按先后）。 */
  terminal(turnId: string): string | null;
  status(turnId: string): string | null;
  started(turnId: string): boolean;
  landing(clientId: string): Landing;
  /** 某个回合里 Claude 说的话。 */
  said(turnId: string): string;
  /** 某个回合里已经开始的命令数。 */
  commands(turnId: string): number;
  index(type: string, turnId: string): number;
}

type Check = (label: string, ok: boolean, detail?: unknown) => void;

const scenarios: Record<string, (h: Harness, check: Check) => Promise<void>> = {
  async fold(h, check) {
    const a = await h.send(SLEEPS(3), "c-a", false);
    await h.until("第一条命令开始", () => h.commands(a) >= 1);
    const b = await h.send("One more thing: end your final reply with the word banana.", "c-b", true);
    await h.until("回合 A 结束", () => h.terminal(a) !== null);
    await quiet(h);
    check("A 正常完成", h.status(a) === "completed", h.status(a));
    check("B 的证据落在 A 上（并入）", h.landing("c-b").turnId === a && h.landing("c-b").count === 1, h.landing("c-b"));
    check("B 没有另开回合", !h.started(b) && h.terminal(b) === null, { started: h.started(b), terminal: h.terminal(b) });
    check("A 的回答按 B 的要求改了", /banana/i.test(h.said(a)), h.said(a).slice(-200));
  },

  async next(h, check) {
    const a = await h.send("Without using any tools, write about 300 words on why rivers meander.", "c-a", false);
    await h.until("A 开始回话", () => h.events.some((event) => event.type === "message.delta"));
    const b = await h.send(BANANA, "c-b", true);
    await h.until("回合 B 结束", () => h.terminal(b) !== null);
    await quiet(h);
    check("A 正常完成", h.status(a) === "completed", h.status(a));
    check("B 成为下一轮并完成", h.started(b) && h.status(b) === "completed", { started: h.started(b), status: h.status(b) });
    check("B 的证据落在 B 自己的回合上", h.landing("c-b").turnId === b && h.landing("c-b").count === 1, h.landing("c-b"));
    check("B 在 A 收口之后才开始", h.index("turn.completed", a) >= 0 && h.index("turn.completed", a) < h.index("turn.started", b), [h.index("turn.completed", a), h.index("turn.started", b)]);
    check("B 得到了回答", /banana/i.test(h.said(b)), h.said(b).slice(-200));
  },

  async stop(h, check) {
    const a = await h.send(SLEEPS(6), "c-a", false);
    await h.until("第二条命令开始", () => h.commands(a) >= 2);
    const b = await h.send(BANANA, "c-b", true);
    await pause(1500);
    const landedBeforeStop = h.landing("c-b").turnId;
    await h.interrupt(a);
    await h.until("回合 A 结束", () => h.terminal(a) !== null);
    if (landedBeforeStop === a || h.landing("c-b").turnId === a) {
      // Claude 在我们点停止之前就把 B 并进去了：那它随 A 一起停，属正常着落；这种情形没测到「排着时停止」。
      check("B 已并入 A、随 A 一起停（没测到排着时停止，重跑）", false, h.landing("c-b"));
      return;
    }
    await h.until("回合 B 结束", () => h.terminal(b) !== null);
    await quiet(h);
    check("A 记为已停止", h.terminal(a) === "turn.interrupted", h.terminal(a));
    check("B 接着作为下一轮并完成", h.started(b) && h.status(b) === "completed", { started: h.started(b), status: h.status(b), terminal: h.terminal(b) });
    check("B 的证据落在 B 自己的回合上", h.landing("c-b").turnId === b && h.landing("c-b").count === 1, h.landing("c-b"));
    check("B 得到了回答", /banana/i.test(h.said(b)), h.said(b).slice(-200));
  },

  async withdraw(h, check) {
    const a = await h.send(SLEEPS(3), "c-a", false);
    await h.until("第一条命令开始", () => h.commands(a) >= 1);
    const b = await h.send("One more thing: end your final reply with the word banana.", "c-b", true);
    // 紧跟着撤回：这时 Claude 正在跑 sleep，B 还在它那儿排着。
    await pause(300);
    let stopError: string | null = null;
    await h.interrupt(b).catch((error: unknown) => {
      stopError = error instanceof Error ? error.message : String(error);
    });
    await h.until("回合 A 结束", () => h.terminal(a) !== null);
    await quiet(h);
    if (h.landing("c-b").turnId === a) {
      check("B 在撤回之前已被并入（没测到撤回，重跑）", false, { landing: h.landing("c-b"), stopError });
      return;
    }
    check("撤回没有报错", stopError === null, stopError);
    check("B 记为已停止", h.terminal(b) === "turn.interrupted", h.terminal(b));
    check("B 没有归属证据、没有开回合", h.landing("c-b").count === 0 && !h.started(b), { landing: h.landing("c-b"), started: h.started(b) });
    check("A 不受影响、正常完成", h.status(a) === "completed", h.status(a));
    check("A 的回答没有按 B 改", !/banana/i.test(h.said(a)), h.said(a).slice(-200));
  },

  async two(h, check) {
    const a = await h.send(SLEEPS(3), "c-a", false);
    await h.until("第一条命令开始", () => h.commands(a) >= 1);
    const b = await h.send("One more thing: end your final reply with the word banana.", "c-b", true);
    await pause(400);
    const c = await h.send("And also include the word cherry in that final reply.", "c-c", true);
    await h.until("回合 A 结束", () => h.terminal(a) !== null);
    await quiet(h, 20_000);
    const landings = { b: h.landing("c-b"), c: h.landing("c-c") };
    for (const [name, id, landing] of [["B", b, landings.b], ["C", c, landings.c]] as const) {
      check(`${name} 恰好一条证据`, landing.count === 1, landing);
      const on = landing.turnId;
      check(`${name} 落在的回合有终态`, on !== null && h.terminal(on) !== null, { on, terminal: on === null ? null : h.terminal(on) });
      // 落在别的回合上 = 并入（或和另一条合成一轮），自己的回合不该出现；落在自己的回合上 = 作为新一轮。
      check(`${name} 没有另外悬着一个回合`, on === id ? h.started(id) : !h.started(id) && h.terminal(id) === null, { on, own: id, started: h.started(id), terminal: h.terminal(id) });
    }
    check("A 正常完成", h.status(a) === "completed", h.status(a));
    const answers = [a, b, c].map((id) => h.said(id)).join("\n");
    check("两条补充都被照做了", /banana/i.test(answers) && /cherry/i.test(answers), answers.slice(-300));
    process.stdout.write(`  （着落：B → ${name(landings.b.turnId, a, b, c)}，C → ${name(landings.c.turnId, a, b, c)}）\n`);
  },

  async batch(h, check) {
    const a = await h.send("Without using any tools, write about 300 words on why rivers meander.", "c-a", false);
    await h.until("A 开始回话", () => h.events.some((event) => event.type === "message.delta"));
    const b = await h.send("Next, reply with the single word: banana.", "c-b", true);
    const c = await h.send("And in that same reply also add the word cherry.", "c-c", true);
    await h.until("回合 A 结束", () => h.terminal(a) !== null);
    await h.until("排着的两条都有着落", () => h.landing("c-b").count > 0 && h.landing("c-c").count > 0, 120_000);
    await quiet(h, 60_000);
    const landings = { b: h.landing("c-b"), c: h.landing("c-c") };
    for (const [label, id, landing] of [["B", b, landings.b], ["C", c, landings.c]] as const) {
      check(`${label} 恰好一条证据`, landing.count === 1, landing);
      const on = landing.turnId;
      check(`${label} 没有落在已经收口的 A 上`, on !== a, on);
      check(`${label} 落在的回合正常完成`, on !== null && h.status(on) === "completed", { on, status: on === null ? null : h.status(on) });
      check(`${label} 没有另外悬着一个回合`, on === id ? h.started(id) : !h.started(id) && h.terminal(id) === null, { on, own: id, started: h.started(id), terminal: h.terminal(id) });
    }
    check("A 正常完成", h.status(a) === "completed", h.status(a));
    const answers = [b, c].map((id) => h.said(id)).join("\n");
    check("两条都被照做了", /banana/i.test(answers) && /cherry/i.test(answers), answers.slice(-300));
    process.stdout.write(`  （着落：B → ${name(landings.b.turnId, a, b, c)}，C → ${name(landings.c.turnId, a, b, c)}）\n`);
  },

  async agent(h, check) {
    const a = await h.send(
      "Use the Bash tool with run_in_background set to true to run `sleep 8`. Then immediately reply with the single word: started, and stop. " +
        "Later, when you are notified that the background command finished, run `sleep 4` three times in the foreground with the Bash tool (one call at a time, never in parallel), then reply with the single word: finished.",
      "c-a",
      false,
    );
    await h.until("回合 A 结束", () => h.terminal(a) !== null);
    const agentTurn = () => {
      const event = h.events.find((entry) => entry.type === "turn.started" && record(record(entry.payload)["turn"])["trigger"] === "agent");
      return event === undefined ? null : turnOf(event);
    };
    await h.until("Claude 自己接着干的回合报出来", () => agentTurn() !== null, 90_000);
    const own = agentTurn() ?? "";
    await h.until("它开始跑命令", () => h.commands(own) >= 1, 90_000);
    const b = await h.send("One more thing: end your final reply with the word banana.", "c-b", true);
    await h.until("那个回合结束", () => h.terminal(own) !== null);
    await quiet(h, 20_000);
    const landing = h.landing("c-b");
    check("B 恰好一条证据", landing.count === 1, landing);
    check("B 落在的回合正常完成", landing.turnId !== null && h.status(landing.turnId) === "completed", { on: landing.turnId, status: landing.turnId === null ? null : h.status(landing.turnId) });
    check("B 没有另外悬着一个回合", landing.turnId === b ? h.started(b) : !h.started(b) && h.terminal(b) === null, { on: landing.turnId, own: b, started: h.started(b), terminal: h.terminal(b) });
    check("B 被照做了", /banana/i.test(h.said(own) + "\n" + h.said(b)), (h.said(own) + "\n" + h.said(b)).slice(-200));
    process.stdout.write(`  （着落：B → ${landing.turnId === own ? "Claude 自己接着干的那一轮（并入）" : landing.turnId === b ? "回合 B（新一轮）" : String(landing.turnId)}）\n`);
  },

  async agentnext(h, check) {
    const a = await h.send(
      "Use the Bash tool with run_in_background set to true to run `sleep 8`. Then immediately reply with the single word: started, and stop. " +
        "Later, when you are notified that the background command finished, do not use any tools: just write about 300 words on why rivers meander.",
      "c-a",
      false,
    );
    await h.until("回合 A 结束", () => h.terminal(a) !== null);
    const agentTurn = () => {
      const event = h.events.find((entry) => entry.type === "turn.started" && record(record(entry.payload)["turn"])["trigger"] === "agent");
      return event === undefined ? null : turnOf(event);
    };
    await h.until("Claude 自己接着干的回合报出来", () => agentTurn() !== null, 90_000);
    const own = agentTurn() ?? "";
    const startedAt = h.index("turn.started", own);
    await h.until("它开始写", () => h.events.slice(startedAt).some((event) => event.type === "message.delta"), 90_000);
    const b = await h.send(BANANA, "c-b", true);
    await h.until("B 有着落", () => h.landing("c-b").count > 0, 180_000);
    const on = h.landing("c-b").turnId ?? "";
    await h.until("B 落进的回合结束", () => h.terminal(on) !== null, 180_000);
    await quiet(h, 20_000);
    const landing = h.landing("c-b");
    const failures = h.events.filter((event) => event.type === "turn.completed" && record(record(event.payload)["turn"])["status"] === "failed");
    check("没有回合被记成失败（没有误判「没有执行」）", failures.length === 0, failures.map((event) => event.payload));
    check("B 恰好一条证据", landing.count === 1, landing);
    check("B 落进的回合正常完成", h.status(on) === "completed", { on, status: h.status(on) });
    check("B 没有另外悬着一个回合", on === b ? h.started(b) : !h.started(b) && h.terminal(b) === null, { on, own: b, started: h.started(b), terminal: h.terminal(b) });
    check("B 得到了回答", /banana/i.test(h.said(on)), h.said(on).slice(-200));
    process.stdout.write(`  （着落：B → ${on === own ? "Claude 自己接着干的那一轮（并入）" : on === b ? "回合 B（新一轮）" : on}）\n`);
  },

  async reclaim(h, check) {
    const a = await h.send(SLEEPS(3), "c-a", false);
    await h.until("第一条命令开始", () => h.commands(a) >= 1);
    const b = await h.send("One more thing: end your final reply with the word banana.", "c-b", true);
    // 紧跟着换成只读：B 还在 Claude 那儿排着（它正在跑 sleep）。
    await pause(300);
    await h.setApprovalMode("readonly");
    await h.until("回合 A 结束", () => h.terminal(a) !== null);
    if (h.landing("c-b").turnId === a) {
      check("B 在换档之前已被并入（没测到收回，重跑）", false, h.landing("c-b"));
      return;
    }
    await h.until("回合 B 结束", () => h.terminal(b) !== null, 180_000);
    await quiet(h);
    check("A 正常完成、没有按 B 改", h.status(a) === "completed" && !/banana/i.test(h.said(a)), { status: h.status(a), said: h.said(a).slice(-120) });
    check("B 收回后作为下一轮并完成", h.started(b) && h.status(b) === "completed", { started: h.started(b), status: h.status(b) });
    check("B 的证据落在 B 自己的回合上、只有一条", h.landing("c-b").turnId === b && h.landing("c-b").count === 1, h.landing("c-b"));
    check("B 没有被记成停止或失败", h.terminal(b) === "turn.completed", h.terminal(b));
    check("B 是收回来的（不是靠关查询作废）", h.logs.some((line) => line["event"] === "claude.handed_reclaimed" && line["reason"] === "approval_mode"), h.logs.filter((line) => String(line["event"]).includes("reclaim")));
    check("B 在 A 收口之后才开始", h.index("turn.completed", a) >= 0 && h.index("turn.completed", a) < h.index("turn.started", b), [h.index("turn.completed", a), h.index("turn.started", b)]);
    check("B 得到了回答", /banana/i.test(h.said(b)), h.said(b).slice(-200));
  },

  async killed(h, check) {
    const a = await h.send(SLEEPS(6), "c-a", false);
    await h.until("第二条命令开始", () => h.commands(a) >= 2);
    const b = await h.send(BANANA, "c-b", true);
    await pause(300);
    const killed = killClaudeChildren();
    check("找到并结束了 claude 进程", killed.length > 0, killed);
    await h.until("回合 A 结束", () => h.terminal(a) !== null);
    if (h.landing("c-b").turnId === a) {
      check("B 在进程结束之前已被并入（没测到重发，重跑）", false, h.landing("c-b"));
      return;
    }
    await h.until("回合 B 结束", () => h.terminal(b) !== null, 180_000);
    await quiet(h);
    check("A 按失败收口", h.terminal(a) === "turn.completed" && h.status(a) === "failed", { terminal: h.terminal(a), status: h.status(a) });
    check("B 在新进程里重发并完成", h.started(b) && h.status(b) === "completed", { started: h.started(b), status: h.status(b) });
    check("B 的证据落在 B 自己的回合上", h.landing("c-b").turnId === b && h.landing("c-b").count === 1, h.landing("c-b"));
    check("B 得到了回答", /banana/i.test(h.said(b)), h.said(b).slice(-200));
  },
};

async function main(): Promise<void> {
  const wanted = process.argv.slice(2);
  const names = wanted.length > 0 ? wanted : Object.keys(scenarios);
  const unknown = names.filter((entry) => scenarios[entry] === undefined);
  if (unknown.length > 0) throw new Error(`没有这种情形：${unknown.join(", ")}（可选：${Object.keys(scenarios).join(", ")}）`);
  const failures: string[] = [];
  process.stdout.write(`claude-midturn: ${executable}，模型 ${model}\n`);
  for (const scenario of names) {
    process.stdout.write(`\n[${scenario}]\n`);
    const project = realpathSync(mkdtempSync(join(tmpdir(), "suduo-claude-midturn-")));
    const harness = await open(project);
    const before = failures.length;
    const check: Check = (label, ok, detail) => {
      process.stdout.write(`  ${ok ? "通过" : "失败"}  ${label}${ok || detail === undefined ? "" : "  " + JSON.stringify(detail)}\n`);
      if (!ok) failures.push(`${scenario}: ${label}`);
    };
    try {
      await scenarios[scenario]?.(harness.api, check);
    } catch (error) {
      check("跑完", false, error instanceof Error ? error.message : String(error));
    } finally {
      await harness.close();
      if (failures.length > before) {
        process.stdout.write("  事件：\n" + timeline(harness.api.events).map((line) => "    " + line).join("\n") + "\n");
        process.stdout.write("  运行时日志：\n" + harness.api.logs.filter((line) => /^claude\.(message_|handed_|withdraw)/.test(String(line["event"]))).map((line) => "    " + JSON.stringify(line)).join("\n") + "\n");
      }
      rmSync(project, { recursive: true, force: true });
      forgetTranscripts(project);
    }
  }
  if (failures.length > 0) {
    process.stderr.write(`\nclaude-midturn: 失败 ${failures.length} 项\n${failures.map((entry) => "  " + entry).join("\n")}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write("\nclaude-midturn: 全部通过\n");
  }
}

async function open(project: string): Promise<{ api: Harness; close(): Promise<void> }> {
  const events: RuntimeEventDraft[] = [];
  const logs: Record<string, unknown>[] = [];
  const runtime = new ClaudeRuntime({
    resolveExecutable: () => executable,
    env: () => stringEnv(agentChildEnv(process.env)),
    log: (line) => {
      logs.push(line);
      if (process.env["MIDTURN_DEBUG"] === "1") process.stderr.write(JSON.stringify(line) + "\n");
    },
  });
  const abort = new AbortController();
  const pump = (async () => {
    for await (const event of runtime.subscribe({ signal: abort.signal })) events.push(event);
  })().catch(() => undefined);
  const common = { sessionId: SESSION, projectRoot: project, workspaceRoots: [project], approvalMode: "full" as const };
  const started = await runtime.startThread({ mode: "create", ...common });
  const threadRef: ThreadRef = started.primaryThread.threadRef;
  const ofTurn = (turnId: string) => events.filter((event) => turnOf(event) === turnId);
  const terminalOf = (turnId: string) => ofTurn(turnId).find((event) => event.type === "turn.completed" || event.type === "turn.interrupted" || event.type === "turn.failed");
  const api: Harness = {
    events,
    logs,
    async send(text, clientId, join) {
      const result = await runtime.startTurn({
        ...common,
        threadRef,
        clientTurnId: clientId,
        input: [{ type: "text", text }],
        model,
        ...(join ? { mayJoinRunningTurn: true } : {}),
      });
      return result.turnRef.turnId;
    },
    interrupt: (turnId) => runtime.interrupt({ sessionId: SESSION, threadRef, turnId }),
    setApprovalMode: (mode) => runtime.setApprovalMode({ threadRef, approvalMode: mode }),
    async until(label, done, timeoutMs = 240_000) {
      const deadline = Date.now() + timeoutMs;
      while (!done()) {
        if (Date.now() > deadline) throw new Error(`等不到：${label}`);
        await pause(100);
      }
    },
    terminal: (turnId) => terminalOf(turnId)?.type ?? null,
    status: (turnId) => {
      const turn = record(record(terminalOf(turnId)?.payload)["turn"]);
      return typeof turn["status"] === "string" ? turn["status"] : null;
    },
    started: (turnId) => ofTurn(turnId).some((event) => event.type === "turn.started"),
    landing(clientId) {
      const evidence = events.filter((event) => event.type === "item.completed" && record(record(event.payload)["item"])["type"] === "userMessage" && record(record(event.payload)["item"])["clientId"] === clientId);
      return { turnId: evidence[0] === undefined ? null : turnOf(evidence[0]), count: evidence.length };
    },
    said: (turnId) =>
      ofTurn(turnId)
        .filter((event) => event.type === "item.completed" && record(record(event.payload)["item"])["type"] === "agentMessage")
        .map((event) => String(record(record(event.payload)["item"])["text"] ?? ""))
        .join("\n"),
    commands: (turnId) => ofTurn(turnId).filter((event) => event.type === "item.started" && record(record(event.payload)["item"])["type"] === "commandExecution").length,
    index: (type, turnId) => events.findIndex((event) => event.type === type && turnOf(event) === turnId),
  };
  return {
    api,
    async close() {
      abort.abort();
      runtime.close();
      await pump;
    },
  };
}

/** 等事件静下来（Claude 可能在回合收口后接着跑排着的消息）。 */
async function quiet(h: Harness, maxMs = 8000): Promise<void> {
  const deadline = Date.now() + maxMs;
  let seen = -1;
  while (Date.now() < deadline) {
    const open = openTurns(h.events);
    if (open === 0 && h.events.length === seen) return;
    seen = h.events.length;
    await pause(1500);
  }
}

function openTurns(events: readonly RuntimeEventDraft[]): number {
  const open = new Set<string>();
  for (const event of events) {
    const id = turnOf(event);
    if (id === null) continue;
    if (event.type === "turn.started") open.add(id);
    else if (event.type === "turn.completed" || event.type === "turn.interrupted" || event.type === "turn.failed") open.delete(id);
  }
  return open.size;
}

function turnOf(event: RuntimeEventDraft): string | null {
  const payload = record(event.payload);
  const turn = record(payload["turn"]);
  if (typeof turn["id"] === "string") return turn["id"];
  return typeof payload["turnId"] === "string" ? payload["turnId"] : null;
}

/** 失败时打出来的事件梗概：回合起止与各条目，不带正文增量。 */
function timeline(events: readonly RuntimeEventDraft[]): string[] {
  const lines: string[] = [];
  for (const event of events) {
    if (/delta|usage|background/i.test(event.type)) continue;
    const payload = record(event.payload);
    const item = record(payload["item"]);
    const turn = record(payload["turn"]);
    const about =
      typeof item["type"] === "string"
        ? `${String(item["type"])}${item["type"] === "userMessage" ? " clientId=" + String(item["clientId"]) : ""}${item["type"] === "agentMessage" ? " " + JSON.stringify(String(item["text"] ?? "").slice(0, 60)) : ""}`
        : typeof turn["status"] === "string"
          ? `status=${String(turn["status"])}${turn["trigger"] === undefined ? "" : " trigger=" + String(turn["trigger"])}${turn["error"] === null || turn["error"] === undefined ? "" : " error=" + JSON.stringify(turn["error"]).slice(0, 160)}`
          : "";
    lines.push(`${event.type} turn=${(turnOf(event) ?? "-").slice(0, 8)} ${about}`);
  }
  return lines;
}

function name(turnId: string | null, a: string, b: string, c: string): string {
  return turnId === null ? "无" : turnId === a ? "回合 A（并入）" : turnId === b ? "回合 B" : turnId === c ? "回合 C" : turnId.slice(0, 8);
}

/** 结束本进程起的 claude 子进程（只看自己的直接子进程，命令行里带 claude 的）。 */
function killClaudeChildren(): number[] {
  let children: number[];
  try {
    children = execFileSync("pgrep", ["-P", String(process.pid)], { encoding: "utf8" })
      .split("\n")
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return [];
  }
  const killed: number[] = [];
  for (const pid of children) {
    let command: string;
    try {
      command = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
    } catch {
      continue;
    }
    if (!/claude/i.test(command)) continue;
    process.kill(pid, "SIGKILL");
    killed.push(pid);
  }
  return killed;
}

/** 临时项目目录在 ~/.claude/projects 里留下的会话记录（目录名带着临时目录那段随机名）：跑完删掉。 */
function forgetTranscripts(project: string): void {
  const root = join(process.env["CLAUDE_CONFIG_DIR"] || join(homedir(), ".claude"), "projects");
  const marker = basename(project);
  if (!/^suduo-claude-midturn-\w{6}$/.test(marker)) return;
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.endsWith(marker)) rmSync(join(root, entry), { recursive: true, force: true });
  }
}

function record(value: JsonValue | undefined): Record<string, JsonValue> {
  return value !== null && value !== undefined && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function stringEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && !/^SUDUO_/i.test(key)) env[key] = value;
  }
  return env;
}

function pause(ms: number): Promise<void> {
  return new Promise((wake) => setTimeout(wake, ms));
}

await main();
