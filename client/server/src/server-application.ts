import { AI_COLLAB_FEATURE, AiActivityReporter, activityStatusOf } from "./application/collab/ai-activity-reporter.js";
import { AiActivitySettingRepository } from "./infrastructure/db/repositories/ai-activity-setting-repository.js";
import { ProjectRulesService } from "./application/collab/project-rules-service.js";
import { HandoffTools } from "./application/collab/handoff-tools.js";
import { RoomShareService } from "./application/collab/room-share-service.js";
import { SharedDraftService } from "./application/collab/shared-draft-service.js";
import { SharedDraftRepository } from "./infrastructure/db/repositories/shared-draft-repository.js";
import type { FastifyInstance } from "fastify";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_CODEX_RUNTIME_ID,
  LOCAL_API_KEY_FILE,
  SUDUO_DEFAULTS,
  type CodexTransportFactory,
  type Locale,
  type ReasoningEffort,
  type SessionStartOptions,
  type SuDuoRunMode,
  type ReviewDto,
} from "@suduo/client-contracts";
import { ApprovalService } from "./application/approval-service.js";
import { effectiveApprovalMode, sessionRuntimeApprovalMode } from "./application/approval-mode-cap.js";
import { EventBroker } from "./application/event-broker.js";
import { CodexGlobalState } from "./application/codex-global-state.js";
import { EventLedger } from "./application/event-ledger.js";
import { IdleMonitor } from "./application/idle-monitor.js";
import { SessionEventStream } from "./application/event-stream.js";
import { IdempotencyService } from "./application/idempotency-service.js";
import { InterruptService } from "./application/interrupt-service.js";
import { GitService } from "./application/git-service.js";
import { closeQueuedAfterRestart, closeRunningTurnsAfterRestart, combineTurnNotes, MessageService, stableClientTurnId } from "./application/message-service.js";
import { SettingsService } from "./application/settings-service.js";
import { ModelProviderService } from "./application/model-provider-service.js";
import { CodexAccountService } from "./application/codex-account-service.js";
import { McpService } from "./application/mcp-service.js";
import { ProxyConnectivityService } from "./application/proxy-connectivity-service.js";
import { agentChildEnv } from "./application/agents/agent-exec.js";
import { AGENT_CATALOG } from "./application/agents/catalog.js";
import { SessionReaderService } from "./application/context/session-reader.js";
import { SchedulerService } from "./application/scheduler/scheduler-service.js";
import { DelegationService, oneLine } from "./application/collab/delegation-service.js";
import { SessionMembersService } from "./application/collab/session-members-service.js";
import { LeadNudge } from "./application/collab/lead-nudge.js";
import { DelegationTools } from "./application/collab/delegation-tools.js";
import { messagesFor } from "./i18n/messages/index.js";
import { delegateChildDropsTool, delegateSubmitSpec, reviewerDropsTool, reviewSubmitSpec, trialDropsTool } from "./application/session-tools/catalog.js";
import { AgentProfileService } from "./application/collab/agent-profile-service.js";
import { DelegationWorkspaces } from "./application/collab/delegation-workspaces.js";
import { leadBrief } from "./application/collab/lead-brief.js";
import { AgentProfileRepository } from "./infrastructure/db/repositories/agent-profile-repository.js";
import { TrialService } from "./application/collab/trial-service.js";
import { WorktreeManager } from "./application/collab/worktree-manager.js";
import { TrialRepository } from "./infrastructure/db/repositories/trial-repository.js";
import { ReviewService } from "./application/collab/review-service.js";
import { ReviewTools } from "./application/collab/review-tools.js";
import { ReviewRepository } from "./infrastructure/db/repositories/review-repository.js";
import { formatRequirementNumber, type RequirementStatus } from "@suduo/cloud-contracts";
import { formatTargetCode } from "./application/session-tools/format.js";
import { DelegationRepository } from "./infrastructure/db/repositories/delegation-repository.js";
import { TurnScheduler } from "./application/scheduler/turn-scheduler.js";
import { applyProxySettings } from "./application/proxy-settings.js";
import { SkillAdminService } from "./application/skill-admin-service.js";
import type { SkillRootsProvider } from "./application/skill-roots.js";
import { ProjectService } from "./application/project-service.js";
import { consumeRuntimeUntilAborted } from "./application/runtime-consumer.js";
import { RuntimeEventIngestor } from "./application/runtime-event-ingestor.js";
import { RuntimeSupervisor, toolServerTools } from "./application/runtime-supervisor.js";
import { parseOpening, SessionService, type SessionThreadSetup } from "./application/session-service.js";
import { SessionTitleService } from "./application/session-title-service.js";
import { SessionRunStatusService } from "./application/session-run-status-service.js";
import { SessionListService } from "./application/session-list-service.js";
import { SessionListRepository } from "./infrastructure/db/repositories/session-list-repository.js";
import { SessionPinRepository } from "./infrastructure/db/repositories/session-pin-repository.js";
import { SessionListOrderRepository } from "./infrastructure/db/repositories/session-list-order-repository.js";
import { SessionMarkRepository } from "./infrastructure/db/repositories/session-mark-repository.js";
import { SessionReadRepository } from "./infrastructure/db/repositories/session-read-repository.js";
import { DeskHub } from "./application/desk/desk-hub.js";
import { DeskService } from "./application/desk/desk-service.js";
import { RequirementStatusCache } from "./application/desk/requirement-status-cache.js";
import { SessionReadTracker } from "./application/desk/session-read-tracker.js";
import { ProjectMemoryRepository } from "./infrastructure/db/repositories/project-memory-repository.js";
import { ProjectMemoryService } from "./application/memory/project-memory-service.js";
import { MemoryImportService } from "./application/memory/memory-import-service.js";
import { MemoryTools } from "./application/session-tools/memory-tools.js";
import { DocsTools } from "./application/session-tools/docs-tools.js";
import { readLarkRowStatuses } from "./application/knowledge/knowledge-health.js";
import { ProjectKnowledgeService } from "./application/knowledge/project-knowledge-service.js";
import { ProjectKnowledgeSettingsRepository } from "./infrastructure/db/repositories/project-knowledge-settings-repository.js";
import { WorkspaceContextResolver } from "./application/workspace-context.js";
import { WorkspaceService } from "./application/workspace-service.js";
import { openBetterSqlite3Database } from "./infrastructure/db/better-sqlite3-database.js";
import type { DatabasePort } from "./infrastructure/db/database-port.js";
import { runMigrations } from "./infrastructure/db/migration-runner.js";
import { prepareCodexHome } from "./infrastructure/platform/host-platform.js";
import { ApprovalRepository } from "./infrastructure/db/repositories/approval-repository.js";
import { EventRepository } from "./infrastructure/db/repositories/event-repository.js";
import { IdempotencyRepository } from "./infrastructure/db/repositories/idempotency-repository.js";
import { ProjectRepository } from "./infrastructure/db/repositories/project-repository.js";
import { SessionRepository } from "./infrastructure/db/repositories/session-repository.js";
import { SessionThreadRepository } from "./infrastructure/db/repositories/session-thread-repository.js";
import { buildHttpServer } from "./infrastructure/http/http-server.js";
import { AgentCatalogService } from "./application/agents/agent-catalog-service.js";
import { AgentSettingsStore, agentSettingsPathFor } from "./application/agents/agent-settings-store.js";
import { AgentAccessChecker } from "./application/agents/agent-access-check.js";
import { LaunchAccess, OPENAI_DEFAULT_BASE_URL } from "./application/agents/launch-access.js";
import { agentKeyRef, LocalSecretStore } from "./application/secrets/local-secret-store.js";
import { LarkAuth } from "./application/lark/lark-auth.js";
import { larkCacheSignal, LarkBoardService } from "./application/lark/lark-board-service.js";
import { OpsTools, opsCacheSignal } from "./application/ops/ops-tools.js";
import { LarkCommentService } from "./application/lark/lark-comment-service.js";
import { LarkChangeExecutor } from "./application/lark/lark-change-executor.js";
import { LarkTools } from "./application/session-tools/lark-tools.js";
import { ChangeProposalTools } from "./application/session-tools/change-proposal-tools.js";
import { ChangeProposalService } from "./application/lark/change-proposal-service.js";
import { ExternalSessionRefRepository } from "./infrastructure/db/repositories/external-session-ref-repository.js";
import { LarkBitable } from "./infrastructure/lark/lark-bitable.js";
import { LarkClient } from "./infrastructure/lark/lark-client.js";
import { LarkComments } from "./infrastructure/lark/lark-comments.js";
import { LarkDispatchers } from "./infrastructure/lark/proxy-dispatcher.js";
import { ProxyFetchClient } from "./infrastructure/http/proxy-fetch.js";
import { AttentionService } from "./application/attention/attention-service.js";
import { PUSH_STORE_FILE, PushService } from "./application/push/push-service.js";
import { AgentModelCache, agentModelsPathFor } from "./application/agents/agent-model-cache.js";
import { AgentUpdateService, agentUpdatesPathFor } from "./application/agents/agent-update-service.js";
import { acpModelOptions, claudeModelOptions, turnModelResolver } from "./application/agents/agent-models.js";
import { terminalOpener } from "./application/agents/terminal-login.js";
import { MCP_ENDPOINT_PATH } from "./infrastructure/mcp/mcp-endpoint.js";
import { ToolTokenRegistry } from "./infrastructure/mcp/tool-tokens.js";
import { LoopbackGuard } from "./infrastructure/http/loopback-guard.js";
import { LocalAuth } from "./infrastructure/http/local-auth.js";
import { REMOTE_DEVICES_FILE, RemoteDeviceService } from "./application/remote-access/remote-devices.js";
import { REMOTE_ACCESS_KEY_FILE, RemoteAccessKeyService } from "./application/remote-access/remote-access-key.js";
import { roomDenyList } from "./application/room-agent/room-deny-list.js";
import { AcpRuntime } from "./infrastructure/runtime/acp/acp-runtime.js";
import { ClaudeRuntime, CLAUDE_AGENT_ID } from "./infrastructure/runtime/claude/claude-runtime.js";
import { CodexRuntime } from "./infrastructure/runtime/codex/codex-runtime.js";
import { RuntimeRegistry } from "./infrastructure/runtime/runtime-registry.js";
import { StdioCodexTransport } from "./infrastructure/transport/stdio-codex-transport.js";
import { WorkspaceWatcher } from "./infrastructure/workspace/workspace-watcher.js";
import { runDoctor } from "./infrastructure/doctor/doctor-service.js";
import { adjustThreadSetup, RequirementsV2Service } from "./application/requirements-v2-service.js";
import { retireLegacySessionContext } from "./application/session-tools/legacy-cleanup.js";
import { RequirementBoardTools } from "./application/session-tools/requirement-board-tools.js";
import { createMembershipProbe } from "./application/session-tools/membership-probe.js";
import { RequirementTools } from "./application/session-tools/requirement-tools.js";
import { SessionContextService } from "./application/session-tools/session-context.js";
import { SessionToolService } from "./application/session-tools/session-tool-service.js";
import { MyWorkbenchService } from "./application/my-workbench-service.js";
import {
  LocalDirectoryService,
  linkedRemoteProjectIds,
  mappedWorkspaceRoots,
} from "./application/local-directory-service.js";
import { LocalFileService } from "./application/local-file-service.js";
import { RequirementSessionRefRepository } from "./infrastructure/db/repositories/requirement-session-ref-repository.js";
import { SessionReferenceRepository } from "./infrastructure/db/repositories/session-reference-repository.js";
import { WorkspaceMappingRepository } from "./infrastructure/db/repositories/workspace-mapping-repository.js";
import { ProjectSessionRefRepository } from "./infrastructure/db/repositories/project-session-ref-repository.js";
import { RequirementsCredentialStore } from "./infrastructure/requirements-v2/credential-store.js";
import { RequirementsRemoteClient } from "./infrastructure/requirements-v2/remote-client.js";
import { RequirementsSettingsStore } from "./infrastructure/requirements-v2/settings-store.js";
import { ApiError } from "./application/api-error.js";
import { AgentPresence } from "./application/agent-presence.js";
import { RemoteEventsHub } from "./application/remote-events-hub.js";
import { RoomAgentRunner, type RoomAgentRunnerDependencies } from "./application/room-agent/runner.js";
import { SessionShareService } from "./application/room-agent/session-shares.js";
import { RoomTools } from "./application/session-tools/room-tools.js";
import { RoomReadTools } from "./application/session-tools/room-read-tools.js";
import { TokenRefresher } from "./application/token-refresher.js";
import { RoomSessionShareRepository } from "./infrastructure/db/repositories/room-session-share-repository.js";
import { RoomSessionThreadRepository } from "./infrastructure/db/repositories/room-session-thread-repository.js";
import { RoomTaskSessionRepository } from "./infrastructure/db/repositories/room-task-session-repository.js";
import { CapabilityStore } from "./application/capabilities/capability-store.js";
import { SkillInstaller } from "./application/capabilities/skill-installer.js";
import { UpstreamMcpPool } from "./application/capabilities/upstream-mcp-pool.js";
import { CapabilityToolRegistry } from "./application/capabilities/capability-tools.js";
import { suDuoToolGateOf, ToolConsentService } from "./application/session-tools/tool-consent.js";
import type { SuDuoToolGate } from "./infrastructure/mcp/tool-gate.js";
import { ClaudeSkillPlugins } from "./application/capabilities/claude-skill-plugins.js";
import { SkillMountService } from "./application/capabilities/skill-mount.js";
import { sessionCapabilitiesProvider } from "./application/capabilities/session-capabilities.js";
import { withSkillTools } from "./application/capabilities/skill-tools.js";
import { CapabilityRepository } from "./infrastructure/db/repositories/capability-repository.js";
import { withLoopbackNoProxy } from "./infrastructure/mcp/loopback-no-proxy.js";
import {
  RemoteAccessService,
  type RemoteAccessServiceOptions,
} from "./application/remote-access/remote-access-service.js";
import { VoiceService } from "./application/voice/voice-service.js";

export interface SuDuoApplicationOptions {
  databasePath: string;
  /**
   * SuDuo 数据目录（`SUDUO_DATA_DIR`）：讨论里的任务读不到它（ADR-0026），本机接口的口令文件在它的 `secrets/` 里。
   * 不传时取数据库所在目录。
   */
  dataDir?: string;
  codexBin: string;
  /** 测试可替换 stdio transport；生产始终使用 Codex app-server stdio。 */
  runtimeTransport?: CodexTransportFactory;
  codexHome?: string;
  /** 是否把 CODEX_HOME/skills 作为全局 skills 目录加载（默认 true；SUDUO_GLOBAL_SKILLS=0 关闭）。 */
  globalSkills?: boolean;
  /** 运行时设置文件（data/settings.json）。 */
  settingsFile?: string;
  /** 成员交给 SuDuo 的密钥（Agent 接入整合 A2，ADR-0018）：默认在数据库所在目录的 secrets/access.json。 */
  secretsFile?: string;
  /** 我的能力库目录（能力层一期，Skill 装在它的 skills/ 下）：默认在数据库所在目录的 capabilities/。 */
  capabilitiesDir?: string;
  /** 远程需求服务初始地址（用户可在 V2 设置中覆盖）。 */
  requirementsServiceUrl?: string;
  /**
   * 仅供开发与界面验证：把 Lark 的开放接口与登录接口都指到本机的假 Lark（`SUDUO_LARK_DEV_ENDPOINT`，只接受 127.0.0.1 / localhost）。
   * 不设时按站点用真实地址（lark-endpoints.ts）。
   */
  larkDevEndpoint?: string;
  /** V2 专属本机数据目录：token / config。 */
  v2DataDirectory?: string;
  sseHeartbeatMs?: number;
  sseReplayPageSize?: number;
  runtimeRestartMaxMs?: number;
  /** 启动后在后台检测各家 Agent（默认开；测试关掉，免得真去跑本机的 CLI）。 */
  prewarmAgents?: boolean;
  fsWatchDebounceMs?: number;
  fsPollIntervalMs?: number;
  fsForcePolling?: boolean;
  logger?: boolean;
  onBackgroundError?(error: unknown): void;
  webRoot?: string;
  port?: number;
  installed?: boolean;
  /** 运行形态与桌面外壳分配的实例标识，随 /healthz 带出。 */
  runMode?: SuDuoRunMode;
  instanceId?: string;
  idleExitMs?: number;
  onExitRequested?(reason: string): void;
  /** 测试可注入假 DoH fetch / 环境变量 / 看护参数；生产不传。 */
  remoteAccess?: Pick<
    RemoteAccessServiceOptions,
    "env" | "exec" | "fetch" | "isExecutable" | "loginUrlTimeoutMs" | "loginProcessTimeoutMs" | "supervisorOptions" | "installCloudflared"
  >;
  /** 测试注入隧道域名；不传时取隧道管理服务的 remoteHost()。 */
  remoteHost?: () => string | null;
}

export interface SuDuoApplication {
  server: FastifyInstance;
  database: DatabasePort;
  runtime: CodexRuntime;
  /** 远程访问隧道管理服务（导出供下一片访问守卫读取 remoteHost() 与订阅生命周期事件）。 */
  remoteAccess: RemoteAccessService;
  /** 本机接口的口令文件（ADR-0026）：本次启动生成、开始监听时写入，脚本与启动器读它。 */
  localApiKeyFile: string;
  /** 本次启动的脚本口令请求头（同一进程里的测试用）。 */
  localAuthHeader(): { authorization: string };
  /** 远程访问已配对设备与操作记录服务。 */
  remoteDevices: RemoteDeviceService;
  /** 远程访问 6 位访问密钥与限速服务。 */
  remoteAccessKey: RemoteAccessKeyService;
  close(): Promise<void>;
}

export function createSuDuoApplication(
  options: SuDuoApplicationOptions,
): SuDuoApplication {
  const database = openBetterSqlite3Database(options.databasePath);
  runMigrations(database);

  const projects = new ProjectRepository(database);
  const sessions = new SessionRepository(database);
  const threads = new SessionThreadRepository(database);
  const events = new EventRepository(database);
  // 本次启动之前的最后一个事件序号：退出前确认只看这之后开始的回合。
  const startupSeq = events.lastSeq();
  const approvals = new ApprovalRepository(database);
  const idempotencyRecords = new IdempotencyRepository(database);
  const workspaceMappings = new WorkspaceMappingRepository(database);
  const requirementSessionRefs = new RequirementSessionRefRepository(database);
  const projectSessionRefs = new ProjectSessionRefRepository(database);
  // 从外部看板（Lark）的一行开的会话（迁移 028，需求看板接入 Lark X4）。
  const externalSessionRefs = new ExternalSessionRefRepository(database);
  const roomTasks = new RoomTaskSessionRepository(database);
  const roomSessionShares = new RoomSessionShareRepository(database);
  const roomSessionThreads = new RoomSessionThreadRepository(database);
  const v2DataDirectory =
    options.v2DataDirectory ?? resolve(dirname(options.databasePath), "requirements-v2");
  const requirementsSettings = new RequirementsSettingsStore(
    v2DataDirectory,
    options.requirementsServiceUrl,
  );
  const requirementsCredentials = new RequirementsCredentialStore(v2DataDirectory);
  /**
   * 当前连着的服务器：目录关联按它区分（迁移 018）。配置文件读不了时当作未配置——
   * 列表类查询为空，不拖垮选目录、我的工作等页面；设置页另有报错。
   */
  const currentServerOrigin = (): string | null => {
    try {
      return requirementsSettings.getBaseUrl();
    } catch {
      return null;
    }
  };
  {
    // 升级前的存量关联没有服务器信息，记为当前服务器（绝大多数人没换过服务器）。
    const origin = currentServerOrigin();
    if (origin !== null) {
      workspaceMappings.adoptUnscoped(origin);
    }
  }
  const currentServerMappings = {
    list: () => workspaceMappings.list(currentServerOrigin()),
    listByLocalProjectId: (localProjectId: string) =>
      workspaceMappings.listByLocalProjectId(currentServerOrigin(), localProjectId),
  };
  const requirementsRemote = new RequirementsRemoteClient(
    requirementsSettings,
    requirementsCredentials,
  );
  const broker = new EventBroker();
  // 协作记录上报（多 Agent 协作 S11，P2-D1）：只含元数据，默认开，可按会话关（接着做、委派、评审跟着发起的会话）。
  const aiActivity = new AiActivityReporter({
    requirementOf: (sessionId) => requirementSessionRefs.getBySessionId(sessionId)?.remoteRequirementId ?? null,
    // 从 Lark 行开的会话（需求看板接入 Lark X5）：报到外部条目上。
    externalItemOf: (sessionId) => externalSessionRefs.getBySessionId(sessionId)?.externalItemId ?? null,
    settings: new AiActivitySettingRepository(database),
    parentOf: (sessionId) => sessions.getById(sessionId)?.parentSessionId ?? null,
    remote: {
      recordAiActivity: (requirementId, input) => requirementsRemote.recordAiActivity(requirementId, input),
      recordExternalAiActivity: (externalItemId, input) => requirementsRemote.recordExternalAiActivity(externalItemId, input),
    },
    supportsActivity: async () => {
      const baseUrl = requirementsSettings.getBaseUrl();
      if (baseUrl === null) return null;
      const health = await requirementsRemote.testConnection(baseUrl, "en").catch(() => null);
      return health === null ? null : health.features.includes(AI_COLLAB_FEATURE);
    },
  });
  // 委派、评审的状态变化（卡片事件）顺带报成协作记录。
  broker.subscribeAll((event) => {
    if (event.type !== "delegation.updated" && event.type !== "review.updated") return;
    const payload = event.payload as Record<string, unknown>;
    const sessionId = event.type === "delegation.updated" ? payload["parentSessionId"] : payload["targetSessionId"];
    if (typeof sessionId !== "string" || typeof payload["id"] !== "string" || typeof payload["agentId"] !== "string" || typeof payload["status"] !== "string") return;
    aiActivity.report({
      sessionId,
      localRef: payload["id"],
      kind: event.type === "delegation.updated" ? "delegate" : "review",
      status: activityStatusOf(payload["status"]),
      agentId: payload["agentId"],
    });
  });
  const ledger = new EventLedger(database, events, approvals, broker);
  const codexGlobalState = new CodexGlobalState();
  const ingestor = new RuntimeEventIngestor(threads, ledger, codexGlobalState);

  const codexHome = prepareCodexHome(options.codexHome ?? process.env["CODEX_HOME"]).path;
  const settingsFile = options.settingsFile ?? resolve(homedir(), ".suduo-settings.json");
  const settingsService = new SettingsService(settingsFile);
  // 多 Agent（ADR-0014）：本机 Agent 的检测与设置；只用各家 CLI 自己的命令，不读 Agent 的凭据（ADR-0016）。
  // 成员在 SuDuo 里填的 Key 本机保管、只注入 SuDuo 启动的会话（Agent 接入整合 A2，ADR-0018）。
  const agentSettings = new AgentSettingsStore(agentSettingsPathFor(settingsFile));
  const secretsFile = options.secretsFile ?? resolve(dirname(options.databasePath), "secrets", "access.json");
  const secretsDir = dirname(secretsFile);
  const dataDirectory = options.dataDir ?? dirname(options.databasePath);
  // 我的能力（能力层一期）的能力库目录：Skill 装在 skills/<名>/，Claude 会话的本地插件目录在 claude-plugins/<集合哈希>/（C1-3）。
  const capabilitiesDir = options.capabilitiesDir ?? resolve(dirname(options.databasePath), "capabilities");
  // 讨论里的任务（房间任务）读不到的路径（ADR-0026 第 1 条，见 room-deny-list.ts）：本机所有 SuDuo 数据目录（本实例的，与密钥、
  // 登录令牌、能力库另行指定在别处的）、Agent 的登录文件与会话记录。每次建线程 / 启动查询时现算（CODEX_HOME 里的库按实际文件名列）。
  const roomDenyPaths = () =>
    roomDenyList({
      instanceDirs: [dataDirectory, secretsDir, v2DataDirectory, capabilitiesDir],
      desktop: options.runMode === "desktop",
      codexHome,
    });
  // 本机接口的口令（ADR-0026 第 2 条）：每次启动生成；拿到端口后写 secrets/local-api.key（600，覆盖旧的，见 onListen）。
  const localApiKeyFile = resolve(secretsDir, LOCAL_API_KEY_FILE);
  const localAuth = LocalAuth.generate();
  // 远程访问开着且隧道在连时的域名（守卫多认它、配对链接用它）；测试可以注入。
  const remoteHost = options.remoteHost ?? (() => remoteAccessService.remoteHost());
  const remoteDevices = new RemoteDeviceService({ filePath: resolve(secretsDir, REMOTE_DEVICES_FILE) });
  const remoteAccessKey = new RemoteAccessKeyService({
    filePath: resolve(secretsDir, REMOTE_ACCESS_KEY_FILE),
  });
  const secrets = new LocalSecretStore(secretsFile);
  const launchAccess = new LaunchAccess({ settings: agentSettings, secrets, secretsDir });
  const agentCatalog = new AgentCatalogService({
    store: agentSettings,
    codexBin: options.codexBin,
    secrets,
    // Codex 的就绪与生效来源（A3，D-T2）：检测时读一次 account/read，随检测缓存；codexAccount 在下面组装，检测时它已就绪。
    codexAccount: () => codexAccount.account(),
  });
  // 各家 Agent 上一次报的模型列表（A4）：会话里拿到就记下，开工对话框与详情页用它。
  const agentModels = new AgentModelCache(agentModelsPathFor(settingsFile));
  // 启动后在后台检测一遍各家 Agent：开工对话框与 AI Agent 设置打开时就有结果（不阻塞启动）。
  const prewarm =
    options.prewarmAgents === false ? null : setTimeout(() => void agentCatalog.list().catch(() => undefined), 2_000);
  prewarm?.unref();
  const inheritedCodexEnvironment = runtimeEnvironment(codexHome);
  const codexEnvironment = { ...inheritedCodexEnvironment };
  applyProxySettings(
    codexEnvironment,
    inheritedCodexEnvironment,
    settingsService.proxySettings(),
  );
  // 工具调用前确认的闸门（能力层一期 C1-2，ADR-0020）：会话状态（令牌、能力库工具表、完全同意）在下方组装，
  // 运行时只在 Agent 来问时用到它，那时已就绪。
  // 出卡前的补充（需求看板接入 Lark X4，K10、K11、K22）：选项与 Lark 写入的预览，由会话工具服务给出。
  const toolGate: SuDuoToolGate = suDuoToolGateOf(
    () => toolConsent,
    (sessionId, mcpName, args) => sessionTools.cardExtras(sessionId, mcpName, args),
  );
  const runtime = new CodexRuntime({
    toolGate,
    transport: options.runtimeTransport ?? new StdioCodexTransport(),
    codexBin: options.codexBin,
    env: codexEnvironment,
    runtimeId: DEFAULT_CODEX_RUNTIME_ID,
    // 回给 Codex 的说明（Windows 编码说明、「不支持」的报错）按会话的语言（中英双语 S7）。
    sessionLocale: (sessionId) => sessions.getById(sessionId)?.locale ?? null,
    // 用 SuDuo 保管的 Key 时按线程指定服务商（A2）；建线程、续接、开回合时取当时的值。
    access: () => launchAccess.codexAccess(),
    // 房间任务的线程用 SuDuo 的权限配置：数据目录拒读（ADR-0026）。
    roomDenyList: roomDenyPaths,
  });
  const registry = new RuntimeRegistry();
  registry.register(runtime);
  // Claude Code（ADR-0014）：经官方 Agent SDK 驱动用户本机的 claude；环境同 Codex（不带 CODEX_HOME），代理设置同步生效。
  const inheritedAgentEnvironment = runtimeEnvironment(undefined);
  const agentEnvironment = { ...inheritedAgentEnvironment };
  applyProxySettings(agentEnvironment, inheritedAgentEnvironment, settingsService.proxySettings());
  const claudePluginsDir = resolve(capabilitiesDir, "claude-plugins");
  const claudeSkillPlugins = new ClaudeSkillPlugins({ dir: claudePluginsDir, skillsRoot: resolve(capabilitiesDir, "skills") });
  const claudeRuntime = new ClaudeRuntime({
    toolGate,
    resolveExecutable: () => agentCatalog.executablePath(CLAUDE_AGENT_ID),
    env: () => agentChildEnv(agentEnvironment) as Record<string, string>,
    // 用 SuDuo 保管的 Key 时走 flag 层设置文件（A2）；每次启动查询时取。所有档位都拒读 SuDuo 的密钥目录与云端登录令牌（ADR-0026），
    // 房间任务拒读整个数据目录。
    launch: (readonly, sandbox) => launchAccess.claudeLaunch(readonly, sandbox),
    protectedDirs: [secretsDir, v2DataDirectory],
    roomDenyList: roomDenyPaths,
    onAuthRequired: () => agentCatalog.markAuthRequired(CLAUDE_AGENT_ID),
    onSupportedModels: (models) => agentModels.set(CLAUDE_AGENT_ID, claudeModelOptions(models)),
    // SuDuo 托管的 Skills 挂成本地插件 suduo（C1-3）；上次留下的集合目录在拿到端口后清掉（见 onListen）。
    skillPlugins: claudeSkillPlugins,
    // 各档位都不让 Claude 用文件工具改能力库里的 Skill 与插件目录（用户 2026-10-12 定）；读照常。
    writeProtectedDirs: [resolve(capabilitiesDir, "skills"), claudePluginsDir],
  });
  registry.register(claudeRuntime);
  // 标准 ACP 的各家 Agent（ADR-0014）：每家一个运行时实例，每个会话一个 Agent 进程。
  const acpRuntimes = AGENT_CATALOG.filter((agent) => agent.channel === "acp" && agent.runtimeAvailable).map((agent) => {
    const acpRuntime = new AcpRuntime({
      toolGate,
      agentId: agent.id,
      agentName: agent.displayName,
      launch: () => {
        const file = agentCatalog.executablePath(agent.id);
        return file === null ? null : { file, args: agent.launchArgs };
      },
      env: () => agentChildEnv(agentEnvironment) as Record<string, string>,
      onAuthRequired: () => agentCatalog.markAuthRequired(agent.id),
      onReady: () => agentCatalog.markAuthOk(agent.id),
      onModelConfig: (config) => agentModels.set(agent.id, acpModelOptions(config)),
    });
    registry.register(acpRuntime);
    return acpRuntime;
  });
  // 我的能力（能力层一期 C1-1，ADR-0019）：能力库在数据目录的 capabilities/；MCP 的第三方凭据与 Agent 的 Key 同一个本机密钥文件
  // （ADR-0018）。上游 MCP 每台机器每个服务一个进程，环境同交给 Agent 的那份（不带 SUDUO_*、带出网代理），SuDuo 退出时一并停。
  const capabilityStore = new CapabilityStore({
    repository: new CapabilityRepository(database),
    secrets,
    projectExists: (projectId) => projects.getById(projectId) !== null,
    rootDir: capabilitiesDir,
  });
  const upstreamMcp = new UpstreamMcpPool({
    baseEnv: () => withLoopbackNoProxy(agentChildEnv(agentEnvironment) as Record<string, string>),
    clientVersion: process.env["npm_package_version"] ?? "0",
  });
  const remoteAccessService = new RemoteAccessService({
    settings: settingsService,
    secretsDir,
    // 一键安装的 cloudflared 放数据目录（不放 secrets：它不是凭据）；下载跟随「网络代理」设置。
    toolsDir: join(dataDirectory, "tools", "cloudflared"),
    downloadFetch: () => proxyFetchClient.fetch,
    ...(options.remoteAccess?.installCloudflared === undefined
      ? {}
      : { installCloudflared: options.remoteAccess.installCloudflared }),
    env:
      options.remoteAccess?.env ??
      (() => withLoopbackNoProxy(agentChildEnv(agentEnvironment) as Record<string, string>)),
    ...(options.remoteAccess?.exec === undefined ? {} : { exec: options.remoteAccess.exec }),
    ...(options.remoteAccess?.isExecutable === undefined
      ? {}
      : { isExecutable: options.remoteAccess.isExecutable }),
    ...(options.remoteAccess?.fetch === undefined ? {} : { fetch: options.remoteAccess.fetch }),
    ...(options.remoteAccess?.loginUrlTimeoutMs === undefined
      ? {}
      : { loginUrlTimeoutMs: options.remoteAccess.loginUrlTimeoutMs }),
    ...(options.remoteAccess?.loginProcessTimeoutMs === undefined
      ? {}
      : { loginProcessTimeoutMs: options.remoteAccess.loginProcessTimeoutMs }),
    ...(options.remoteAccess?.supervisorOptions === undefined
      ? {}
      : { supervisorOptions: options.remoteAccess.supervisorOptions }),
  });
  // 首次建隧道成功时自动生成访问密钥；改域名、关掉远程访问、解除绑定时清空配对（需求 R5），访问密钥保留。
  remoteAccessService.subscribeEvents((event) => {
    if (event.type === "tunnel-created") {
      remoteAccessKey.ensureGenerated();
      return;
    }
    remoteDevices.clearAll();
  });
  // 语音输入（需求「语音输入-用Gemini转写并整理」）：调用本机 agy CLI 转写，临时目录放数据目录下 tmp/voice。
  const voiceService = new VoiceService({
    agentStatus: async () => {
      // 有缓存用缓存，没有就等这一家检测完（listNow() 刚启动时给的是「检测中」的占位，没有路径）。
      const agy = await agentCatalog.agentStatus("agy").catch(() => undefined);
      return agy === undefined
        ? null
        : {
            status: agy.status,
            executablePath: agy.executablePath,
            reasonDetail: agy.reasonDetail,
          };
    },
    env: () => withLoopbackNoProxy(agentChildEnv(agentEnvironment) as Record<string, string>),
    tmpRoot: join(dataDirectory, "tmp", "voice"),
  });
  const skillInstaller = new SkillInstaller({ rootDir: capabilitiesDir });
  // 「我的 MCP」的工具表与转发（C1-2）：会话挂哪些能力在签令牌时定；工具清单去上游列，调用经连接池转发（凭据在那里注入）。
  const capabilityTools = new CapabilityToolRegistry({ store: capabilityStore, pool: upstreamMcp });
  // SuDuo 本机 MCP 工具服务（ADR-0015）：令牌只在内存；地址取本机服务实际监听的端口（还没监听时为 null，退回 dynamicTools）。
  const toolTokens = new ToolTokenRegistry();
  const toolConsent = new ToolConsentService({
    grantFor: (sessionId) => toolTokens.grantFor(sessionId),
    capabilityTool: (capabilityIds, mcpName) => capabilityTools.lookup(capabilityIds, mcpName),
    resolveCapabilityTool: (capabilityIds, mcpName) => capabilityTools.resolve(capabilityIds, mcpName),
    approvals,
  });
  let httpServer: FastifyInstance | null = null;
  const toolServerUrl = (): string | null => {
    const address = httpServer?.server.address();
    return address !== null && address !== undefined && typeof address === "object"
      ? `http://127.0.0.1:${String(address.port)}${MCP_ENDPOINT_PATH}`
      : null;
  };
  const supervisor = new RuntimeSupervisor(registry, process.env, {
    tokens: toolTokens,
    url: toolServerUrl,
    // 「我的 MCP」按项目启用（R9）；房间会话不挂（ADR-0009、R7：房间成员不借用所有者的第三方凭据）。
    capabilities: (session) => {
      if (session.kind === "room_task") return [];
      const ids = capabilityTools.forProject(session.projectId);
      capabilityTools.warm(ids);
      return ids;
    },
  }, { outputFiles: true });
  // Skills 按会话挂载（能力层 C1-3，D-T14）：建线程、续接时按能力库与项目启用组装，房间会话不挂（R7）。
  const skillMounts = new SkillMountService({
    capabilities: () => capabilityStore.list(),
    skillsRoot: resolve(capabilitiesDir, "skills"),
  });
  supervisor.setSkillMounts(skillMounts);
  settingsService.setProxySettingsChangedHandler(async () => {
    // Claude 下次启动查询时生效（已在跑的查询不重启）。
    applyProxySettings(agentEnvironment, inheritedAgentEnvironment, settingsService.proxySettings());
    applyProxySettings(
      codexEnvironment,
      inheritedCodexEnvironment,
      settingsService.proxySettings(),
    );
    await runtime.restartConnection("egress proxy settings changed");
  });
  // 用 ChatGPT 账号登录 Codex（桌面应用 D2）：每次登录单独起一个 app-server，环境同会话用的那份（含代理设置）。
  // 登录方式变了：会话用的 Codex 进程重连一次才用得上新的登录。重连会中断进行中的回合，所以等 Codex 的回合都结束。
  let codexRestartPending = false;
  const restartCodexWhenIdle = (): void => {
    if (turnScheduler.snapshot().running.some((item) => item.agentId === "codex")) {
      codexRestartPending = true;
      return;
    }
    codexRestartPending = false;
    void runtime.restartConnection("codex account changed").catch(() => undefined);
  };
  const codexAccount = new CodexAccountService({
    transport: options.runtimeTransport ?? new StdioCodexTransport(),
    codexBin: options.codexBin,
    env: () => codexEnvironment,
    onAccountChanged: () => {
      // 登录方式变了：Codex 的检测缓存作废（就绪与生效来源跟着变，A3）。
      agentCatalog.forget("codex");
      restartCodexWhenIdle();
    },
  });
  // Codex 的模型清单取到就记进模型缓存（A4 复核中 2）：开回合解析「跟随默认」时，前后端用同一份清单判断默认推理强度配不配得上。
  // 还原 0.11.0 写进 ~/.codex 的服务商后，Codex 要不要 OpenAI 登录可能变了：检测缓存作废（A3 复核）。
  const modelProviderService = new ModelProviderService({
    controlPlane: runtime,
    onModelOptions: (items) => agentModels.set("codex", items),
    onConfigChanged: () => agentCatalog.forget("codex"),
  });
  const mcpService = new McpService({
    controlPlane: runtime,
    codexBin: options.codexBin,
    codexHome,
  });
  // 出网代理 fetch（Lark 与网页推送共用）：按「网络代理」设置建 undici ProxyAgent。
  const proxyFetchClient = new ProxyFetchClient(() => settingsService.proxySettings());
  // Agent 版本检查与升级（ADR-0035）：查最新版本跟随「网络代理」设置；升级命令的环境同 Agent 会话。
  const agentUpdates = new AgentUpdateService({
    agents: agentCatalog,
    fetch: proxyFetchClient.fetch,
    env: () => agentChildEnv(agentEnvironment),
    filePath: agentUpdatesPathFor(settingsFile),
    liveProcesses: (agentId) => registry.findByAgent(agentId)?.liveProcessCount?.() ?? 0,
    // Claude 升级后主动问一次模型列表（R12）；ACP 拿模型要真开会话，不探测。
    afterUpgrade: async (agentId) => {
      if (agentId === CLAUDE_AGENT_ID) await claudeRuntime.probeModels();
    },
    claudeChannel: () => claudeRuntime.updateChannel(),
    log: (line) => console.info(JSON.stringify(line)),
  });
  // Lark 账号（需求看板接入 Lark X2，ADR-0023）：成员本人登录，令牌存本机密钥目录的 lark-session.json；
  // Lark 请求按「网络代理」设置走 undici 的 ProxyAgent（本机服务自己的其他请求仍不走代理）。
  const larkDispatchers = new LarkDispatchers(() => settingsService.proxySettings(), proxyFetchClient);
  // 登录换了人或没了：按 Lark 身份缓存的看板与工具缓存丢掉（下方组装后绑定，X7 复核 M3）。
  let larkSessionChanged: () => void = () => undefined;
  const larkAuth = new LarkAuth({
    settings: settingsService,
    secrets,
    sessionFile: resolve(secretsDir, "lark-session.json"),
    fetch: larkDispatchers.fetch,
    socksUnsupported: (url) => larkDispatchers.socksUnsupported(url),
    onSessionChanged: () => larkSessionChanged(),
    ...(options.larkDevEndpoint === undefined
      ? {}
      : { endpoints: () => ({ open: options.larkDevEndpoint!, accounts: options.larkDevEndpoint! }) }),
  });
  // Lark 看板（需求看板接入 Lark X3）：以本人身份读表，整理成看板与行详情；看板配置与锚点在云端。
  const larkClient = new LarkClient({ tokens: larkAuth, fetch: larkDispatchers.fetch });
  const larkBitable = new LarkBitable(larkClient);
  const larkBoard = new LarkBoardService({
    bitable: larkBitable,
    remote: requirementsRemote,
    appSite: () => settingsService.larkApp()?.site ?? null,
    larkUserKey: () => larkAuth.currentUser()?.openId ?? "",
  });
  // Lark 行评论：以本人身份读写一行的评论（列评论一次给整个多维表格，本机按行筛、缓存 30 秒）。
  const larkComments = new LarkCommentService({
    comments: new LarkComments(larkClient),
    views: (baseToken, tableId) => larkBitable.views(baseToken, tableId),
    remote: requirementsRemote,
    appSite: () => settingsService.larkApp()?.site ?? null,
    currentUser: () => larkAuth.currentUser(),
    log: (line) => console.info(JSON.stringify(line)),
  });
  // 会话里写 Lark（X4）：按表串行、写冲突重试；X6 的改动提案复用同一个执行器（同一张表的写一起排队）。
  const larkChanges = new LarkChangeExecutor({ bitable: larkBitable, currentUser: () => larkAuth.currentUser() });
  // 主动续期：启动时、每 6 小时、电脑唤醒后（没登录时什么都不做）。
  larkAuth.start();
  // 网络检查试连的地址：Codex 用 SuDuo 保管的 Key 时是它的地址（没填为 OpenAI 官方），否则是 Codex 自己配置里的服务商。
  const proxyConnectivity = new ProxyConnectivityService(settingsService, {
    modelGatewayBaseUrl: async () => {
      const access = launchAccess.suDuoKey("codex");
      return access === null ? await modelProviderService.configuredGatewayBaseUrl() : (access.baseUrl ?? OPENAI_DEFAULT_BASE_URL);
    },
  });
  const agentAccessCheck = new AgentAccessChecker({
    entry: (agentId) => agentSettings.entry(agentId),
    key: (agentId) => secrets.get(agentKeyRef(agentId)),
    status: (agentId) => agentCatalog.agentStatus(agentId),
    recheck: (agentId) => agentCatalog.recheck(agentId),
    get: (target, headers) => proxyConnectivity.get(target, headers),
  });
  const projectService = new ProjectService(projects, sessions);
  const runStatusService = new SessionRunStatusService(
    projects,
    sessions,
    events,
    approvals,
  );
  const delegationRepository = new DelegationRepository(database);
  const sessionListRepository = new SessionListRepository(database);
  // 未读水位与看板的进程内信号（迁移 040，进行中看板与会话完成提醒）。
  const sessionReads = new SessionReadRepository(database);
  const deskHub = new DeskHub();
  const sessionListService = new SessionListService({
    list: sessionListRepository,
    threads,
    events,
    approvals,
    delegations: delegationRepository,
    reads: sessionReads,
    sessions,
  });
  const sessionPins = new SessionPinRepository(database);
  const sessionListOrder = new SessionListOrderRepository(database);
  const sessionMarks = new SessionMarkRepository(database);
  // 项目记忆（迁移 033，ADR-0028）：只存本机、按远程项目分；开场带索引、会话里四个工具、项目设置「记忆」。
  const projectMemory = new ProjectMemoryService({ memories: new ProjectMemoryRepository(database), sessions });
  // 项目知识库（迁移 034，ADR-0028 修订注记）：只读地清点项目本机目录里的文档、按需求编号关联；位置按项目存本机。
  const mappedRootOf = (remoteProjectId: string): string | null => {
    const mapping = workspaceMappings.getByRemoteProjectId(remoteProjectId);
    return mapping === null ? null : (projects.getById(mapping.localProjectId)?.rootPath ?? null);
  };
  const projectKnowledge = new ProjectKnowledgeService({
    settings: new ProjectKnowledgeSettingsRepository(database),
    rootOf: mappedRootOf,
    // 体检的「状态对不上」（K2-4）：读这个项目全部需求的状态，一页 100 条、最多 20 页、总共最多等 20 秒（超了按没读全算）；
    // 读不到就抛出，体检记成没查。
    boardStatuses: async (remoteProjectId, options) => {
      const byNumber = new Map<number, RequirementStatus>();
      const deadline = Date.now() + 20_000;
      // 概览页的卡片只要已完成的（看板上没完成的不可能该收尾）：少读很多页。
      const filter = options?.completedOnly === true ? { status: "completed" as const } : {};
      let cursor: string | undefined;
      for (let page = 0; page < 20 && Date.now() < deadline; page += 1) {
        const response = await requirementsRemote.listRequirements(remoteProjectId, { limit: "100", ...filter, ...(cursor === undefined ? {} : { cursor }) });
        for (const item of response.items) byNumber.set(item.number, item.status);
        if (response.nextCursor === null || response.nextCursor === undefined) return { byNumber, complete: true };
        cursor = response.nextCursor;
      }
      return { byNumber, complete: false };
    },
    // Lark 行所在的列（K4）：以本人身份读看板（本机缓存 30 秒），按外部条目的编号对上。读不到（没接表、没登录 Lark、读取失败）就抛出，
    // 体检记成没比；最多等 20 秒。
    larkStatuses: (remoteProjectId, wanted) =>
      Promise.race([
        readLarkRowStatuses(
          {
            board: () => larkBoard.board(remoteProjectId),
            items: async (board) => (await requirementsRemote.listExternalItems(remoteProjectId, { baseToken: board.source.baseToken, tableId: board.source.tableId })).items,
            // 补读最多等 10 秒：到点就按没补上算，不连累看板上已经读到的。
            columns: (recordIds) =>
              Promise.race([
                larkBoard.columnsOf(remoteProjectId, recordIds),
                new Promise<Map<string, string | null>>((resolve) => {
                  setTimeout(() => resolve(new Map()), 10_000).unref();
                }),
              ]),
          },
          wanted,
        ),
        new Promise<null>((resolve) => {
          setTimeout(() => resolve(null), 30_000).unref();
        }),
      ]),
  });
  const memoryTools = new MemoryTools({
    memory: projectMemory,
    sessions,
    endedRequirementKeys: (projectId) => projectKnowledge.endedRequirementKeys(projectId),
  });
  // 从 Claude Code 自带的项目记忆导入（K2-3）：由人在项目设置里触发，只读来源。
  const memoryImport = new MemoryImportService({ memory: projectMemory, rootOf: mappedRootOf, knowledge: projectKnowledge });
  const sessionContext = new SessionContextService({
    sessions,
    projects,
    projectRefs: projectSessionRefs,
    refs: requirementSessionRefs,
    remote: requirementsRemote,
    roomTasks,
    externalRefs: externalSessionRefs,
    toolNamesOf: (sessionId) => {
      const binding = threads.getPrimary(sessionId);
      return binding === null || binding === undefined ? null : toolServerTools(binding.metadata);
    },
  });
  // 内置的流程 Skill（K3）：会话按「文档驱动」开的才挂。档位记在会话的开场清单里；线程重建时这一次的清单还没落库，
  // 由监督器把这一次的档位直接交给挂载（不走这里）。
  skillMounts.setPlaybookOf((sessionId) => parseOpening(sessions.openingSummary(sessionId))?.playbook ?? null);
  // 会话里的 Lark（X4）：有 Lark 看板的项目里所有会话都挂 Lark 工具（K13）；从 Lark 行开的会话的需求卡以本人身份读。
  const larkTools = new LarkTools({
    bitable: larkBitable,
    board: larkBoard,
    executor: larkChanges,
    comments: larkComments,
    connection: () => larkAuth.connection(),
    remote: requirementsRemote,
    // 写成之后丢掉这个项目的看板缓存：看板与详情下次读到写入后的值（X7 复核 M3）。
    afterWrite: (remoteProjectId) => larkBoard.dropCache(remoteProjectId),
    log: (line) => console.info(JSON.stringify(line)),
  });
  larkSessionChanged = () => {
    larkBoard.dropAll();
    larkTools.dropAll();
    larkComments.dropAll();
  };
  // 讨论里的改动提案（X6）：所有者本机的提案工具（只存 SuDuo 自己的提案）与点按者本机的预览 / 执行（同一个按表串行的执行器）。
  const proposalTools = new ChangeProposalTools({
    lark: larkTools,
    executor: larkChanges,
    remote: requirementsRemote,
    log: (line) => console.info(JSON.stringify(line)),
  });
  const changeProposals = new ChangeProposalService({
    remote: requirementsRemote,
    board: (remoteProjectId) => larkTools.config(remoteProjectId),
    executor: larkChanges,
    connection: () => larkAuth.connection(),
    afterWrite: (projectId) => larkBoard.dropCache(projectId),
    log: (line) => console.info(JSON.stringify(line)),
  });
  sessionContext.setLark({
    boardOf: (remoteProjectId) => larkTools.config(remoteProjectId),
    record: (remoteProjectId, recordId, location) => larkBoard.record(remoteProjectId, recordId, location),
    who: () => larkAuth.currentUser()?.name ?? null,
    anchorUrl: (remoteProjectId, target) =>
      requirementsRemote
        .listExternalItems(remoteProjectId, { baseToken: target.baseToken, tableId: target.tableId })
        .then((response) => response.items.find((item) => item.id === target.externalItemId)?.url ?? null),
  });
  // 本机调度与共享会话在下方组装；会话状态变化的回调运行时它们已就绪。
  let cancelQueuedTurns: ((sessionId: string, reason?: string) => void) | null = null;
  let closeSessionSharesForGone: ((sessionId: string) => void) | null = null;
  // 会话在哪个目录干活：记了工作目录的（并行试做的 worktree，多 Agent 协作 S10）用它，其余在项目目录。
  const workspaces = new WorkspaceContextResolver((sessionId) => sessions.getById(sessionId)?.workspacePath ?? null);
  const sessionService = new SessionService(
    database,
    projects,
    sessions,
    threads,
    supervisor,
    () => settingsService.defaultApprovalMode(),
    workspaces,
    requirementSessionRefs,
    undefined,
    {
      // 会话删除时清掉它在数据目录里的「改动」面板基线（workspace 在下方构造，回调运行时已就绪）。
      onStateChanged: ({ session }) => {
        if (session.state === "deleted") {
          void workspace.forgetSessionBaseline(session.id);
          // 删掉的会话的标记与备注一起删；归档的留着，撤销归档回来还在（会话列表标记与备注卡片 R12）。
          // 删不掉只记日志：不能让它把后面的置顶清理、撤队列跳过去。
          try {
            sessionMarks.removeForSession(session.id);
            sessionReads.removeForSession(session.id);
          } catch (error) {
            console.warn(JSON.stringify({ event: "session_marks.remove_failed", sessionId: session.id, message: error instanceof Error ? error.message : String(error) }));
          }
          memoryTools.forgetSession(session.id);
        }
        // 删除或归档的会话离开「进行中」看板（子会话的变化归到上级那一项）。
        if (session.state === "deleted" || session.state === "archived") {
          deskHub.publish({ type: "changed", sessionId: sessionReads.deskRootOf(session.id) });
        }
        // 删除或归档的会话不再开回合：撤掉它在本机队列里排着的（多 Agent 协作 S8）。
        if (session.state === "deleted" || session.state === "archived") {
          // 归档、删除的会话自动取消置顶；需求下的会话都归档或删除了，这条需求的置顶也取消（会话列表按来源分组与置顶 R10）。
          // 放在撤队列之前：后者出错（外层只记日志）也不会把这一步跳过。
          sessionPins.unpinAfterSessionRemoved(session.id);
          cancelQueuedTurns?.(session.id, session.state);
          closeSessionSharesForGone?.(session.id);
        }
      },
    },
    projectSessionRefs,
    externalSessionRefs,
  );
  // 会话详情带「本会话挂了哪些能力」（需求 4.4 的数据部分）：Skills（C1-3）与我的 MCP（C1-5a：本会话当前令牌授予的，
  // 没签过令牌时按本项目启用算；工具数取这次列过的或上次测试的统计）。
  sessionService.setCapabilities(sessionCapabilitiesProvider({ skills: skillMounts, mounted: (sessionId) => supervisor.mountedMcpFor(sessionId), tools: capabilityTools, store: capabilityStore }));
  // 跨会话读取（多 Agent 协作 S7）：从账本分层读另一个会话；改动用它的工作区基线（WorkspaceService 在下方组装）。
  const sessionReader = new SessionReaderService({
    sessions,
    events,
    references: new SessionReferenceRepository(database),
    requirementRefs: requirementSessionRefs,
    externalRefs: externalSessionRefs,
    workspace: {
      hasBaseline: (sessionId) => workspace.hasBaseline(sessionId),
      listChanges: (sessionId) => workspace.listChanges(sessionId),
      diff: (sessionId, path) => workspace.diff(sessionId, path),
    },
    agentName: (agentId) => AGENT_CATALOG.find((agent) => agent.id === agentId)?.displayName ?? agentId,
    // 关联的远程项目在别的需求服务上（另一个账号 / 团队）：不列、不读。没关联远程项目的本机会话都算同一个。
    otherAccount: (sessionId) => {
      const remoteProjectId =
        requirementSessionRefs.getBySessionId(sessionId)?.remoteProjectId ?? projectSessionRefs.getBySessionId(sessionId)?.remoteProjectId ?? null;
      if (remoteProjectId === null) return false;
      const mapping = workspaceMappings.getByRemoteProjectId(remoteProjectId);
      const current = currentServerOrigin();
      return mapping !== null && mapping.serverOrigin !== null && current !== null && mapping.serverOrigin !== current;
    },
  });
  // 团队运维账号（O2，ADR-0025）：会话里的运维工具、查看密码、测试连接。凭据执行时现取、用完即丢；使用记录上报云端。
  const opsTools = new OpsTools({
    remote: requirementsRemote,
    approvals,
    consent: toolConsent,
    usageSession: (sessionId) => {
      const session = sessions.getById(sessionId);
      if (session === null) return null;
      const requirementNumber = requirementSessionRefs.getBySessionId(sessionId)?.requirementNumber ?? null;
      const externalItemId = externalSessionRefs.getBySessionId(sessionId)?.externalItemId ?? null;
      return {
        localSessionId: sessionId,
        title: session.title,
        agent: session.agentId,
        ...(requirementNumber === null ? {} : { requirementNumber }),
        ...(externalItemId === null ? {} : { externalItemId }),
      };
    },
  });
  sessionContext.setMemory(projectMemory);
  sessionContext.setKnowledge(projectKnowledge);
  sessionContext.setOps({
    mountable: (remoteProjectId) => opsTools.mountable(remoteProjectId),
    availableCount: (remoteProjectId) => opsTools.availableCount(remoteProjectId),
  });
  const sessionTools = new SessionToolService({
    runtimes: registry,
    threads,
    approvals,
    ledger,
    context: sessionContext,
    tools: new RequirementTools(requirementsRemote),
    boardTools: new RequirementBoardTools(requirementsRemote),
    roomTools: new RoomTools(requirementsRemote),
    roomReadTools: new RoomReadTools(requirementsRemote),
    sessionReader,
    sessions,
    capabilityTools,
    consent: toolConsent,
    larkTools,
    proposalTools,
    // 项目成员与角色 4.6：工具失败时确认还在不在会话所属的项目里，已不在就回「你已不在这个项目里」。
    membership: createMembershipProbe(requirementsRemote, {
      // 只认当前服务器上关联过的项目：换过服务器后，别的服务器的项目在这里本来就查不到（复核中 1）。
      mappedOnCurrentServer: (remoteProjectId) => {
        const origin = currentServerOrigin();
        return origin !== null && workspaceMappings.getByRemoteProjectId(remoteProjectId)?.serverOrigin === origin;
      },
      knownProjectName: (remoteProjectId) => requirementsRemote.knownProjectName(remoteProjectId),
    }),
    opsTools,
    memoryTools,
    docsTools: new DocsTools({ knowledge: projectKnowledge }),
  });
  // 登录 / 退出 / 改服务地址后：上游推送重连、本机 Agent 重新登记、续期重新排期（下方组装后绑定）。
  let remoteConnectionChanged: () => void = () => undefined;
  const requirementsV2 = new RequirementsV2Service(
    requirementsSettings,
    requirementsCredentials,
    requirementsRemote,
    workspaceMappings,
    projects,
    sessionService,
    requirementSessionRefs,
    database,
    sessionContext,
    () => remoteConnectionChanged(),
    (sessionId) => {
      void workspace.captureBaselineInBackground(sessionId);
      // 协作记录（S11，P2-D1）：需求会话开工（从 Lark 行开的会话报到外部条目上，X5）。委派、评审、试做的会话由各自的记录报，不重复。
      const created = sessions.getById(sessionId);
      if (created !== null && (created.relation === null || created.relation === undefined || created.relation === "continue")) {
        aiActivity.report({ sessionId, localRef: sessionId, kind: "session", status: "opened", agentId: created.agentId });
      }
    },
  );
  requirementsV2.setLark({
    record: (remoteProjectId, recordId, location) => larkBoard.record(remoteProjectId, recordId, location),
    appSite: () => settingsService.larkApp()?.site ?? null,
    externalRefs: externalSessionRefs,
  });
  const myWorkbench = new MyWorkbenchService({
    refs: requirementSessionRefs,
    externalRefs: externalSessionRefs,
    approvals,
    sessions,
    events,
    projects,
    mappings: currentServerMappings,
    remote: requirementsRemote,
    // 待处理的评审意见（S12）：评审仓库在后面才建，用到时再取。
    reviews: { listAwaitingHandback: (since) => reviewRepository.listAwaitingHandback(since) },
    agentName: (agentId) => agentDisplayName(agentId),
  });
  const approvalService = new ApprovalService(
    approvals,
    threads,
    registry,
    ledger,
  );
  // 工具确认卡的决定由会话工具服务执行（ADR-0008）；工具调用前确认的同意 / 完全同意记进会话状态（C1-2）。
  approvalService.setToolConfirmationHandler(sessionTools);
  approvalService.setToolConsent(toolConsent);
  // 全局 skills：SuDuo 自带 CODEX_HOME 下的 skills + 用户目录 .codex/skills
  //（Windows 安装版 CODEX_HOME 与用户个人 codex 隔离，个人 skills 靠后者可见）。
  // provider 化：设置页切换开关后无须重启即可生效。
  const skillRoots: SkillRootsProvider = {
    roots: () =>
      settingsService.globalSkillsEnabled() && options.globalSkills !== false
        ? dedupePaths([
            ...(options.codexHome ? [resolve(options.codexHome, "skills")] : []),
            resolve(homedir(), ".codex", "skills"),
          ])
        : [],
  };
  const skillAdmin = new SkillAdminService();
  const gitService = new GitService(
    projects,
    () => settingsService.gitAutoCheckpointDefault(),
    // 回合前自动存档没有拿到请求语言时，用前端最近一次用过的界面语言（发消息的请求已先把它记下）。
    () => settingsService.locale() ?? "zh-CN",
  );
  /**
   * 把额外 skills 根目录登记进 codex 自身注册表——否则 codex 不认识这些 skill，
   * 消息里的 skill 引用会被静默忽略（UI 能选但模型收不到）。
   */
  const syncSkillRoots = async (projectRoot: string): Promise<void> => {
    const roots = [
      ...skillRoots.roots(),
      resolve(projectRoot, ".agents", "skills"),
    ].filter((root) => existsSync(root));
    await runtime.setExtraSkillRoots(roots);
  };
  const messageService = new MessageService(
    projects,
    sessions,
    threads,
    registry,
    supervisor,
    ledger,
    sessionContext,
    skillRoots,
    gitService,
    syncSkillRoots,
    workspaces,
  );
  const interruptService = new InterruptService(
    projects,
    sessions,
    threads,
    events,
    registry,
    supervisor,
    ledger,
    workspaces,
  );
  // 本机回合调度（多 Agent 协作 S8，需求 4.11）：不限同时运行的数量（用户 2026-10-23），同一会话一次一个回合；回合终态注销，另有定时对账。
  const turnScheduler = new TurnScheduler({});
  messageService.setScheduler(turnScheduler);
  // 「跟随默认」的回合用 SuDuo 里给这家 Agent 设的默认模型 / 推理强度（A4，各家含 Codex）。
  messageService.setTurnModelResolver(turnModelResolver({ defaults: (agentId) => agentCatalog.modelDefaults(agentId), cache: agentModels }));
  cancelQueuedTurns = (sessionId, reason) => turnScheduler.cancelSession(sessionId, reason);
  // 接入或 Key 变了：Claude 的启动设置文件跟着换内容或删掉（不留旧 Key）。
  agentCatalog.onSettingsChanged(() => launchAccess.syncClaudeLaunchFiles());
  launchAccess.syncClaudeLaunchFiles();
  // Codex 的接入变了由 CodexRuntime 自己处理：下一次用到连接时（没有回合在跑）换一个 app-server，用到的线程再续接。
  const releaseOnTurnEnd = broker.subscribeAll((event) => {
    if (event.turnRef === null) return;
    if (event.type === "turn.started") {
      // 运行时自己接着开的回合（Claude、ACP 会话内排队）也登记（运行面板列出、同一会话后面的等它）。
      const session = sessions.getById(event.sessionId);
      const trigger = (event.payload as { turn?: { trigger?: unknown } } | null)?.turn?.trigger === "agent" ? ("agent" as const) : undefined;
      turnScheduler.turnStarted({ sessionId: event.sessionId, agentId: session?.agentId ?? "codex", turnId: event.turnRef.turnId, label: session?.title ?? "", ...(trigger === undefined ? {} : { trigger }) });
    }
    if (event.type === "turn.completed" || event.type === "turn.interrupted") {
      turnScheduler.turnEnded(event.sessionId, event.turnRef.turnId);
      if (codexRestartPending) restartCodexWhenIdle();
    }
  });
  // 会话自动命名（需求「会话自动命名」）：第一条消息占位，回合结束后换成 Agent 起的名字；启动时给还叫「新会话」的补名。
  const sessionTitles = new SessionTitleService({ sessions, events, projects, threads, runtimes: registry, ledger, workspaces });
  const releaseSessionTitles = broker.subscribeAll((event) => sessionTitles.onEvent(event));
  void sessionTitles.backfill().catch((error: unknown) => {
    console.warn(JSON.stringify({ event: "session_title.backfill_failed", message: error instanceof Error ? error.message : String(error) }));
  });
  const schedulerReconcile = setInterval(() => {
    try {
      turnScheduler.reconcile((sessionId) => events.listRunningTurnRefs(sessionId).map((ref) => ref.turnId), 60_000);
    } catch (error) {
      console.error(JSON.stringify({ event: "suduo.scheduler_reconcile.failed", message: error instanceof Error ? error.message : String(error) }));
    }
  }, 30_000);
  schedulerReconcile.unref();
  const schedulerService = new SchedulerService({
    scheduler: turnScheduler,
    sessions,
    agentName: (agentId) => AGENT_CATALOG.find((agent) => agent.id === agentId)?.displayName ?? agentId,
    interrupt: (sessionId, turnId) => interruptService.interrupt(sessionId, { turnId }),
  });
  // 委派（多 Agent 协作 S8，需求 4.3）：子会话与发起会话同一需求 / 项目、同一目录，带子任务的角色说明、不挂委派工具。
  const agentDisplayName = (agentId: string) => AGENT_CATALOG.find((agent) => agent.id === agentId)?.displayName ?? agentId;
  // 子会话不挂委派、请求评审（深度 1，R2）与对外写工具（技术设计 2.9：评论由发起会话去发），见 delegateChildDropsTool。
  const delegateDropsTool = delegateChildDropsTool;
  const delegateRole = (child: { locale: Locale; parentSessionId?: string | null }) => {
    const parent = child.parentSessionId ? sessions.getById(child.parentSessionId) : null;
    return messagesFor(child.locale).delegation.role(agentDisplayName(parent?.agentId ?? "codex"), child.parentSessionId ?? "");
  };
  // 线程续接失败要重建时，委派的子会话照样带角色说明、不挂这些工具（否则重建后又能看到委派工具）。
  // 评审会话（S9）：只读，只有只读工具与提交评审意见（技术设计 2.9）；结论笔记、对外写、委派、请求评审都不给。
  const reviewerRole = (reviewer: { locale: Locale; parentSessionId?: string | null }) => {
    const target = reviewer.parentSessionId ? sessions.getById(reviewer.parentSessionId) : null;
    return messagesFor(reviewer.locale).review.role(agentDisplayName(target?.agentId ?? "codex"), reviewer.parentSessionId ?? "");
  };
  // 线程续接失败要重建时，委派的子会话、评审会话、试做的版本照样带角色说明与各自的工具（否则重建后又能看到委派工具）。
  sessionContext.setRebuildAdjust((sessionId, setup) => {
    const session = sessions.getById(sessionId);
    const relation = session?.relation;
    if (session === null || session === undefined) return setup;
    if (relation !== "delegate" && relation !== "review" && relation !== "trial") {
      // 主理 + 执行的会话（主理与执行 4.13）：重建线程时主理说明照样进开场。
      if (session.workMode !== "lead" || (session.workerAgentIds ?? []).length === 0) return setup;
      const withBrief = adjustThreadSetup(setup ?? { developerInstructions: "", dynamicTools: [] }, { role: leadBrief(session.locale, session.workerAgentIds ?? []) });
      return { developerInstructions: withBrief.developerInstructions ?? "", dynamicTools: withBrief.dynamicTools ?? [] };
    }
    const base = setup ?? { developerInstructions: "", dynamicTools: [] };
    const adjusted =
      relation === "delegate"
        ? adjustThreadSetup(base, {
            role: delegateRole(session),
            dropTools: delegateDropsTool,
            dropPlaybook: true,
            // 交回单（主理与执行 4.2）：没有 SuDuo 工具的会话（没关联项目）不加。
            ...(setup === null ? {} : { addTools: [delegateSubmitSpec(session.locale)] }),
          })
        : relation === "trial"
          ? adjustThreadSetup(base, { role: messagesFor(session.locale).trial.role([]), dropTools: trialDropsTool, dropPlaybook: true })
          : adjustThreadSetup(base, {
              role: reviewerRole(session),
              dropTools: reviewerDropsTool,
              dropPlaybook: true,
              ...(setup === null ? {} : { addTools: [reviewSubmitSpec(session.locale)] }),
            });
    return {
      developerInstructions: adjusted.developerInstructions ?? "",
      dynamicTools: adjusted.dynamicTools ?? [],
      ...(adjusted.opening === undefined ? {} : { opening: adjusted.opening }),
    };
  });
  // 会话挂的需求（「REQ-12 标题」）或 Lark 行（「LK-n 标题」）：评审标题、委派记录的快照都用它。
  const requirementLabelOf = (sessionId: string): string | null => {
    const ref = requirementSessionRefs.getBySessionId(sessionId);
    if (ref === null) {
      const external = externalSessionRefs.getBySessionId(sessionId);
      if (external === null) return null;
      return [external.externalItemNumber === null ? null : formatTargetCode({ kind: "external", source: "lark", number: external.externalItemNumber }), external.titleSnapshot].filter((part) => part !== null && part !== "").join(" ") || null;
    }
    return [ref.requirementNumber === null ? null : formatRequirementNumber(ref.requirementNumber), ref.requirementTitle].filter((part) => part !== null && part !== "").join(" ") || null;
  };
  // Agent 画像与委派记录（主理与执行，ADR-0029）：只在本机；模型按发回合时同一套解析（会话跟随默认 → 这家的默认模型）。
  const resolveAgentModel = turnModelResolver({ defaults: (agentId) => agentCatalog.modelDefaults(agentId), cache: agentModels });
  const agentProfiles = new AgentProfileService({
    repository: new AgentProfileRepository(database),
    agents: () => agentCatalog.listNow().agents.map((agent) => ({ id: agent.id, displayName: agent.displayName, version: agent.version })),
    resolveModel: (agentId) => resolveAgentModel(agentId, { model: null, effort: null }),
    projectName: (projectId) => projects.getById(projectId)?.name ?? null,
  });
  // 委派的独立工作目录（主理与执行第二步，ADR-0030）：与并行试做同一个根（<数据目录>/worktrees），各在自己的子目录里。
  const worktreeManager = new WorktreeManager();
  const worktreeRoot = resolve(dirname(options.databasePath), "worktrees");
  // 评审服务在后面才建：委派卡要的「指向它的评审」先留个口子，建好再接上（启动时恢复委派那一步还用不到）。
  let reviewsOfDelegation: ((delegationId: string) => ReviewDto[]) | null = null;
  const delegationService = new DelegationService({
    delegations: delegationRepository,
    reviews: { listByDelegation: (delegationId) => reviewsOfDelegation?.(delegationId) ?? [] },
    sessions,
    threads,
    approvals,
    ledger,
    broker,
    messages: messageService,
    clientTurnId: stableClientTurnId,
    // Codex 把回合进行中再发的消息并入那一轮，那一轮被停掉时可能不留归属证据（委派据此兜底）。
    // Claude Code 并入时一定有证据、接成下一轮时有自己的终态，ACP 排在会话内：都不需要这个兜底。
    mergesIntoRunningTurn: (sessionId) => sessions.getById(sessionId)?.agentId === "codex",
    interrupt: (sessionId, turnId) => interruptService.interrupt(sessionId, { turnId }),
    scheduler: {
      sessionRunning: (sessionId) => turnScheduler.sessionRunning(sessionId),
      cancel: (itemId) => turnScheduler.cancel(itemId),
      queuePosition: (sessionId) => turnScheduler.sessionPosition(sessionId),
    },
    rounds: (sessionId) => sessionReader.rounds(sessionId),
    humanMessages: (sessionId) => events.countHumanMessages(sessionId),
    createChild: ({ parent, agentId, approvalMode, locale, task, model, reasoningEffort, workspacePath }) =>
      requirementsV2.createRelatedSession(parent, locale, { agentId, approvalMode, ...(model === undefined ? {} : { model }), ...(reasoningEffort === undefined ? {} : { reasoningEffort: reasoningEffort as ReasoningEffort }) }, "delegate", {
        title: oneLine(task, 60),
        role: delegateRole({ locale, parentSessionId: parent.id }),
        dropTools: delegateDropsTool,
        addTools: [delegateSubmitSpec(locale)],
        ...(workspacePath === undefined ? {} : { workspacePath }),
      }),
    agentProblem: (agentId) => agentCatalog.delegationProblem(agentId),
    agentName: agentDisplayName,
    profiles: agentProfiles,
    workspaceRoot: (sessionId) => {
      const session = sessions.getById(sessionId);
      const project = session === null ? null : projects.getById(session.projectId);
      return project === null ? null : workspaces.forSession(project, sessionId).executionRoot;
    },
    recordContext: (parent) => ({ projectName: projects.getById(parent.projectId)?.name ?? null, requirementLabel: requirementLabelOf(parent.id) }),
    workspaces: new DelegationWorkspaces({ worktrees: worktreeManager, root: worktreeRoot }),
    // 合回前存检查点（R18）：照项目「回合前自动存档」的设置来，没开就不存；发起会话自己在独立目录里（并行试做的一版）时不存。
    checkpointBeforeMerge: async (parent) => {
      const project = projects.getById(parent.projectId);
      if (project === null || workspaces.forSession(project, parent.id).mode !== "shared") return;
      await gitService.autoCheckpoint(project.id, project.rootPath, parent.locale);
    },
    projectName: (projectId) => projects.getById(projectId)?.name ?? null,
  });
  const sessionMembersService = new SessionMembersService({
    sessions,
    delegations: delegationService,
    events,
    approvals,
    agentName: agentDisplayName,
    profiles: agentProfiles,
  });
  // 主理 + 执行的会话一轮结束、主理自己改了文件却一次都没派过工：人下次说话时提醒 Agent 一句（只一次、不开新回合、不叫人）。
  const leadNudge = new LeadNudge({ sessions, delegations: { listByParent: (parentSessionId) => delegationService.listByParent(parentSessionId) }, rounds: (sessionId) => sessionReader.rounds(sessionId) });
  const releaseLeadNudge = broker.subscribeAll((event) => leadNudge.onEvent(event));
  // 人在发起会话里说话时，顺带告诉 Agent 还有哪些委派结果没交到它手上（重启打断的、交回没发出去的），以及上面那句。
  messageService.setTurnNotes((sessionId, locale) => combineTurnNotes([delegationService.pendingResults(sessionId, locale), leadNudge.pendingNote(sessionId, locale)]));
  // 重启前没收尾的回合：Agent 进程随本机服务一起结束了，记为已停止（不然一直显示在跑、一直计时）。
  const closedTurns = closeRunningTurnsAfterRestart(events, ledger, startupSeq);
  if (closedTurns > 0) console.info(JSON.stringify({ event: "suduo.turns_closed_after_restart", count: closedTurns }));
  // 重启前还在排队的消息：队列只在内存里，记为「重启没发出」；排队中的委派的那几条随后重新排队（开始监听之后再发）。
  delegationService.recoverAfterRestart(
    closeQueuedAfterRestart(events, ledger, (message) => message.source === "delegate" && delegationService.willRequeue(message.sessionId)),
  );
  // 交叉评审（多 Agent 协作 S9，需求 4.4）：评审会话与被评会话同一需求 / 项目、同一目录，固定只读。
  const reviewRepository = new ReviewRepository(database);
  // 归档主理会话时，还在干活的子会话不跟着归档（成员栏二期 R7.2）：委派 / 评审没结束，或本机队列里有它在跑、排着的回合。
  sessionService.setChildBusy((childId) => {
    const delegation = delegationRepository.getByChild(childId);
    if (delegation !== null && !["completed", "failed", "cancelled", "interrupted"].includes(delegation.status)) return true;
    const review = reviewRepository.getByReviewer(childId);
    if (review !== null && (review.status === "queued" || review.status === "running")) return true;
    return turnScheduler.sessionRunning(childId) || turnScheduler.sessionQueued(childId);
  });
  const reviewService = new ReviewService({
    reviews: reviewRepository,
    approvals,
    sessions,
    threads,
    ledger,
    broker,
    messages: messageService,
    clientTurnId: stableClientTurnId,
    interrupt: (sessionId, turnId) => interruptService.interrupt(sessionId, { turnId }),
    scheduler: { cancel: (itemId) => turnScheduler.cancel(itemId) },
    rounds: (sessionId) => sessionReader.rounds(sessionId),
    createReviewer: ({ target, agentId, locale }) => {
      const targetMode = sessionRuntimeApprovalMode(target);
      const approvalMode =
        targetMode === "readonly"
          ? effectiveApprovalMode({ approvalMode: settingsService.defaultApprovalMode() })
          : targetMode;
      return requirementsV2.createRelatedSession(target, locale, { agentId, approvalMode }, "review", {
        title: messagesFor(locale).review.title(target.title),
        role: reviewerRole({ locale, parentSessionId: target.id }),
        dropTools: reviewerDropsTool,
        addTools: [reviewSubmitSpec(locale)],
      });
    },
    agentProblem: (agentId) => agentCatalog.reviewProblem(agentId),
    agentName: agentDisplayName,
    requirementOf: requirementLabelOf,
    // 评审指向一次委派（主理与执行 4.14）：材料从委派服务取；评审有变化时刷新委派卡。
    delegationMaterial: (targetSessionId, delegationId, locale) => delegationService.reviewMaterial(targetSessionId, delegationId, locale),
    delegationChanged: (delegationId) => delegationService.reviewChanged(delegationId),
  });
  reviewsOfDelegation = (delegationId) => reviewService.listByDelegation(delegationId);
  reviewService.recoverAfterRestart();
  // 委派、评审的卡住提醒（S12）：每分钟看一遍，等确认太久或很久没动静时刷新卡片（只提醒）。
  const stallCheck = setInterval(() => {
    try {
      delegationService.checkStalls();
      reviewService.checkStalls();
    } catch (error) {
      // 定时器里抛出会成为未捕获异常、打崩本机服务：只记日志，下一分钟再试。
      console.error(JSON.stringify({ event: "suduo.stall_check.failed", message: error instanceof Error ? error.message : String(error) }));
    }
  }, 60_000);
  stallCheck.unref();
  // 并行试做（多 Agent 协作 S10，需求 4.5）：各版在 SuDuo 数据目录下的 git worktree 里，会话按 workspace_path 干活。
  const trialService = new TrialService({
    trials: new TrialRepository(database),
    worktrees: worktreeManager,
    worktreeRoot,
    resolveTarget: (target) => requirementsV2.localProjectFor(target),
    localProject: (projectId) => projects.getById(projectId),
    createSession: ({ target, agentId, start, locale, workspacePath, title, role }) => {
      const graph = { parentSessionId: null, rootSessionId: null, relation: "trial" as const };
      const adjustSetup = (setup: SessionThreadSetup) => adjustThreadSetup(setup, { role, dropTools: trialDropsTool, dropPlaybook: true });
      const options = { agentId, ...start } as SessionStartOptions;
      if ("larkRecordId" in target) {
        // 从 Lark 的一行发起的试做（X4）：各版挂同一行，不挂 Lark 的写工具（R17，trialDropsTool）。
        return requirementsV2.createLarkRecordSession(
          target.remoteProjectId,
          target.larkRecordId,
          locale,
          options,
          { ...(target.baseToken === undefined ? {} : { baseToken: target.baseToken }), ...(target.tableId === undefined ? {} : { tableId: target.tableId }) },
          { title, graph, adjustSetup, workspacePath },
        );
      }
      return "remoteRequirementId" in target
        ? requirementsV2.createRequirementSession(target.remoteRequirementId, locale, options, graph, adjustSetup, title, workspacePath)
        : requirementsV2.createProjectSession(target.remoteProjectId, locale, options, { title, graph, adjustSetup, workspacePath });
    },
    messages: messageService,
    rounds: (sessionId) => sessionReader.rounds(sessionId),
    sessionActivity: (sessionId) =>
      turnScheduler.sessionRunning(sessionId) || events.listRunningTurnRefs(sessionId).length > 0 ? "running" : turnScheduler.sessionQueued(sessionId) ? "queued" : "idle",
    turnSpan: (sessionId) => events.turnSpan(sessionId),
    pendingApprovals: (sessionId) => approvals.countPendingBySession(sessionId),
    sessionsInWorkspace: (path) => sessions.listActiveIdsByWorkspacePath(path),
    archiveSession: async (sessionId) => {
      await sessionService.update(sessionId, null, { state: "archived" });
    },
    agentProblem: (agentId) => agentCatalog.delegationProblem(agentId),
    agentName: agentDisplayName,
    activity: (event) => aiActivity.report(event),
  });
  trialService.recoverAfterRestart();
  const sessionWorkMode = (sessionId: string): { workMode: "solo" | "lead"; workerAgentIds: string[] } | null => {
    const current = sessions.getById(sessionId);
    if (current === null) return null;
    return current.workMode === "lead" && (current.workerAgentIds?.length ?? 0) > 0
      ? { workMode: "lead", workerAgentIds: current.workerAgentIds ?? [] }
      : { workMode: "solo", workerAgentIds: [] };
  };
  sessionTools.setReviewTools(new ReviewTools({ service: reviewService, sessionWorkMode, agentName: agentDisplayName }));
  // 共享对象草稿与交接包（多 Agent 协作 S11，需求 4.7 / 4.13）：本机起草、编辑，本人确认后发布到需求。
  const sessionRootOf = (sessionId: string): string | null => {
    const session = sessions.getById(sessionId);
    return session === null ? null : (session.workspacePath ?? projects.getById(session.projectId)?.rootPath ?? null);
  };
  const sharedDraftService = new SharedDraftService({
    drafts: new SharedDraftRepository(database),
    sessions,
    requirementOf: (sessionId) => requirementSessionRefs.getBySessionId(sessionId)?.remoteRequirementId ?? null,
    externalItemOf: (sessionId) => externalSessionRefs.getBySessionId(sessionId)?.externalItemId ?? null,
    sessionRoot: sessionRootOf,
    reviews: reviewRepository,
    rounds: (sessionId) => sessionReader.rounds(sessionId),
    remote: requirementsRemote,
    ledger,
    threads,
    activity: (event) => aiActivity.report(event),
  });
  // 会话内容手动分享到讨论（讨论与会话互通 S3b，技术设计 7.3）：预览与发布复用会话快照的回合投影与路径替换。
  const roomShareService = new RoomShareService({
    sessions,
    remoteProjectOf: (sessionId) =>
      requirementSessionRefs.getBySessionId(sessionId)?.remoteProjectId ??
      externalSessionRefs.getBySessionId(sessionId)?.remoteProjectId ??
      projectSessionRefs.getBySessionId(sessionId)?.remoteProjectId ??
      null,
    sessionRoot: sessionRootOf,
    rounds: (sessionId) => sessionReader.rounds(sessionId),
    remote: requirementsRemote,
  });
  sessionTools.setHandoffTools(new HandoffTools({ drafts: sharedDraftService, remote: requirementsRemote, agentName: agentDisplayName }));
  // 项目 AI 规范的新版本提示与一键应用（S11，需求 4.8）。
  const projectRulesService = new ProjectRulesService({
    sessions,
    remoteProjectOf: (sessionId) => requirementSessionRefs.getBySessionId(sessionId)?.remoteProjectId ?? projectSessionRefs.getBySessionId(sessionId)?.remoteProjectId ?? null,
    remote: requirementsRemote,
    messages: messageService,
  });
  sessionTools.setDelegationTools(
    new DelegationTools({
      service: delegationService,
      agents: () => agentCatalog.listNow().agents,
      usage: (agentId) => {
        const snapshot = turnScheduler.snapshot();
        return {
          running: snapshot.running.filter((item) => item.agentId === agentId).length,
          queued: snapshot.queued.filter((item) => item.agentId === agentId).length,
        };
      },
      profiles: agentProfiles,
      projectOf: (sessionId) => sessions.getById(sessionId)?.projectId ?? null,
      sessionWorkMode,
      modelsOf: (agentId) => {
        const cached = agentModels.get(agentId);
        if (cached !== null) return cached.items.map((item) => item.model);
        return agentId === "claude-code" ? ["opus", "sonnet", "haiku"] : [];
      },
    }),
  );
  const eventStream = new SessionEventStream(
    events,
    broker,
    options.sseReplayPageSize ?? SUDUO_DEFAULTS.sseReplayPageSize,
  );
  const workspace = new WorkspaceService(
    projects,
    sessions,
    skillRoots,
    async (projectRoot) => {
      try {
        await syncSkillRoots(projectRoot);
        return await runtime.listSkills(projectRoot);
      } catch {
        return null;
      }
    },
    // 「改动」面板基线放数据目录、按内容去重，不再写进项目目录（需求会话上下文重做 4.7）。
    { baselineRoot: resolve(dirname(options.databasePath), "baselines") },
  );
  const workspaceWatcher = new WorkspaceWatcher({
    ...(options.fsWatchDebounceMs === undefined
      ? {}
      : { debounceMs: options.fsWatchDebounceMs }),
    ...(options.fsPollIntervalMs === undefined
      ? {}
      : { pollIntervalMs: options.fsPollIntervalMs }),
    ...(options.fsForcePolling === undefined
      ? {}
      : { forcePolling: options.fsForcePolling }),
  });

  approvalService.orphanPersistedPending("app-server restarted");

  const idleMonitor = new IdleMonitor({
    idleMs: options.idleExitMs ?? 0,
    onIdle: (idleMs) =>
      options.onExitRequested?.("idle for " + String(idleMs) + "ms"),
  });

  // ───────────── 项目聊天房间与共享 Agent（技术设计二）─────────────
  const remoteSession = () => {
    const baseUrl = requirementsSettings.getBaseUrl();
    return baseUrl === null ? null : { baseUrl, session: requirementsCredentials.getForBaseUrl(baseUrl) };
  };
  let agentPresence: AgentPresence | null = null;
  const remoteEvents = new RemoteEventsHub({
    openEvents: (signal, eventOptions) => requirementsRemote.openEvents(signal, eventOptions),
    connectionState: () => {
      const current = remoteSession();
      if (current === null) {
        return {
          state: "none",
          error: new ApiError(409, "REMOTE_SERVICE_NOT_CONFIGURED", (t) => t.remote.notConfigured),
        };
      }
      if (current.session === null) {
        return { state: "none", error: new ApiError(401, "AUTH_INVALID", (t) => t.remote.signInRequired) };
      }
      return { state: "ready", identity: current.baseUrl };
    },
    activity: idleMonitor,
    heartbeatMs: options.sseHeartbeatMs ?? SUDUO_DEFAULTS.sseHeartbeatMs,
    onBrowserPresenceChanged: () => agentPresence?.nudge(),
  });
  // 云端推来别人（或别的电脑上的自己）改了看板配置、写了某一行：丢掉本机对应的 Lark 缓存，页面随推送重取时读到的是新的（X7 复核 M3）。
  // 与转给浏览器的是同一帧、同步处理：浏览器据此发出的重取一定在缓存丢掉之后才到。
  remoteEvents.subscribe((signal) => {
    if (signal.type !== "event") return;
    // 运维账号或分配、项目成员变了：后台重取会话工具的账号元数据（会话信息里的可用数随之对上；顺带看出哪些账号的分配中断过，
    // 之后再分配回来要重新确认首次使用；执行前本来就重取）。
    const ops = opsCacheSignal(signal.event);
    if (ops !== null) opsTools.accountsChanged(ops.projectId);
    const lark = larkCacheSignal(signal.event);
    if (lark === null) return;
    larkBoard.dropCache(lark.projectId);
    if (lark.scope === "config") larkTools.dropProject(lark.projectId);
    else larkTools.dropData(lark.projectId);
  });
  let roomRunner: RoomAgentRunner | null = null;
  agentPresence = new AgentPresence({
    dataDirectory: v2DataDirectory,
    remote: requirementsRemote,
    currentUserId: () => remoteSession()?.session?.user.id ?? null,
    browserActive: () => remoteEvents.browserClientCount() > 0,
    activity: idleMonitor,
    runs: () => roomRunner?.status() ?? { activeRun: null, activeRuns: [], queuedRuns: 0 },
    onRegistered: () => void roomRunner?.sync(),
    serverKey: () => currentServerOrigin(),
    kindProblem: (kind) => agentCatalog.roomAgentProblem(kind),
    hasOpenSessionShares: () => {
      const origin = currentServerOrigin();
      return origin !== null && roomSessionShares.hasOpenListedShares(origin);
    },
    hasOpenSessionSharesForKind: (kind) => {
      const origin = currentServerOrigin();
      return origin !== null && roomSessionShares.hasOpenListedSharesForKind(origin, kind);
    },
  });
  const presence = agentPresence;
  const sessionShareService = new SessionShareService({
    shares: roomSessionShares,
    sessions,
    requirementRefs: requirementSessionRefs,
    projectRefs: projectSessionRefs,
    remote: requirementsRemote,
    presence,
    serverOrigin: currentServerOrigin,
  });
  closeSessionSharesForGone = (sessionId) => {
    void sessionShareService.closeForSessionGone(sessionId);
  };
  const roomRunnerDeps: RoomAgentRunnerDependencies = {
    remote: requirementsRemote,
    presence,
    agentProblem: (kind) => agentCatalog.roomAgentProblem(kind),
    hub: remoteEvents,
    mappings: workspaceMappings,
    projects,
    roomTasks,
    sessionRecords: sessions,
    sessions: sessionService,
    messages: messageService,
    interrupts: interruptService,
    cancelQueued: (sessionId) => cancelQueuedTurns?.(sessionId),
    cancelQueuedItem: (itemId, reason) => turnScheduler.cancel(itemId, reason),
    queuePosition: (itemId) => turnScheduler.position(itemId),
    sessionShares: roomSessionShares,
    sessionThreads: roomSessionThreads,
    serverOrigin: currentServerOrigin,
    sessionHasTool: (sessionId, toolName) => {
      const binding = threads.getPrimary(sessionId);
      return binding !== null && binding !== undefined && toolServerTools(binding.metadata)?.includes(toolName) === true;
    },
    reconcileClosedShares: () => sessionShareService.reconcileClosedSessions(),
    events,
    broker,
    context: sessionContext,
    // 外部讨论（需求看板接入 Lark X5）：以所有者本人的 Lark 身份读这一行（ADR-0022 读的有限例外）；读不到时给所有者记提醒。
    lark: {
      record: (remoteProjectId, recordId, location) => larkBoard.record(remoteProjectId, recordId, location),
      inScope: (remoteProjectId, location) => larkTools.inRoomScope(remoteProjectId, location.baseToken, location.tableId),
      connection: () => larkAuth.connection(),
      noteRoomTaskRead: (outcome) => larkAuth.noteRoomTaskRead(outcome),
    },
    // 所有者的界面语言：替 Agent 写进房间的固定文字与原因里的报错原文按它写（前端最近一次用过的界面语言）。
    ownerLocale: () => settingsService.locale() ?? "zh-CN",
  };
  roomRunner = new RoomAgentRunner(roomRunnerDeps);
  const runner = roomRunner;
  sessionContext.setRoomRebuilder((record) => runner.rebuildSetup(record));
  sessionContext.setRoomExternalTargets((externalItemId) => runner.externalTarget(externalItemId));
  sessionContext.setRoomActiveRun((sessionId) => runner.activeRunId(sessionId));
  const attentionService = new AttentionService({
    broker,
    remoteEvents,
    sessions,
    projects,
    approvals,
    events,
    delegations: delegationRepository,
    reviews: reviewRepository,
    currentUserId: () => remoteSession()?.session?.user.id ?? null,
    agentName: agentDisplayName,
    ownerLocale: () => settingsService.locale() ?? "zh-CN",
  });
  // 「进行中」看板（进行中看板与会话完成提醒）：一轮结束记未读、发提醒；「需要我」有变化时让看板与铃铛跟着变。
  // 排在 AttentionService 之后订阅账本：看板现取「需要我」时它已经处理过这条事件。
  const deskRequirementStatus = new RequirementStatusCache({
    remote: requirementsRemote,
    hub: deskHub,
    sessionsForRequirement: (remoteRequirementId) => [
      ...new Set(requirementSessionRefs.listActiveSessionIdsByRequirementId(remoteRequirementId).map((id) => sessionReads.deskRootOf(id))),
    ],
  });
  const deskService = new DeskService({
    list: sessionListRepository,
    sessionList: sessionListService,
    events,
    reads: sessionReads,
    attention: attentionService,
    marks: sessionMarks,
    requirementStatus: deskRequirementStatus,
  });
  const readTracker = new SessionReadTracker({ reads: sessionReads, events, sessions, marks: sessionMarks, hub: deskHub });
  const releaseReadTracker = broker.subscribeAll((event) => readTracker.onEvent(event));
  const releaseDeskAttention = attentionService.subscribe((change) => {
    deskHub.publish({ type: "attention" });
    const sessionId = change.type === "added" ? change.item.sessionId : change.sessionId;
    if (sessionId !== undefined) deskHub.publish({ type: "changed", sessionId: sessionReads.deskRootOf(sessionId) });
  });
  const pushService = new PushService({
    filePath: resolve(secretsDir, PUSH_STORE_FILE),
    fetch: proxyFetchClient.fetch,
    attention: attentionService,
    broker,
    remoteDevices,
    sessions,
    ownerLocale: () => settingsService.locale() ?? "zh-CN",
  });
  const tokenRefresher = new TokenRefresher({
    settings: requirementsSettings,
    credentials: requirementsCredentials,
    remote: requirementsRemote,
    // 新令牌：上游推送按新令牌重连（远程在旧令牌过期时会断开旧连接）。
    onRefreshed: () => remoteEvents.restart(),
  });
  remoteConnectionChanged = () => {
    opsTools.dropCache();
    deskRequirementStatus.clear();
    remoteEvents.restart();
    presence.restart();
    tokenRefresher.reschedule();
  };

  const consumerAbort = new AbortController();
  const restore = (runtimeId?: string) =>
    restoreAttachedThreads({
      projects,
      sessions,
      threads,
      supervisor,
      workspaces,
      signal: consumerAbort.signal,
      ...(runtimeId === undefined ? {} : { runtimeId }),
      ...(options.onBackgroundError === undefined
        ? {}
        : { onError: options.onBackgroundError }),
    });
  // 每个已注册的运行时一条消费循环（多 Agent，ADR-0014）；断开与恢复按运行时隔离（ADR-0017）。
  const consumers = registry.list().map((registered) => consumeRuntimeUntilAborted({
    runtime: registered,
    ingestor,
    approvals: approvalService,
    supervisor,
    toolCalls: sessionTools,
    signal: consumerAbort.signal,
    recover: restore,
    onActivity: () => idleMonitor.touch(),
    restartMaxMs:
      options.runtimeRestartMaxMs ?? SUDUO_DEFAULTS.runtimeRestartMaxMs,
    ...(options.onBackgroundError === undefined
      ? {}
      : { onError: options.onBackgroundError }),
  }));
  // 启动时恢复线程要等本机服务开始监听：用 MCP 工具服务的线程续接时要注入它的地址（ADR-0015）。
  let restoration: Promise<void> = Promise.resolve();
  // 新版需求会话（ADR-0008）启动时的一次性清理与基线回收；尽力而为，不阻塞启动。
  void retireLegacySessionContext({
    v2DataDirectory,
    legacyMaterialPaths: requirementSessionRefs
      .listAll()
      .map((ref) => ref.materialPath)
      .filter((path): path is string => path !== null),
    sessionIds: sessions.listAllIds(),
    projectRoots: projects.list().map((project) => project.rootPath),
    codexHome: options.codexHome,
    retiredSkillsRoot: resolve(dirname(options.databasePath), "retired-skills"),
  }).catch((error: unknown) => options.onBackgroundError?.(error));
  void workspace.collectBaselineGarbage();
  const server = buildHttpServer({
    requestGuard: new LoopbackGuard({ remoteHost }),
    // 本机接口凭口令（ADR-0026）：每次启动换一个口令，写进数据目录的 secrets/。
    localAuth,
    remoteDevices,
    remoteAccessKey,
    remoteHost,
    // ACP 会话的 Skill 降级（C1-3）：skill_list / skill_read 包在会话工具服务外面，其余工具原样交给它。
    toolMcp: {
      tokens: toolTokens,
      host: withSkillTools(sessionTools, {
        session: (sessionId) => sessions.getById(sessionId),
        enabled: (session) => skillMounts.enabledFor(session),
        skillsRoot: skillMounts.skillsRoot,
      }),
      serverVersion: process.env["npm_package_version"] ?? "0",
    },
    idempotency: new IdempotencyService(idempotencyRecords),
    projects: projectService,
    sessions: sessionService,
    runStatus: runStatusService,
    sessionList: sessionListService,
    sessionPins,
    sessionListOrder,
    sessionMarks,
    projectMemory,
    memoryImport,
    projectKnowledge,
    sessionContext,
    messages: messageService,
    approvals: approvalService,
    interrupts: interruptService,
    eventStream,
    codexGlobalState,
    workspace,
    workspaceWatcher,
    git: gitService,
    settings: settingsService,
    agents: agentCatalog,
    agentAccessCheck,
    agentModels,
    claudeDefaultModel: () => claudeRuntime.defaultModel(),
    agentUpdates,
    scheduler: schedulerService,
    delegations: delegationService,
    sessionMembers: sessionMembersService,
    agentProfiles,
    reviews: reviewService,
    trials: trialService,
    sharedDrafts: sharedDraftService,
    codexAccount,
    lark: larkAuth,
    larkBoard: { service: larkBoard, remote: requirementsRemote, onBoardChanged: (projectId) => larkTools.dropProject(projectId), comments: larkComments },
    changeProposals: { service: changeProposals, remote: requirementsRemote },
    ops: { remote: requirementsRemote, tools: opsTools },
    invitationsRemote: requirementsRemote,
    capabilities: { store: capabilityStore, pool: upstreamMcp, skills: skillInstaller },
    sessionAiRules: projectRulesService,
    aiActivity,
    aiCollabRemote: requirementsRemote,
    openTerminal: terminalOpener(),
    modelProvider: modelProviderService,
    mcp: mcpService,
    proxyConnectivity,
    requirementsV2,
    myWorkbench,
    rooms: {
      remote: requirementsRemote,
      agentState: () => presence.state(),
      // 共享到讨论的 Agent 固定只读（ADR-0009 / 需求 R6）：只收接上了、做得到只读的。
      // 只读红线（ADR-0009）由 AgentPresence 按配置表把关（kindProblem）。
      addAgentKind: (kind) => presence.addKind(kind),
      removeAgentKind: (kind) => presence.removeKind(kind),
      onRoomRead: (roomId, upToSeq) => attentionService.markRoomRead(roomId, upToSeq),
    },
    roomSessionShares: sessionShareService,
    roomShare: roomShareService,
    remoteAccess: remoteAccessService,
    attention: attentionService,
    desk: { desk: deskService, reads: sessionReads, marks: sessionMarks, hub: deskHub },
    push: pushService,
    voice: voiceService,
    remoteEvents,
    // 只有后台任务在跑（回合已结束）的各家 Agent 会话也算：退出、更新会把这些任务一起结束。
    systemActivity: {
      runningSessions: () =>
        events.countRunningSessionsAfter(startupSeq) +
        registry.list().reduce((sum, registered) => sum + (registered.backgroundOnlySessions?.() ?? 0), 0),
    },
    ...(options.runMode === undefined ? {} : { runMode: options.runMode }),
    ...(options.instanceId === undefined ? {} : { instanceId: options.instanceId }),
    localFiles: new LocalFileService(),
    localDirectories: new LocalDirectoryService({
      recentRoots: () => mappedWorkspaceRoots(currentServerMappings, projects),
      linkedRemoteProjectIds: (path) => linkedRemoteProjectIds(currentServerMappings, projects, path),
    }),
    codexHome,
    skillAdmin,
    setSkillEnabled: (name, enabled) => runtime.setSkillEnabled(name, enabled),
    doctor: (locale) =>
      runDoctor({
        installed: options.installed ?? false,
        allowPortInUse: true,
        port: options.port ?? SUDUO_DEFAULTS.port,
        codexHome,
        codexBin: options.codexBin,
        checkPnpm: !(options.installed ?? false),
        agents: () => agentCatalog.list(),
        agentsNow: () => agentCatalog.listNow(),
        toolServerUrl,
      }, locale),
    webRoot:
      options.webRoot ??
      fileURLToPath(new URL("../../web/dist/", import.meta.url)),
    sseHeartbeatMs:
      options.sseHeartbeatMs ?? SUDUO_DEFAULTS.sseHeartbeatMs,
    logger: options.logger ?? false,
    activity: idleMonitor,
    ...(options.onExitRequested === undefined
      ? {}
      : { requestShutdown: options.onExitRequested }),
  });
  httpServer = server;
  server.addHook("onListen", (done) => {
    // 端口拿到了（这个数据目录归这个实例）：写本机接口的口令文件（ADR-0026）。在这之前写的话，同一数据目录上端口被占、
    // 起不来的实例会把运行中那个的口令覆盖掉。写不了只记下：页面与脚本会拿到 401，重启服务即可。
    try {
      localAuth.writeKeyFile(localApiKeyFile);
    } catch (error) {
      options.onBackgroundError?.(error);
    }
    // 清掉上次进程留下的 Claude 插件集合目录（C1-3 复核）。
    claudeSkillPlugins.cleanupStale();
    // 远程访问：拿到本机服务实际监听端口后，若开关开着则自动拉起 cloudflared 隧道看护。
    const listenAddress = httpServer?.server.address();
    if (listenAddress !== null && listenAddress !== undefined && typeof listenAddress === "object") {
      void remoteAccessService.onServerListen(listenAddress.port).catch((error: unknown) => {
        options.onBackgroundError?.(error);
      });
    }
    restoration = restore();
    // 重启前排着的委派消息：等已挂线程续接完再发（MCP 通道的续接在监听之后才有地址）。
    void restoration
      .catch(() => undefined)
      .then(() => delegationService.requeueAfterRestart())
      .then(() => reviewService.handBackAfterRestart())
      .catch((error: unknown) => options.onBackgroundError?.(error));
    done();
  });
  idleMonitor.start();
  runner.start();
  agentUpdates.start();
  remoteConnectionChanged();

  let closed = false;
  return {
    server,
    database,
    runtime,
    remoteAccess: remoteAccessService,
    localApiKeyFile,
    localAuthHeader: () => ({ authorization: localAuth.authorizationHeader() }),
    remoteDevices,
    remoteAccessKey,
    close: async () => {
      if (closed) {
        return;
      }
      closed = true;
      idleMonitor.stop();
      runner.stop();
      agentUpdates.stop();
      presence.stop();
      tokenRefresher.stop();
      pushService.dispose();
      releaseDeskAttention();
      releaseReadTracker();
      attentionService.dispose();
      remoteEvents.stop();
      remoteAccessService.closeStreams();
      consumerAbort.abort();
      workspaceWatcher.close();
      await Promise.allSettled([server.close()]);
      if (prewarm !== null) clearTimeout(prewarm);
      clearInterval(schedulerReconcile);
      clearInterval(stallCheck);
      await codexAccount.dispose();
      await larkAuth.dispose();
      await larkDispatchers.close();
      releaseOnTurnEnd();
      releaseSessionTitles();
      releaseLeadNudge();
      sessionTitles.close();
      claudeRuntime.close();
      for (const acpRuntime of acpRuntimes) acpRuntime.close();
      await Promise.allSettled([
        remoteAccessService.close(),
        upstreamMcp.close(),
        runtime.close(),
        ...consumers,
        restoration,
      ]);
      database.close();
    },
  };
}

/**
 * 交给 Codex 的环境：Codex 在使用者项目里执行的命令都继承它。本机服务自己的 SUDUO_*（端口、数据目录、运行形态、
 * pid 文件……）不能漏进去：否则在 Codex 会话里跑 `pnpm start` 或联调脚本，会探测到、甚至打开本机服务正在用的数据。
 * 只留命令行语言 SUDUO_LOCALE（客户端桌面应用 D0 独立审查第 1 条）。
 */
export function runtimeEnvironment(
  codexHome: string | undefined,
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env = Object.fromEntries(
    Object.entries(source).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && (!/^SUDUO_/i.test(entry[0]) || entry[0].toUpperCase() === "SUDUO_LOCALE"),
    ),
  );
  if (codexHome) {
    env["CODEX_HOME"] = codexHome;
  }
  // Windows 上 Python 默认按 ANSI 代码页读写，中文文件会乱码；
  // PYTHONUTF8/PYTHONIOENCODING 强制 UTF-8（用户已设置的值优先）。
  env["PYTHONUTF8"] ??= "1";
  env["PYTHONIOENCODING"] ??= "utf-8";
  return env;
}

async function restoreAttachedThreads(input: {
  projects: ProjectRepository;
  sessions: SessionRepository;
  threads: SessionThreadRepository;
  supervisor: RuntimeSupervisor;
  workspaces: WorkspaceContextResolver;
  signal: AbortSignal;
  onError?: (error: unknown) => void;
  /** 只恢复这个运行时的线程；不传为全部（启动时）。 */
  runtimeId?: string;
}): Promise<void> {
  for (const binding of input.threads.listAttached()) {
    if (input.signal.aborted) {
      return;
    }
    if (!binding.primary) {
      continue;
    }
    if (input.runtimeId !== undefined && binding.threadRef.runtimeId !== input.runtimeId) {
      continue;
    }
    const session = input.sessions.getById(binding.sessionId);
    if (!session || session.state !== "active") {
      continue;
    }
    const project = input.projects.getById(session.projectId);
    if (!project || project.state !== "active") {
      continue;
    }
    try {
      await input.supervisor.ensureReady({
        session,
        workspace: input.workspaces.forSession(project, session.id),
        binding,
      });
    } catch (error) {
      input.onError?.(error);
    }
  }
}

/** 路径去重（大小写与分隔符不敏感，保序）。 */
function dedupePaths(paths: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const path of paths) {
    const key = path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(path);
    }
  }
  return result;
}
