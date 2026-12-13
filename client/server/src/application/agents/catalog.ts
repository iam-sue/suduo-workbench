import type { AgentCapability, AgentChannel } from "@suduo/client-contracts";

/**
 * 登录状态怎么判断（ADR-0016：只用 CLI 自己的命令或协议握手，不读凭据文件）：
 * - bundled-codex：随 SuDuo 捆绑的 Codex，登录在 Codex 设置里管，这里不检查；
 * - claude-auth-status：`claude auth status` 输出 JSON，只读 loggedIn / authMethod / apiProvider；
 * - acp-session-probe：要等 ACP 运行时（S4）用 `session/new` 的鉴权错误判断，之前显示「已安装」。
 */
export type AgentAuthCheck = "bundled-codex" | "claude-auth-status" | "acp-session-probe";

export interface AgentInstallCommands {
  /** macOS / Linux 的官方安装命令；没有核实过的命令时为 null（只给官网链接）。 */
  unix: string | null;
  windows: string | null;
}

/**
 * 最新版本从哪里查（ADR-0035 第 5 条：只读公开的发布信息）：
 * - claude-releases：Claude Code 官方安装脚本用的发布地址（按它的更新渠道查 latest / stable），返回纯文本版本号；
 * - npm：npm 仓库里这个包的 latest。
 */
export type AgentLatestSource = { kind: "claude-releases" } | { kind: "npm"; packageName: string };

/**
 * 升级命令（ADR-0035 第 2 条：只运行官方的命令）：
 * - self：用这家 Agent 自己的可执行文件跑它自带的升级子命令，怎么装的由它自己判断；
 * - npm-global：用装它的那个 npm 跑 `npm install -g <包>@latest`。
 */
export type AgentUpgradeCommand = { kind: "self"; args: string[] } | { kind: "npm-global"; packageName: string };

export interface AgentUpdateSpec {
  /** 没有公开的版本接口时为 null：不提示「有新版本」，只给「检查并升级」，也没有自动升级。 */
  latest: AgentLatestSource | null;
  command: AgentUpgradeCommand;
}

/** SuDuo 内置的 Agent 配置表条目（ADR-0014 第 2 条）。新增一家 ACP Agent 原则上只加一条。 */
export interface AgentDescriptor {
  id: string;
  displayName: string;
  vendor: string;
  channel: AgentChannel;
  bundled: boolean;
  /** 这个版本的 SuDuo 是否已实现它的接入通道（S3 Claude、S4 ACP 之前为 false）。 */
  runtimeAvailable: boolean;
  /** 可执行文件名候选，按顺序查找。 */
  binaryNames: string[];
  /** ACP 模式的启动参数（channel = acp 时用）。 */
  launchArgs: string[];
  versionArgs: string[];
  /** 低于它无法使用；没有可靠依据时为 null（不设门槛）。 */
  minVersion: string | null;
  /** 实测过的版本（S0 与各分片的真实链路），只用于提示；同一大版本、次版本的补丁版本也算验证过。 */
  verifiedVersions: string[];
  /** 读版本的超时；首启慢的（OpenCode 冷启动要建缓存）单独放宽，不设用默认。 */
  versionTimeoutMs?: number;
  auth: AgentAuthCheck;
  /** 官方登录命令，在终端里执行；用户自己完成登录（ADR-0016 第 2 条）。 */
  loginCommand: string | null;
  install: AgentInstallCommands;
  homepageUrl: string;
  termsUrl: string | null;
  capabilities: AgentCapability[];
  /** SuDuo 能不能替它升级（ADR-0035）；没有这一项的不给升级（Codex 随 SuDuo 走，Kimi 还没核实装法）。 */
  update?: AgentUpdateSpec;
  /** 能做到只读；做不到或尚未实测的为 false（不能共享进讨论，ADR-0014 第 9 条）。 */
  readOnlyCapable: boolean;
}

const COMMON_ACP: Pick<AgentDescriptor, "channel" | "bundled" | "runtimeAvailable" | "versionArgs" | "auth"> = {
  channel: "acp",
  bundled: false,
  runtimeAvailable: true,
  versionArgs: ["--version"],
  auth: "acp-session-probe",
};

/**
 * 首批 Agent（母需求 D2，2026-10-08 用户确认）。启动参数、握手能力、登录方式来自 S0 实测
 * （技术设计第十二节）；Cursor、Kimi 本机未装，按官方说明填写。readOnlyCapable 只给实测过只读拦截的
 * （Codex、Claude Code、Antigravity CLI、OpenCode），其余登录后实测再标。
 */
export const AGENT_CATALOG: readonly AgentDescriptor[] = [
  {
    id: "claude-code",
    displayName: "Claude Code",
    vendor: "Anthropic",
    channel: "claude-sdk",
    bundled: false,
    runtimeAvailable: true,
    binaryNames: ["claude"],
    launchArgs: [],
    versionArgs: ["--version"],
    minVersion: null,
    verifiedVersions: ["2.1.284"],
    auth: "claude-auth-status",
    loginCommand: "claude auth login",
    install: {
      unix: "curl -fsSL https://claude.ai/install.sh | bash",
      windows: "irm https://claude.ai/install.ps1 | iex",
    },
    homepageUrl: "https://code.claude.com/docs",
    termsUrl: "https://code.claude.com/docs/en/legal-and-compliance",
    update: { latest: { kind: "claude-releases" }, command: { kind: "self", args: ["update"] } },
    capabilities: ["image_input", "plan", "token_usage", "skills", "model_switch", "reasoning_effort", "active_turn_guidance", "session_resume", "mcp_http"],
    readOnlyCapable: true,
  },
  {
    id: "codex",
    displayName: "Codex",
    vendor: "OpenAI",
    channel: "codex-app-server",
    bundled: true,
    runtimeAvailable: true,
    binaryNames: ["codex"],
    launchArgs: [],
    versionArgs: ["--version"],
    minVersion: null,
    verifiedVersions: ["0.159.2"],
    auth: "bundled-codex",
    loginCommand: null,
    install: { unix: null, windows: null },
    homepageUrl: "https://developers.openai.com/codex",
    termsUrl: "https://openai.com/policies/",
    capabilities: ["image_input", "plan", "reasoning_summary", "token_usage", "skills", "model_switch", "reasoning_effort", "active_turn_guidance", "session_resume", "mcp_http"],
    readOnlyCapable: true,
  },
  {
    ...COMMON_ACP,
    id: "copilot",
    displayName: "GitHub Copilot CLI",
    vendor: "GitHub",
    binaryNames: ["copilot"],
    launchArgs: ["--acp"],
    minVersion: null,
    verifiedVersions: ["1.0.93"],
    loginCommand: "copilot login",
    install: { unix: "npm install -g @github/copilot", windows: "npm install -g @github/copilot" },
    homepageUrl: "https://github.com/features/copilot/cli",
    termsUrl: "https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features",
    update: { latest: { kind: "npm", packageName: "@github/copilot" }, command: { kind: "npm-global", packageName: "@github/copilot" } },
    capabilities: ["image_input", "session_resume", "mcp_http"],
    readOnlyCapable: false,
  },
  {
    ...COMMON_ACP,
    id: "agy",
    displayName: "Antigravity CLI",
    vendor: "Google",
    binaryNames: ["agy"],
    launchArgs: ["acp"],
    minVersion: null,
    verifiedVersions: ["1.5.18"],
    loginCommand: "agy auth login",
    install: { unix: null, windows: null },
    homepageUrl: "https://antigravity.google",
    termsUrl: "https://antigravity.google/terms",
    // 没有公开的版本接口；`agy update` 自己会查。
    update: { latest: null, command: { kind: "self", args: ["update"] } },
    capabilities: ["image_input", "plan", "reasoning_summary", "model_switch", "reasoning_effort", "session_resume", "mcp_http"],
    // 权限换算见 acp-profiles.ts：ask / auto / readonly 带 `--sandbox` 启动（其中 auto 切 ACP auto 模式，full 摘除 `--sandbox`）；
    // 多人房间任务（roomTask）另附加 `--agent research --include-default-customizations=false` 做硬只读隔离。
    readOnlyCapable: true,
  },
  {
    ...COMMON_ACP,
    id: "cursor",
    displayName: "Cursor CLI",
    vendor: "Cursor",
    binaryNames: ["cursor-agent", "agent"],
    launchArgs: ["acp"],
    minVersion: null,
    verifiedVersions: [],
    loginCommand: "cursor-agent login",
    install: { unix: "curl https://cursor.com/install -fsS | bash", windows: null },
    homepageUrl: "https://cursor.com/cli",
    termsUrl: null,
    // 本机没装、没实测；没有公开的版本接口。
    update: { latest: null, command: { kind: "self", args: ["update"] } },
    capabilities: ["image_input", "mcp_http"],
    readOnlyCapable: false,
  },
  {
    ...COMMON_ACP,
    id: "opencode",
    displayName: "OpenCode",
    vendor: "OpenCode",
    binaryNames: ["opencode"],
    launchArgs: ["acp"],
    minVersion: null,
    verifiedVersions: ["1.18.35"],
    // 冷启动单跑要 3 秒，和别家一起检测、首次运行建缓存时超过 20 秒见过（S4 遗留）。
    versionTimeoutMs: 45_000,
    loginCommand: "opencode auth login",
    install: { unix: "curl -fsSL https://opencode.ai/install | bash", windows: "npm install -g opencode-ai" },
    homepageUrl: "https://opencode.ai",
    termsUrl: null,
    // 模型在 ACP 会话的配置项里，SuDuo 还没接切换（S5 之后）：先不声明 model_switch，界面不出现模型选择。
    update: { latest: { kind: "npm", packageName: "opencode-ai" }, command: { kind: "self", args: ["upgrade"] } },
    capabilities: ["image_input", "plan", "token_usage", "session_resume", "mcp_http"],
    // 只读实测（S6）：启动时注入工具白名单（acp-profiles.ts），其余工具——包括所有者自己配的 MCP、自定义工具——
    // 都从 OpenCode 手上拿掉（所有者配置里显式放行也压得住），再加 plan 模式与 SuDuo 的权限请求策略；
    // 对照组（放行）能写，说明拦截来自规则而不是模型自觉。
    readOnlyCapable: true,
  },
  {
    ...COMMON_ACP,
    id: "qwen-code",
    displayName: "Qwen Code",
    vendor: "Alibaba Qwen",
    binaryNames: ["qwen"],
    launchArgs: ["--acp"],
    minVersion: null,
    verifiedVersions: ["0.25.0"],
    loginCommand: "qwen",
    install: { unix: "npm install -g @qwen-code/qwen-code", windows: "npm install -g @qwen-code/qwen-code" },
    homepageUrl: "https://github.com/QwenLM/qwen-code",
    termsUrl: null,
    update: { latest: { kind: "npm", packageName: "@qwen-code/qwen-code" }, command: { kind: "npm-global", packageName: "@qwen-code/qwen-code" } },
    capabilities: ["image_input", "session_resume", "mcp_http"],
    readOnlyCapable: false,
  },
  {
    ...COMMON_ACP,
    id: "kimi-code",
    displayName: "Kimi Code",
    vendor: "Moonshot AI",
    binaryNames: ["kimi"],
    launchArgs: ["acp"],
    minVersion: null,
    verifiedVersions: [],
    loginCommand: "kimi",
    install: { unix: null, windows: null },
    homepageUrl: "https://www.kimi.com/code",
    termsUrl: null,
    capabilities: ["mcp_http"],
    readOnlyCapable: false,
  },
];

/** 启动时校验配置表；写错直接启动失败，不带病运行。 */
export function validateAgentCatalog(catalog: readonly AgentDescriptor[]): void {
  const ids = new Set<string>();
  for (const agent of catalog) {
    if (!/^[a-z0-9][a-z0-9-]{1,31}$/.test(agent.id)) {
      throw new Error(`agent catalog: invalid id ${JSON.stringify(agent.id)}`);
    }
    if (ids.has(agent.id)) {
      throw new Error(`agent catalog: duplicate id ${agent.id}`);
    }
    ids.add(agent.id);
    if (agent.binaryNames.length === 0) {
      throw new Error(`agent catalog: ${agent.id} has no binary names`);
    }
    if (agent.channel === "acp" && agent.launchArgs.length === 0) {
      throw new Error(`agent catalog: ACP agent ${agent.id} has no launch args`);
    }
  }
}

/** 版本在不在验证过的范围里（同一大版本、次版本即算）；没读到版本或没有验证过的版本时为 null。 */
export function isVerifiedVersion(version: string | null, verified: readonly string[]): boolean | null {
  if (version === null || verified.length === 0) return null;
  const minor = (value: string) => value.split(/[.+-]/u).slice(0, 2).join(".");
  return verified.some((entry) => minor(entry) === minor(version));
}

export function findAgentDescriptor(id: string, catalog: readonly AgentDescriptor[] = AGENT_CATALOG): AgentDescriptor | undefined {
  return catalog.find((agent) => agent.id === id);
}
