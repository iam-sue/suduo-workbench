// @vitest-environment jsdom

import type { CodexModelOptionDto, EventEnvelope, JsonValue, SessionDto } from "@suduo/client-contracts";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Agent 接入整合 A4：会话里的模型芯片显示实际模型、推理强度只列该模型支持的、模型不可用时给「换一个模型」。 */

const apiMocks = vi.hoisted(() => ({ agentModels: vi.fn(), agentSettings: vi.fn(), codexModels: vi.fn(), updateSession: vi.fn() }));
vi.mock("../src/api/client.js", () => ({ api: apiMocks }));

const { TooltipProvider } = await import("../src/components/ui/tooltip.js");
const { latestThreadSettings, projectEvents } = await import("../src/event-projection/reducer.js");
const { menuEfforts, prettifyAgentModel, SessionModelSwitcher } = await import("../src/features/sessions/SessionModelSwitcher.js");
const { TurnView } = await import("../src/features/sessions/stream/TurnView.js");
const { applyLocalePreference } = await import("../src/i18n/locale.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

beforeEach(() => {
  applyLocalePreference("zh-CN");
  apiMocks.agentModels.mockResolvedValue({ models: [], items: [], source: "none", updatedAt: null });
  apiMocks.agentSettings.mockResolvedValue(settingsWith({}));
});

function settingsWith(defaults: Record<string, { model: string | null; effort: string | null }>) {
  return {
    defaultAgentId: "codex",
    agents: ["codex", "claude-code", "opencode"].map((id) => ({ id, enabled: true, binOverride: null, defaults: defaults[id] ?? { model: null, effort: null } })),
  };
}

/** 打开模型菜单里的一个子菜单（键盘：子菜单项上按右方向键），返回子菜单里「跟随默认」旁的说明。 */
async function followNote(subLabel: string, noteId: string): Promise<string | null | undefined> {
  const trigger = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent?.startsWith(subLabel));
  await act(async () => {
    trigger?.focus();
    trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return document.querySelector(`[data-testid="${noteId}"]`)?.textContent;
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  vi.clearAllMocks();
  applyLocalePreference("system");
});

async function render(element: ReactElement): Promise<HTMLDivElement> {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root?.render(<TooltipProvider>{element}</TooltipProvider>));
  for (let index = 0; index < 3; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  return host;
}

const q = (node: ParentNode, testId: string) => node.querySelector<HTMLElement>(`[data-testid="${testId}"]`);

function session(patch: Partial<SessionDto> = {}): SessionDto {
  return { id: "s1", projectId: "p1", title: "x", state: "active", purpose: "general", approvalMode: "ask", kind: "normal", agentId: "claude-code", model: null, reasoningEffort: null, createdAt: 1, updatedAt: 1, lastActivityAt: null, version: 1, threads: [], ...patch } as SessionDto;
}

const option = (id: string, displayName: string, efforts: string[], isDefault = false): CodexModelOptionDto => ({
  id,
  model: id,
  displayName,
  isDefault,
  supportedReasoningEfforts: efforts,
  defaultReasoningEffort: null,
});

let seq = 0;
function event(type: string, payload: JsonValue, turnId: string | null = null): EventEnvelope<string, JsonValue> {
  seq += 1;
  return {
    schemaVersion: 1,
    seq,
    eventId: `e-${String(seq)}`,
    sessionId: "s1",
    source: "runtime:claude-local",
    type,
    payload,
    threadRef: { runtimeId: "claude-local", runtimeKind: "claude-sdk", threadId: "th" },
    turnRef: turnId === null ? null : { threadId: "th", turnId },
    ts: seq,
  };
}

describe("模型芯片显示当前实际模型", () => {
  it("Claude 报的完整模型名缩成好读的名字；本会话指定了模型时显示指定的", () => {
    expect(prettifyAgentModel("claude-opus-4-5-20251101")).toBe("Opus 4.5");
    expect(prettifyAgentModel("claude-sonnet-4-20250514")).toBe("Sonnet 4");
    expect(prettifyAgentModel("claude-3-5-haiku-20241022")).toBe("3.5 Haiku");
    expect(prettifyAgentModel("gemini-2.5-pro")).toBe("Gemini 2.5 Pro");
  });

  it("跟随默认时芯片写 Agent 报的实际模型（提示里带全名）；指定了模型时写指定的；Codex 照旧", async () => {
    const reported = { model: "claude-opus-4-5-20251101", effort: null };
    const node = await render(<SessionModelSwitcher session={session()} provider={null} reported={reported} onChanged={vi.fn()} onOpenSettings={vi.fn()} onError={vi.fn()} />);
    const chip = q(node, "model-chip");
    expect(chip?.querySelector("span.truncate")?.textContent).toBe("Opus 4.5");
    expect(chip?.dataset["actualModel"]).toBe("claude-opus-4-5-20251101");
    expect(chip?.getAttribute("title")).toContain("当前实际模型：claude-opus-4-5-20251101");
    await act(async () => root?.unmount());

    const pinned = await render(<SessionModelSwitcher session={session({ model: "sonnet" })} provider={null} reported={reported} onChanged={vi.fn()} onOpenSettings={vi.fn()} onError={vi.fn()} />);
    expect(q(pinned, "model-chip")?.querySelector("span.truncate")?.textContent).toBe("Sonnet");
    await act(async () => root?.unmount());

    const codex = await render(<SessionModelSwitcher session={session({ agentId: "codex" })} provider={null} reported={{ model: "gpt-9", effort: null }} onChanged={vi.fn()} onOpenSettings={vi.fn()} onError={vi.fn()} />);
    expect(q(codex, "model-chip")?.querySelector("span.truncate")?.textContent).toBe("默认模型");
    expect(q(codex, "model-chip")?.dataset["actualModel"]).toBeUndefined();
  });

  it("ACP：报的是配置项的值，芯片用列表里的显示名；由外面打开菜单时去取列表", async () => {
    apiMocks.agentModels.mockResolvedValue({ models: ["fast-1", "smart-2"], items: [option("fast-1", "Fast One", ["low"], true), option("smart-2", "Smart Two", [])], source: "agent", updatedAt: 1 });
    const node = await render(
      <SessionModelSwitcher session={session({ agentId: "opencode" })} provider={null} reported={{ model: "smart-2", effort: null }} open onChanged={vi.fn()} onOpenSettings={vi.fn()} onError={vi.fn()} />,
    );
    expect(apiMocks.agentModels).toHaveBeenCalledWith("opencode");
    expect(q(document.body, "model-menu")).not.toBeNull();
    expect(q(node, "model-chip")?.querySelector("span.truncate")?.textContent).toBe("Smart Two");
  });

  it("每次打开菜单都重新取列表：Agent 升级后开着的会话也能看到新模型；重取失败时保留上一次的", async () => {
    const list = (name: string) => ({ models: ["opus"], items: [option("opus", name, ["high"], true)], source: "agent", updatedAt: 1 });
    apiMocks.agentModels.mockResolvedValueOnce(list("Opus 5.5")).mockResolvedValueOnce(list("Opus 5.6")).mockRejectedValueOnce(new Error("offline"));
    const element = (open: boolean) => (
      <TooltipProvider>
        <SessionModelSwitcher session={session({ model: "opus" })} provider={null} open={open} onChanged={vi.fn()} onOpenSettings={vi.fn()} onError={vi.fn()} />
      </TooltipProvider>
    );
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    const show = async (open: boolean) => {
      await act(async () => root?.render(element(open)));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
    const label = () => q(host, "model-chip")?.querySelector("span.truncate")?.textContent;
    await show(false);
    expect(apiMocks.agentModels).not.toHaveBeenCalled();
    for (const [index, expected] of ["Opus 5.5", "Opus 5.6", "Opus 5.6"].entries()) {
      await show(true);
      expect(apiMocks.agentModels).toHaveBeenCalledTimes(index + 1);
      expect(label()).toBe(expected);
      await show(false);
    }
  });

  it("推理强度：非 Codex 只列所选模型支持的档位（可以没有），对不上模型时列这家报过的全部；Codex 没声明时给通用几档", () => {
    const items = [option("opus", "Opus", ["low", "high", "max"]), option("haiku", "Haiku", []), option("x", "X", ["medium", "ultra"])];
    expect(menuEfforts(false, items[0], items)).toEqual(["low", "high", "max"]);
    expect(menuEfforts(false, items[1], items)).toEqual([]);
    expect(menuEfforts(false, undefined, items)).toEqual(["low", "high", "max", "medium"]);
    expect(menuEfforts(true, items[1], items)).toEqual(["minimal", "low", "medium", "high", "xhigh"]);
  });
});

describe("线程设置的投影", () => {
  it("取最新一条 thread.settings-updated；没有为 null", () => {
    expect(latestThreadSettings([])).toBeNull();
    const events = [
      event("thread.settings-updated", { threadId: "th", threadSettings: { model: "a" } }),
      event("turn.started", { turn: { id: "t1" } }, "t1"),
      event("thread.settings-updated", { threadId: "th", threadSettings: { model: "b", effort: "high" } }),
    ];
    expect(latestThreadSettings(events)).toEqual({ model: "b", effort: "high" });
    expect(projectEvents(events).threadSettings).toEqual({ model: "b", effort: "high" });
  });
});

describe("模型不可用时给「换一个模型」", () => {
  const failedTurn = (code: string) => {
    const events = [
      event("turn.started", { threadId: "th", turn: { id: "t1", status: "inProgress" } }, "t1"),
      event("runtime.error", { message: "There's an issue with the selected model (claude-nope).", code }, "t1"),
      event("turn.completed", { threadId: "th", turn: { id: "t1", status: "failed", error: { message: "There's an issue with the selected model (claude-nope)." } } }, "t1"),
    ];
    const entry = projectEvents(events).timeline.find((item) => item.kind === "turn");
    if (entry?.kind !== "turn") throw new Error("no turn");
    return entry.turn;
  };

  it("Claude 报 model_not_found：说成人话并标出来，收口时 Claude 再带一遍原文也不改掉；其他错误不标", () => {
    const turn = failedTurn("model_not_found");
    expect(turn.error).toEqual({ message: "所选模型不可用：可能不存在，或当前账号无权使用。换一个模型后重新发送。", retrying: false, modelUnavailable: true });
    expect(failedTurn("rate_limit").error?.modelUnavailable).toBeUndefined();
  });

  it("错误卡上的「换一个模型」打开模型菜单；没给入口时不出现", async () => {
    const onSwitchModel = vi.fn();
    const turn = failedTurn("model_not_found");
    const node = await render(<TurnView turn={turn} now={10} actions={{ onSwitchModel, onRetry: vi.fn() }} />);
    const button = q(node, "turn-error-switch-model");
    expect(button?.textContent).toBe("换一个模型");
    await act(async () => button?.click());
    expect(onSwitchModel).toHaveBeenCalledTimes(1);
    await act(async () => root?.unmount());

    const plain = await render(<TurnView turn={failedTurn("rate_limit")} now={10} actions={{ onSwitchModel }} />);
    expect(q(plain, "turn-error-switch-model")).toBeNull();
  });
});

describe("「跟随默认」显示实际会用的值（A4：跟随默认 = SuDuo 里给这家设的默认）", () => {
  const items = [option("opus", "Opus", ["low", "high"], true), option("sonnet", "Sonnet", ["low", "high"]), option("haiku", "Haiku", [])];

  it("设了 SuDuo 默认：模型与推理强度旁写它，芯片在 Agent 报实际模型前也写它", async () => {
    apiMocks.agentModels.mockResolvedValue({ models: ["opus", "sonnet", "haiku"], items, source: "cached", updatedAt: 1 });
    apiMocks.agentSettings.mockResolvedValue(settingsWith({ "claude-code": { model: "sonnet", effort: "high" } }));
    const node = await render(<SessionModelSwitcher session={session({ agent: { displayName: "Claude Code", readOnlyCapable: true, capabilities: [] } })} provider={null} open onChanged={vi.fn()} onOpenSettings={vi.fn()} onError={vi.fn()} />);
    expect(q(node, "model-chip")?.querySelector("span.truncate")?.textContent).toBe("Sonnet");
    expect(await followNote("模型", "model-follow-note")).toBe("Sonnet");
    expect(await followNote("推理强度", "effort-follow-note")).toBe("深入");
  });

  it("没设：写「跟随 <Agent> 自己的默认」；会话换了个不支持默认档位的模型时推理强度也这么写", async () => {
    apiMocks.agentModels.mockResolvedValue({ models: ["opus", "sonnet", "haiku"], items, source: "cached", updatedAt: 1 });
    await render(<SessionModelSwitcher session={session({ agent: { displayName: "Claude Code", readOnlyCapable: true, capabilities: [] } })} provider={null} open onChanged={vi.fn()} onOpenSettings={vi.fn()} onError={vi.fn()} />);
    expect(await followNote("模型", "model-follow-note")).toBe("跟随 Claude Code 自己的默认");
    await act(async () => root?.unmount());
    document.body.innerHTML = "";

    apiMocks.agentSettings.mockResolvedValue(settingsWith({ "claude-code": { model: "sonnet", effort: "high" } }));
    await render(<SessionModelSwitcher session={session({ model: "haiku", agent: { displayName: "Claude Code", readOnlyCapable: true, capabilities: [] } })} provider={null} open onChanged={vi.fn()} onOpenSettings={vi.fn()} onError={vi.fn()} />);
    expect(await followNote("推理强度", "effort-follow-note")).toBe("跟随 Claude Code 自己的默认");
  });

  it("芯片在打开菜单前就按 SuDuo 默认显示（不用先点开菜单）", async () => {
    apiMocks.agentSettings.mockResolvedValue(settingsWith({ codex: { model: "gpt-5.5", effort: null } }));
    const node = await render(<SessionModelSwitcher session={session({ agentId: "codex" })} provider={{ model: "gpt-5.4", reasoningEffort: null } as never} onChanged={vi.fn()} onOpenSettings={vi.fn()} onError={vi.fn()} />);
    await vi.waitFor(() => expect(q(node, "model-chip")?.querySelector("span.truncate")?.textContent).toBe("5.5"));
  });

  it("Codex：没设 SuDuo 默认时说明来自 Codex 自己的默认；设了就用它", async () => {
    apiMocks.codexModels.mockResolvedValue({ models: ["gpt-x"], items: [option("gpt-x", "GPT X", ["low"], true)] });
    apiMocks.agentSettings.mockResolvedValue(settingsWith({}));
    await render(<SessionModelSwitcher session={session({ agentId: "codex" })} provider={{ model: "gpt-5.6-sol", reasoningEffort: "low" } as never} open onChanged={vi.fn()} onOpenSettings={vi.fn()} onError={vi.fn()} />);
    expect(await followNote("模型", "model-follow-note")).toBe("5.6 Sol");
    document.body.innerHTML = "";
    apiMocks.agentSettings.mockResolvedValue(settingsWith({ codex: { model: "gpt-x", effort: "low" } }));
    await render(<SessionModelSwitcher session={session({ agentId: "codex" })} provider={{ model: "gpt-5.6-sol", reasoningEffort: "high" } as never} open onChanged={vi.fn()} onOpenSettings={vi.fn()} onError={vi.fn()} />);
    expect(await followNote("模型", "model-follow-note")).toBe("X");
  });
});
