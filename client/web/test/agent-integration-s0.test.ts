import { describe, expect, it } from "vitest";
import { localizeTurnError, runtimeNoticeText } from "../src/event-projection/shared.js";
import type { AgentSettingDto } from "@suduo/client-contracts";
import { usesSuDuoKey } from "../src/features/agents/access.js";
import { codexAccessState } from "../src/features/settings/health.js";
import { messagesFor } from "../src/i18n/messages/index.js";

/** Agent 接入整合 S0（0.11.1）：报错与提示不再只按 Codex 说。 */
describe("Agent 自己的登录类报错", () => {
  const zh = messagesFor("zh-CN");
  const en = messagesFor("en");

  it("Claude 的「Not logged in · Please run /login」、令牌过期认作未登录，指向 AI Agent 设置；「Invalid API key」不算（Codex 经网关 401 也这么说）", () => {
    expect(localizeTurnError("Invalid API key", zh)).toBe("Invalid API key");
    for (const raw of ["Not logged in · Please run /login", "OAuth token has expired", "authentication_failed"]) {
      expect(localizeTurnError(raw, zh), raw).toBe(zh.timeline.error.turn.notLoggedIn.text);
    }
    expect(localizeTurnError("Not logged in · Please run /login", en)).toContain("Settings › AI agents");
  });

  it("401 的说法不再只指向模型服务", () => {
    expect(localizeTurnError("401 Unauthorized", zh)).toBe(zh.timeline.error.turn.unauthorized.text);
    expect(zh.timeline.error.turn.unauthorized.text).toContain("AI Agent");
  });
});

describe("交给 Claude、它却没有执行的消息（需求「运行中发消息」R6）", () => {
  it("运行时的两句说明都按看的人的语言说，不留英文原文", () => {
    // 原文见 server 的 claude-runtime.ts：UNHANDLED_MESSAGE、DROPPED_MESSAGE。
    for (const raw of [
      "Claude Code went idle without handling this message. It wasn't run; send it again if it's still needed.",
      "Claude Code dropped this message before starting it. It wasn't run; send it again if it's still needed.",
    ]) {
      expect(localizeTurnError(raw, messagesFor("zh-CN")), raw).toBe("Agent 没有执行这条消息。还需要的话，重新发一次。");
      expect(localizeTurnError(raw, messagesFor("en")), raw).toBe("The agent didn't run this message. Send it again if it's still needed.");
    }
  });
});

describe("找不到 Agent 自己的会话记录", () => {
  it("按 code 用看的人的语言渲染；参数不全退回原文", () => {
    const payload = { code: "agent-history-missing", message: "fallback", params: { agent: "Claude Code" } };
    expect(runtimeNoticeText(payload, messagesFor("zh-CN"))).toBe(
      "Claude Code 找不到这个会话之前的记录（可能被清理了，或项目目录变了），这一轮从头开始，之前的上下文它看不到。",
    );
    expect(runtimeNoticeText(payload, messagesFor("en"))).toContain("Claude Code couldn't find its earlier record");
    expect(runtimeNoticeText({ code: "agent-history-missing", message: "fallback" }, messagesFor("zh-CN"))).toBeNull();
  });
});

describe("「Codex 接入」几处共用的判定（A2 起：SuDuo 保管的 Key 或 Codex 自己已登录）", () => {
  const setting = (patch: Partial<AgentSettingDto>): AgentSettingDto => ({
    id: "codex",
    enabled: true,
    binOverride: null,
    access: "agent",
    baseUrl: null,
    keyMasked: null,
    model: null,
    contextWindow: null,
    ...patch,
  });
  const suDuoKey = setting({ access: "suduo_key", keyMasked: "••••1234" });
  const own = setting({});
  const chatgpt = { mode: "chatgpt" as const, email: null, plan: null, requiresOpenaiAuth: true };
  const none = { mode: "none" as const, email: null, plan: null, requiresOpenaiAuth: true };

  it("选了 SuDuo 保管的 Key 且 Key 在，或 Codex 已登录 = ready；读登录中 = checking；都没有：默认是 Codex 才 missing", () => {
    expect(codexAccessState(suDuoKey, { pending: true }, true)).toBe("ready");
    expect(codexAccessState(own, { pending: false, data: chatgpt }, true)).toBe("ready");
    expect(codexAccessState(own, { pending: true }, true)).toBe("checking");
    expect(codexAccessState(own, { pending: false, data: none }, true)).toBe("missing");
    expect(codexAccessState(own, { pending: false, data: none }, false)).toBe("notNeeded");
    // 读不到登录状态（如没装 Codex）按没登录算
    expect(codexAccessState(own, { pending: false, error: new Error("x") }, false)).toBe("notNeeded");
    expect(codexAccessState(undefined, { pending: true }, true)).toBe("checking");
    // 自定义服务商（不要 OpenAI 登录，如 0.11.0 写的或用户自己的）：没登录也算能用，与服务端就绪判断一致
    expect(codexAccessState(own, { pending: false, data: { ...none, requiresOpenaiAuth: false } }, true)).toBe("ready");
  });

  it("选了 SuDuo 保管的 Key 却没填 Key：不算接入（会话用 Codex 自己的登录），也不算填了服务地址", () => {
    expect(usesSuDuoKey(setting({ access: "suduo_key" }))).toBe(false);
    expect(usesSuDuoKey(setting({ access: "agent", keyMasked: "••••1234" }))).toBe(false);
    expect(codexAccessState(setting({ access: "suduo_key", baseUrl: "https://llm" }), { pending: false, data: none }, true)).toBe("missing");
    // 0.11.0 用 API Key 登录留下的 Codex 登录：还算接入了（Codex 继续用旧配置）
    expect(codexAccessState(own, { pending: false, data: { ...none, mode: "apiKey" } }, true)).toBe("ready");
  });
});
