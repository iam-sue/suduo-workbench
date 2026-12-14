import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { basename, extname, resolve } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import {
  APPROVAL_DECISIONS,
  LOCAL_AUTH_LAUNCH_CODES_PATH,
  LOCAL_AUTH_LAUNCH_PATH,
  LOCAL_AUTH_STATUS_PATH,
  REMOTE_ACCESS_KEY_PATH,
  REMOTE_DEVICE_COOKIE,
  REMOTE_KEY_LOGIN_PATH,
  REMOTE_PAIR_PATH,
  isLocale,
  normalizeLocalAuthNextPath,
  type HealthzResponse,
  type Locale,
  type LocalAuthLaunchCodeResponse,
  type LocalAuthStatusResponse,
  type RemoteAccessAction,
  type SuDuoRunMode,
} from "@suduo/client-contracts";
import type {
  CreateProjectRequest,
  CreateSessionRequest,
  DecideApprovalRequest,
  InterruptRequest,
  JsonValue,
  ListApprovalsQuery,
  ListProjectsQuery,
  ListSessionsQuery,
  SendMessageRequest,
  SessionContextDto,
  UpdateProjectRequest,
  GitCheckpointRequest,
  GitRestoreRequest,
  GitSettingsRequest,
  InstallSkillRequest,
  ExistingFilesRequest,
  OpenFileRequest,
  RemoveSkillRequest,
  SetSkillEnabledRequest,
  SessionStartOptions,
  UpdateSessionRequest,
  UpdateSettingsRequest,
} from "@suduo/client-contracts";
import {
  AUDIT_RESOURCE_TYPES,
  type AuditResourceType,
  type ListAuditQuery,
  type ProjectStatsQuery,
} from "@suduo/cloud-contracts";
import {
  ApiError,
  IndeterminateOperationError,
  errorResponse,
  type ErrorText,
} from "../../application/api-error.js";
import type { ApprovalService } from "../../application/approval-service.js";
import {
  formatSseControlFrame,
  formatSseEvent,
  formatSseHeartbeat,
  type SessionEventStream,
} from "../../application/event-stream.js";
import type { IdempotencyService } from "../../application/idempotency-service.js";
import type { InterruptService } from "../../application/interrupt-service.js";
import type { MessageService } from "../../application/message-service.js";
import type { ProjectService } from "../../application/project-service.js";
import type { SessionService } from "../../application/session-service.js";
import type { SessionRunStatusService } from "../../application/session-run-status-service.js";
import type { GitService } from "../../application/git-service.js";
import type { SettingsService } from "../../application/settings-service.js";
import type { SkillAdminService } from "../../application/skill-admin-service.js";
import type { WorkspaceService } from "../../application/workspace-service.js";
import type { RequirementsV2Service } from "../../application/requirements-v2-service.js";
import type { MyWorkbenchService } from "../../application/my-workbench-service.js";
import type {
  WorkspaceChangeNotice,
  WorkspaceWatcher,
} from "../workspace/workspace-watcher.js";
import type { LoopbackGuard } from "./loopback-guard.js";
import { cookieValues, localAuthSetCookie, type LocalAuth } from "./local-auth.js";
import type { RemoteAccessKeyService } from "../../application/remote-access/remote-access-key.js";
import {
  deviceNameFromUserAgent,
  remoteDeviceSetCookie,
  type RemoteDeviceIdentity,
  type RemoteDeviceService,
} from "../../application/remote-access/remote-devices.js";
import { registerRemoteDeviceRoutes } from "./routes/remote-device-routes.js";
import { renderRemotePairInvalidPage, renderRemotePairPage } from "./remote-pair-page.js";
import { prepareInlinePreview } from "./attachment-inline-preview.js";
import { ATTACHMENT_BODY_LIMIT } from "../workspace/attachment-store.js";
import type { DoctorResult } from "../doctor/doctor-service.js";
import { DOCTOR_PAGE_SCRIPT, renderDoctorPage } from "./doctor-page.js";
import {
  registerCodexStatusRoutes,
  type CodexStatusRouteDependencies,
} from "./routes/codex-status-routes.js";
import {
  registerModelProviderRoutes,
  type ModelProviderRouteDependencies,
} from "./routes/model-provider-routes.js";
import { registerRequirementsSettingsRoutes } from "./routes/requirements-settings-routes.js";
import { registerProjectMappingRoutes } from "./routes/project-mapping-routes.js";
import { registerCodexConfigFileRoutes } from "./routes/codex-config-file-routes.js";
import {
  registerRemoteAccessRoutes,
  type RemoteAccessRouteDependencies,
} from "./routes/remote-access-routes.js";
import {
  registerProxySettingsRoutes,
  type ProxySettingsRouteDependencies,
} from "./routes/proxy-settings-routes.js";
import { registerAgentsRoutes, type AgentsRouteDependencies } from "./routes/agents-routes.js";
import { registerSchedulerRoutes, type SchedulerRouteDependencies } from "./routes/scheduler-routes.js";
import { registerDelegationsRoutes, type DelegationsRouteDependencies } from "./routes/delegations-routes.js";
import { registerReviewsRoutes, type ReviewsRouteDependencies } from "./routes/reviews-routes.js";
import { registerTrialsRoutes, type TrialsRouteDependencies } from "./routes/trials-routes.js";
import { registerSharedDraftsRoutes, type SharedDraftsRouteDependencies } from "./routes/shared-drafts-routes.js";
import { registerCodexAccountRoutes, type CodexAccountRouteDependencies } from "./routes/codex-account-routes.js";
import { registerLarkRoutes, type LarkRouteDependencies } from "./routes/lark-routes.js";
import { registerLarkBoardRoutes, type LarkBoardRouteDependencies } from "./routes/lark-board-routes.js";
import { registerChangeProposalRoutes, type ChangeProposalRouteDependencies } from "./routes/change-proposals-routes.js";
import { registerOpsRoutes, type OpsRouteDependencies } from "./routes/ops-routes.js";
import {
  registerProjectInvitationsRoutes,
  type ProjectInvitationsRouteDependencies,
} from "./routes/project-invitations-routes.js";
import { registerCapabilitiesRoutes, SKILL_BODY_LIMIT, type CapabilitiesRouteDependencies } from "./routes/capabilities-routes.js";
import { MCP_ENDPOINT_PATH, registerMcpEndpoint, type McpToolHost } from "../mcp/mcp-endpoint.js";
import type { ToolTokenRegistry } from "../mcp/tool-tokens.js";
import {
  registerMcpRoutes,
  type McpRouteDependencies,
} from "./routes/mcp-routes.js";
import {
  registerLocalDirectoryRoutes,
  type LocalDirectoryRouteDependencies,
} from "./routes/local-directory-routes.js";
import { registerLocalFileRoutes, type LocalFileRouteDependencies } from "./routes/local-file-routes.js";
import { registerSessionListRoutes } from "./routes/session-list-routes.js";
import { registerDeskRoutes, type DeskRouteDependencies } from "./routes/desk-routes.js";
import { registerProjectMemoryRoutes } from "./routes/project-memory-routes.js";
import { registerProjectKnowledgeRoutes } from "./routes/project-knowledge-routes.js";
import type { SessionPinRepository } from "../db/repositories/session-pin-repository.js";
import type { SessionListOrderRepository } from "../db/repositories/session-list-order-repository.js";
import { afterUserActivity, type SessionMarkActivity, type SessionMarkRepository } from "../db/repositories/session-mark-repository.js";
import {
  registerSystemActivityRoutes,
  type SystemActivityRouteDependencies,
} from "./routes/system-activity-routes.js";
import {
  FILE_RESPONSE_HEADERS,
  UPLOAD_FORWARD_HEADERS,
  registerRoomsRoutes,
  type RoomsRouteDependencies,
} from "./routes/rooms-routes.js";
import {
  registerRoomSessionSharesRoutes,
  type RoomSessionSharesRouteDependencies,
} from "./routes/room-session-shares-routes.js";
import {
  registerRoomShareRoutes,
  type RoomShareRouteDependencies,
} from "./routes/room-share-routes.js";
import {
  registerAttentionRoutes,
  type AttentionRouteDependencies,
} from "./routes/attention-routes.js";
import {
  registerPushRoutes,
  type PushRouteDependencies,
} from "./routes/push-routes.js";
import {
  registerVoiceRoutes,
  type VoiceRouteDependencies,
} from "./routes/voice-routes.js";
import type { ProjectMemoryService } from "../../application/memory/project-memory-service.js";
import type { MemoryImportService } from "../../application/memory/memory-import-service.js";
import type { ProjectKnowledgeService } from "../../application/knowledge/project-knowledge-service.js";
import type { SessionListService } from "../../application/session-list-service.js";
import { registerRequestLocale, requestLocaleOf } from "../../i18n/locale.js";
import { attachmentDisposition } from "./content-disposition.js";

export interface HttpServerDependencies
  extends CodexStatusRouteDependencies,
    ModelProviderRouteDependencies,
    ProxySettingsRouteDependencies,
    AgentsRouteDependencies,
    SchedulerRouteDependencies,
    DelegationsRouteDependencies,
    ReviewsRouteDependencies,
    TrialsRouteDependencies,
    SharedDraftsRouteDependencies,
    CodexAccountRouteDependencies,
    LarkRouteDependencies,
    LarkBoardRouteDependencies,
    ChangeProposalRouteDependencies,
    OpsRouteDependencies,
    ProjectInvitationsRouteDependencies,
    CapabilitiesRouteDependencies,
    McpRouteDependencies,
    LocalDirectoryRouteDependencies,
    LocalFileRouteDependencies,
    SystemActivityRouteDependencies,
    RoomSessionSharesRouteDependencies,
    RoomShareRouteDependencies,
    RemoteAccessRouteDependencies,
    AttentionRouteDependencies,
    PushRouteDependencies,
    VoiceRouteDependencies {
  requestGuard: LoopbackGuard;
  /**
   * 本机接口的口令（ADR-0026）：`/api/*` 与 `/doctor` 要会话 Cookie 或脚本口令，开 `/auth/launch` 与口令相关的两个接口。
   * 不传时不设这道门（旧 HTTP 测试工厂兼容）；本机服务（createSuDuoApplication）总是传。
   */
  localAuth?: LocalAuth;
  /** 远程访问设备凭据与配对服务；optional 保持旧 HTTP 测试工厂兼容。 */
  remoteDevices?: RemoteDeviceService;
  /** 远程访问 6 位访问密钥与限速服务；optional 保持旧 HTTP 测试工厂兼容。 */
  remoteAccessKey?: RemoteAccessKeyService;
  /** 当前远程访问隧道域名（未连接时返回 null）；供配对路由拼接配对地址。 */
  remoteHost?: () => string | null;
  idempotency: IdempotencyService;
  /** SuDuo 本机 MCP 工具服务（ADR-0015）；不传时不开 /mcp。 */
  toolMcp?: { tokens: ToolTokenRegistry; host: McpToolHost; serverVersion: string };
  projects: ProjectService;
  sessions: SessionService;
  runStatus: SessionRunStatusService;
  messages: MessageService;
  approvals: ApprovalService;
  interrupts: InterruptService;
  eventStream: SessionEventStream;
  workspace: WorkspaceService;
  workspaceWatcher: WorkspaceWatcher;
  git: GitService;
  settings: SettingsService;
  /** T2 V2 BFF 依赖；optional 保持旧 HTTP 测试工厂兼容。 */
  requirementsV2?: RequirementsV2Service;
  /** 工作台聚合及远程 stats 代理；optional 保持旧 HTTP 测试工厂兼容。 */
  myWorkbench?: MyWorkbenchService;
  /** 跨项目会话列表 GET /api/v1/sessions；optional 保持旧 HTTP 测试工厂兼容。 */
  sessionList?: SessionListService;
  /** 「进行中」看板、未读与全局状态流 /api/v1/desk（迁移 040）；optional 保持旧 HTTP 测试工厂兼容。 */
  desk?: Pick<DeskRouteDependencies, "desk" | "reads" | "marks" | "hub">;
  /** 会话列表的置顶 /api/v1/session-pins（迁移 030）；optional 保持旧 HTTP 测试工厂兼容。 */
  sessionPins?: SessionPinRepository;
  /** 会话列表的拖动排序 /api/v1/session-list-order（迁移 031）；optional 保持旧 HTTP 测试工厂兼容。 */
  sessionListOrder?: SessionListOrderRepository;
  /**
   * 会话列表的标记与备注 /api/v1/session-marks（迁移 032）；发消息、在需求下开新会话后由它自动取消「已完成」（会话列表标记与备注卡片 4.7）。
   * optional 保持旧 HTTP 测试工厂兼容。
   */
  sessionMarks?: SessionMarkActivity & Pick<SessionMarkRepository, "list" | "update">;
  /** 项目记忆 /api/v1/project-memory（迁移 033，ADR-0028）；optional 保持旧 HTTP 测试工厂兼容。 */
  projectMemory?: ProjectMemoryService;
  /** 从别的 Agent 自带的记忆导入（K2-3）；optional 保持旧 HTTP 测试工厂兼容。 */
  memoryImport?: MemoryImportService;
  /** 项目知识库 /api/v1/project-knowledge（迁移 034）；optional 保持旧 HTTP 测试工厂兼容。 */
  projectKnowledge?: ProjectKnowledgeService;
  /** 项目聊天房间与共享 Agent 的本机端点（一比一转发 + agents/self）；optional 保持旧测试兼容。 */
  rooms?: RoomsRouteDependencies;
  /**
   * 远程推送的单一上游连接（RemoteEventsHub）：`GET /api/v2/events` 订阅它，
   * 不再每个标签页各开一条上游。不传时退回旧的逐连接转发。
   */
  remoteEvents?: {
    assertBrowserCanConnect(): void;
    attachBrowser(response: ServerResponse): () => void;
  };
  /** 会话关联的 SuDuo 上下文 GET /api/v1/sessions/:id/context（ADR-0008）；optional 保持旧测试兼容。 */
  sessionContext?: {
    describe(sessionId: string): SessionContextDto;
    /** 另带「运维账号：N 个可用」（团队运维账号 4.4）；不传时用 describe。 */
    describeAsync?(sessionId: string): Promise<SessionContextDto>;
  };
  /** 实际运行时的 CODEX_HOME；配置文件专用打开端点只允许此路径。 */
  codexHome?: string;
  /** 仅供专用 config-file/open 路由测试替换，生产默认走系统打开器。 */
  openCodexConfigFile?(absolutePath: string): Promise<void>;
  skillAdmin: SkillAdminService;
  setSkillEnabled(name: string, enabled: boolean): Promise<void>;
  /** 自检；检查项的名称、结论与处理建议按 locale 生成。 */
  doctor(locale: Locale): Promise<DoctorResult>;
  webRoot: string;
  sseHeartbeatMs?: number;
  /** Fastify 的请求日志；测试可以传一个收集输出的流（核对密钥不进日志）。 */
  logger?: boolean | { level?: string; stream: { write(line: string): void } };
  activity?: { touch(): void; retainStream(): () => void };
  requestShutdown?(reason: string): void;
  /** 运行形态与桌面外壳分配的实例标识，随 /healthz 带出（客户端桌面应用技术设计 决策 8）。 */
  runMode?: SuDuoRunMode;
  instanceId?: string;
}

interface OperationResult {
  statusCode: number;
  body: unknown;
  resourceType?: string;
  resourceId?: string;
}

export function buildHttpServer(
  dependencies: HttpServerDependencies,
): FastifyInstance {
  const server = Fastify({
    logger: withRedactedRequests(dependencies.logger ?? false),
  });
  server.decorateRequest("remote", false);
  server.decorateRequest("remoteDevice", null);
  server.decorateRequest("skipRemoteActivity", false);

  // 远程且带设备的请求按设备 id 登记 reply.raw：移除单台或清空全部时立即断开其长连接（SSE）。
  const activeRemoteResponses = new Map<string, Set<{ raw: ServerResponse; method: string }>>();
  const unsubscribeRemoteRevoked = dependencies.remoteDevices?.subscribeRevoked((deviceId) => {
    const closeBucket = (bucket: Set<{ raw: ServerResponse; method: string }>, id: string): void => {
      for (const entry of [...bucket]) {
        // 正在回包给发起撤销的那个写请求（如设备移除自己、远程关掉/改域名/解绑）先放它发完响应；
        // GET 请求及已发送响应头的长连接（SSE）立即断开。
        if (entry.method !== "GET" && !entry.raw.headersSent) {
          continue;
        }
        bucket.delete(entry);
        if (!entry.raw.destroyed) {
          entry.raw.destroy();
        }
      }
      if (bucket.size === 0) {
        activeRemoteResponses.delete(id);
      }
    };
    if (deviceId === null) {
      for (const [id, bucket] of [...activeRemoteResponses.entries()]) {
        closeBucket(bucket, id);
      }
    } else {
      const bucket = activeRemoteResponses.get(deviceId);
      if (bucket !== undefined) {
        closeBucket(bucket, deviceId);
      }
    }
  });
  if (unsubscribeRemoteRevoked !== undefined) {
    server.addHook("onClose", async () => {
      unsubscribeRemoteRevoked();
      activeRemoteResponses.clear();
    });
  }

  if (dependencies.requirementsV2 || dependencies.rooms) {
    server.addContentTypeParser(/^multipart\/form-data(?:;.*)?$/iu, (_request, payload, done) => {
      done(null, payload);
    });
  }
  if (!server.hasContentTypeParser("application/octet-stream")) {
    server.addContentTypeParser(
      /^application\/octet-stream(?:;.*)?$/iu,
      { parseAs: "buffer", bodyLimit: ATTACHMENT_BODY_LIMIT },
      (_request, body, done) => {
        done(null, body);
      },
    );
  }

  server.addHook("onRequest", async (request, reply) => {
    // SuDuo 本机 MCP 工具服务有自己的守卫（loopback Host + 会话令牌 + 同源 Origin）：Agent 的请求不带 Origin，
    // 全局守卫会把它的 POST 当成跨源写请求拒掉（ADR-0015）。
    if (dependencies.toolMcp !== undefined && (request.url === MCP_ENDPOINT_PATH || request.url.startsWith(MCP_ENDPOINT_PATH + "?"))) {
      return;
    }
    dependencies.requestGuard.guard(request);
    if (request.remote) {
      const route = request.routeOptions.url;
      const path = requestPath(request.url);
      if (
        route === LOCAL_AUTH_LAUNCH_CODES_PATH ||
        route === LOCAL_AUTH_LAUNCH_PATH ||
        path === LOCAL_AUTH_LAUNCH_CODES_PATH ||
        path === LOCAL_AUTH_LAUNCH_PATH
      ) {
        throw new ApiError(404, "NOT_FOUND", (t) => t.http.apiRouteNotFound);
      }
      if (route !== REMOTE_PAIR_PATH && route !== REMOTE_KEY_LOGIN_PATH) {
        const verified = authenticateRemoteDevice(request, reply, dependencies.remoteDevices);
        if (verified !== null) {
          request.remoteDevice = verified;
          let bucket = activeRemoteResponses.get(verified.id);
          if (bucket === undefined) {
            bucket = new Set();
            activeRemoteResponses.set(verified.id, bucket);
          }
          const entry = { raw: reply.raw, method: request.method };
          bucket.add(entry);
          reply.raw.once("close", () => {
            bucket.delete(entry);
            if (bucket.size === 0 && activeRemoteResponses.get(verified.id) === bucket) {
              activeRemoteResponses.delete(verified.id);
            }
          });
        }
      }
      if (requiresLocalAuth(request) && request.remoteDevice === null) {
        throw new ApiError(401, "REMOTE_DEVICE_REQUIRED", (t) => t.http.remoteDeviceRequired);
      }
    } else {
      if (
        request.routeOptions.url === REMOTE_PAIR_PATH ||
        requestPath(request.url) === REMOTE_PAIR_PATH ||
        request.routeOptions.url === REMOTE_KEY_LOGIN_PATH ||
        requestPath(request.url) === REMOTE_KEY_LOGIN_PATH
      ) {
        throw new ApiError(404, "NOT_FOUND", (t) => t.http.apiRouteNotFound);
      }
      // 本机接口凭口令（ADR-0026，Host / Origin 检查之后）：按匹配到的路由判断，编码过、大小写不同的路径绕不过去。
      const localAuth = dependencies.localAuth;
      if (localAuth !== undefined && requiresLocalAuth(request) && !localAuth.verify(request.headers, requestPort(request))) {
        throw new ApiError(401, "LOCAL_AUTH_REQUIRED", (t) => t.http.localAuthRequired);
      }
    }
    dependencies.activity?.touch();
  });
  if (dependencies.remoteDevices !== undefined) {
    const remoteDevices = dependencies.remoteDevices;
    server.addHook("onResponse", (request, reply, done) => {
      try {
        if (
          request.remote &&
          request.remoteDevice !== null &&
          !request.skipRemoteActivity &&
          reply.statusCode < 400 &&
          request.method !== "GET"
        ) {
          const recorded = matchRemoteAdminAction(request.method, request.routeOptions.url, request.body);
          if (recorded !== null) {
            remoteDevices.recordActivity(request.remoteDevice, recorded.action, recorded.detail);
          }
        }
      } catch (error) {
        request.log.error(error);
      } finally {
        done();
      }
    });
  }
  if (dependencies.toolMcp !== undefined) {
    registerMcpEndpoint(server, dependencies.toolMcp);
  }
  registerRequestLocale(server, dependencies.settings);

  server.setErrorHandler((error, request, reply) => {
    const locale = requestLocaleOf(request, dependencies.settings);
    if (error instanceof ApiError) {
      void reply
        .code(error.statusCode)
        .send(errorResponse(error, request.id, locale));
      return;
    }
    // 请求体超过路由的上限（例如 Skill 的 zip 太大）：如实回 413，不当成服务出错。
    if ((error as { code?: unknown }).code === "FST_ERR_CTP_BODY_TOO_LARGE") {
      void reply
        .code(413)
        .send(errorResponse(new ApiError(413, "VALIDATION_ERROR", (t) => t.http.bodyTooLarge), request.id, locale));
      return;
    }
    // 不支持的 Content-Type（例如向普通 JSON 接口发 urlencoded）：如实回 415，不当成服务出错。
    if ((error as { code?: unknown }).code === "FST_ERR_CTP_INVALID_MEDIA_TYPE") {
      void reply
        .code(415)
        .send(errorResponse(new ApiError(415, "VALIDATION_ERROR", (t) => t.http.unsupportedMediaType), request.id, locale));
      return;
    }
    request.log.error(error);
    void reply.code(500).send(
      errorResponse(
        new ApiError(
          500,
          "RUNTIME_REQUEST_FAILED",
          (t) => t.common.internalError,
        ),
        request.id,
        locale,
      ),
    );
  });

  if (dependencies.localAuth !== undefined || dependencies.remoteDevices !== undefined) {
    registerLocalAuthRoutes(
      server,
      dependencies.localAuth,
      dependencies.remoteDevices,
      dependencies.remoteAccessKey,
    );
  }
  if (dependencies.remoteDevices !== undefined) {
    registerRemoteDeviceRoutes(server, {
      remoteDevices: dependencies.remoteDevices,
      remoteHost: dependencies.remoteHost ?? (() => null),
      ...(dependencies.remoteAccessKey === undefined
        ? {}
        : { remoteAccessKey: dependencies.remoteAccessKey }),
    });
  }

  server.get("/healthz", async (_request, reply) => {
    const body: HealthzResponse = {
      product: "suduo",
      status: "ok",
      pid: process.pid,
      uptimeMs: Math.round(process.uptime() * 1_000),
      runMode: dependencies.runMode ?? "source",
      ...(dependencies.instanceId === undefined ? {} : { instanceId: dependencies.instanceId }),
    };
    return reply.header("Cache-Control", "no-store").send(body);
  });

  server.post("/api/v1/admin/shutdown", async (_request, reply) => {
    if (!dependencies.requestShutdown) {
      throw new ApiError(
        409,
        "SHUTDOWN_UNAVAILABLE",
        (t) => t.http.shutdownUnavailable,
      );
    }
    setImmediate(() => dependencies.requestShutdown?.("admin shutdown request"));
    return reply.code(202).send({ stopping: true });
  });

  registerRequirementsV2Routes(server, dependencies);
  registerRequirementsSettingsRoutes(server, dependencies);
  registerLocalDirectoryRoutes(server, dependencies);
  registerLocalFileRoutes(server, dependencies);
  registerSystemActivityRoutes(server, dependencies);
  registerCodexStatusRoutes(server, dependencies);
  registerModelProviderRoutes(server, dependencies);
  registerCodexConfigFileRoutes(server, dependencies);
  registerRemoteAccessRoutes(server, dependencies);
  registerAttentionRoutes(server, dependencies);
  if (dependencies.desk) {
    registerDeskRoutes(server, {
      ...dependencies.desk,
      ...(dependencies.activity === undefined ? {} : { activity: dependencies.activity }),
      ...(dependencies.sseHeartbeatMs === undefined ? {} : { sseHeartbeatMs: dependencies.sseHeartbeatMs }),
    });
  }
  registerPushRoutes(server, dependencies);
  registerVoiceRoutes(server, dependencies);
  registerProxySettingsRoutes(server, dependencies);
  registerAgentsRoutes(server, { ...dependencies, codexModelOptions: () => dependencies.modelProvider.listModelOptions() });
  registerSchedulerRoutes(server, dependencies);
  registerDelegationsRoutes(server, dependencies);
  registerReviewsRoutes(server, dependencies);
  registerTrialsRoutes(server, dependencies);
  registerSharedDraftsRoutes(server, dependencies);
  registerCodexAccountRoutes(server, dependencies);
  registerLarkRoutes(server, dependencies);
  registerLarkBoardRoutes(server, dependencies);
  registerChangeProposalRoutes(server, dependencies);
  registerOpsRoutes(server, dependencies);
  registerProjectInvitationsRoutes(server, dependencies);
  registerCapabilitiesRoutes(server, dependencies);
  if (dependencies.mcp) {
    registerMcpRoutes(server, { mcp: dependencies.mcp });
  }
  if (dependencies.sessionList) {
    registerSessionListRoutes(server, {
      sessionList: dependencies.sessionList,
      ...(dependencies.sessionPins === undefined ? {} : { pins: dependencies.sessionPins }),
      ...(dependencies.sessionListOrder === undefined ? {} : { order: dependencies.sessionListOrder }),
      ...(dependencies.sessionMarks === undefined ? {} : { marks: dependencies.sessionMarks }),
      ...(dependencies.desk === undefined ? {} : { desk: { hub: dependencies.desk.hub, reads: dependencies.desk.reads } }),
    });
  }
  if (dependencies.projectMemory) {
    registerProjectMemoryRoutes(server, {
      projectMemory: dependencies.projectMemory,
      ...(dependencies.memoryImport === undefined ? {} : { memoryImport: dependencies.memoryImport }),
      ...(dependencies.projectKnowledge === undefined
        ? {}
        : { endedRequirementKeys: (projectId) => dependencies.projectKnowledge!.endedRequirementKeys(projectId) }),
    });
  }
  if (dependencies.projectKnowledge) {
    registerProjectKnowledgeRoutes(server, { projectKnowledge: dependencies.projectKnowledge });
  }
  if (dependencies.rooms) {
    registerRoomsRoutes(server, dependencies.rooms);
  }
  registerRoomSessionSharesRoutes(server, dependencies);
  registerRoomShareRoutes(server, dependencies);
  const remoteEvents = dependencies.remoteEvents;
  if (remoteEvents) {
    // 订阅本机的单一上游连接（技术设计 4.3）：浏览器连接期间 retainStream 由 hub 负责。
    server.get("/api/v2/events", async (_request, reply) => {
      remoteEvents.assertBrowserCanConnect();
      reply.hijack();
      reply.raw.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      const detach = remoteEvents.attachBrowser(reply.raw);
      await new Promise<void>((resolveWait) => {
        if (reply.raw.destroyed) {
          resolveWait();
          return;
        }
        // 浏览器断开、或 hub 因登录态没了主动结束连接时，响应都会 close。
        reply.raw.once("close", () => resolveWait());
      });
      detach();
      if (!reply.raw.destroyed) {
        reply.raw.end();
      }
    });
  }

  server.post("/api/v1/projects", async (request, reply) =>
    idempotent(request, reply, dependencies.idempotency, "projects:create", request.body, async () => {
      const body = requireObject<CreateProjectRequest>(request.body);
      const project = await dependencies.projects.create(body);
      return {
        statusCode: 201,
        body: project,
        resourceType: "project",
        resourceId: project.id,
      };
    }),
  );

  server.get("/api/v1/projects", async (request) =>
    dependencies.projects.list(projectQuery(request.query)),
  );

  server.get<{ Params: { projectId: string } }>(
    "/api/v1/projects/:projectId",
    async (request) => dependencies.projects.get(request.params.projectId),
  );

  server.patch<{ Params: { projectId: string } }>(
    "/api/v1/projects/:projectId",
    async (request, reply) =>
      idempotent(
        request,
        reply,
        dependencies.idempotency,
        "projects:update:" + request.params.projectId,
        { body: jsonValue(request.body), ifMatch: request.headers["if-match"] ?? null },
        async () => ({
          statusCode: 200,
          body: dependencies.projects.update(
            request.params.projectId,
            parseIfMatch(request.headers["if-match"]),
            requireObject<UpdateProjectRequest>(request.body),
          ),
        }),
      ),
  );

  server.delete<{ Params: { projectId: string } }>(
    "/api/v1/projects/:projectId",
    async (request, reply) =>
      idempotent(
        request,
        reply,
        dependencies.idempotency,
        "projects:delete:" + request.params.projectId,
        null,
        async () => {
          dependencies.projects.remove(request.params.projectId);
          return { statusCode: 204, body: null };
        },
      ),
  );

  server.post<{ Params: { projectId: string } }>(
    "/api/v1/projects/:projectId/sessions",
    async (request, reply) =>
      idempotent(
        request,
        reply,
        dependencies.idempotency,
        "sessions:create:" + request.params.projectId,
        request.body,
        async () => {
          const session = await dependencies.sessions.create(
            request.params.projectId,
            requireObject<CreateSessionRequest>(request.body ?? {}),
            {},
            { locale: request.locale },
          );
          // 普通会话建好就可能马上开回合：等基线拍完再返回，免得基线拍进模型改过的文件。
          await dependencies.workspace.captureBaselineInBackground(session.id);
          return {
            statusCode: 201,
            body: session,
            resourceType: "session",
            resourceId: session.id,
          };
        },
      ),
  );

  server.get<{ Params: { projectId: string } }>(
    "/api/v1/projects/:projectId/sessions",
    async (request) =>
      dependencies.sessions.list(
        request.params.projectId,
        sessionQuery(request.query),
      ),
  );

  server.get<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId",
    async (request) => dependencies.sessions.get(request.params.sessionId),
  );

  server.get<{ Params: { projectId: string } }>(
    "/api/v1/projects/:projectId/sessions/run-status",
    async (request) => dependencies.runStatus.list(request.params.projectId),
  );

  server.get<{ Params: { projectId: string } }>(
    "/api/v1/projects/:projectId/files",
    async (request) => {
      const query = queryObject(request.query);
      return dependencies.workspace.listDirectory(
        request.params.projectId,
        query["path"] ?? "",
        query["sessionId"],
      );
    },
  );

  server.get<{ Params: { projectId: string } }>(
    "/api/v1/projects/:projectId/files/content",
    async (request) => {
      const query = queryObject(request.query);
      const path = query["path"];
      if (!path) {
        throw validation((t) => t.http.previewPathRequired);
      }
      return dependencies.workspace.readContent(request.params.projectId, path, query["sessionId"]);
    },
  );

  server.get<{ Params: { projectId: string } }>(
    "/api/v1/projects/:projectId/files/index",
    async (request) => dependencies.workspace.listIndex(request.params.projectId),
  );

  server.get<{ Params: { projectId: string } }>(
    "/api/v1/projects/:projectId/files/raw",
    async (request, reply) => {
      const query = queryObject(request.query);
      const path = query["path"];
      if (!path) {
        throw validation((t) => t.http.rawPathRequired);
      }
      const file = await dependencies.workspace.resolveRawFile(
        request.params.projectId,
        path,
        query["sessionId"],
      );
      // 项目里的文件原样同源返回（.html、.svg 也是）：不嗅探类型，在独立文档里打开时脚本一律不跑——同源页面带着会话 Cookie
      // 就能调本机接口（ADR-0026）。Chromium 的 PDF 查看器在 sandbox 下不渲染，PDF 只收紧资源加载（同附件预览）。
      const response = reply
        .type(file.mediaType)
        .header("Content-Length", String(file.size))
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .header("Content-Security-Policy", file.mediaType === "application/pdf" ? "default-src 'none'" : "sandbox");
      if (query["download"] === "1") {
        response.header("Content-Disposition", attachmentDisposition(basename(file.absolutePath)));
      }
      return response.send(createReadStream(file.absolutePath));
    },
  );

  server.get(
    "/api/v1/system/open-targets",
    async () => ({ targets: await dependencies.workspace.listOpenTargets() }),
  );

  server.get("/api/v1/settings", async () => dependencies.settings.get());

  server.patch("/api/v1/settings", async (request) =>
    dependencies.settings.update(
      requireObject<UpdateSettingsRequest>(request.body),
    ),
  );

  server.get("/api/v1/skills/global", async () => ({
    items: await dependencies.skillAdmin.list(),
    root: dependencies.skillAdmin.root(),
  }));

  server.get<{ Params: { projectId: string } }>(
    "/api/v1/projects/:projectId/skills/catalog",
    async (request) => ({
      items: await dependencies.workspace.skillCatalogFor(
        request.params.projectId,
      ),
    }),
  );

  server.post("/api/v1/skills/enabled", async (request, reply) => {
    const body = requireObject<SetSkillEnabledRequest>(request.body);
    if (typeof body.name !== "string" || body.name === "") {
      throw validation((t) => t.http.skillNameRequired);
    }
    if (typeof body.enabled !== "boolean") {
      throw validation((t) => t.http.mustBeBoolean("enabled"));
    }
    await dependencies.setSkillEnabled(body.name, body.enabled);
    return reply.code(204).send();
  });

  // zip 以 base64 放在 JSON 里上送：30 MiB 的 zip 编码后约 40 MiB（默认 1 MiB 的请求体上限装不下，C1-1 复核顺带对齐）。
  server.post("/api/v1/skills/install", { bodyLimit: SKILL_BODY_LIMIT }, async (request) => {
    const body = requireObject<InstallSkillRequest>(request.body);
    if (body.source !== "zip" && body.source !== "folder") {
      throw validation((t) => t.http.skillSourceInvalid);
    }
    return { skill: await dependencies.skillAdmin.install(body) };
  });

  server.post("/api/v1/skills/remove", async (request, reply) => {
    const body = requireObject<RemoveSkillRequest>(request.body);
    if (typeof body.path !== "string" || body.path === "") {
      throw validation((t) => t.http.uninstallPathRequired);
    }
    await dependencies.skillAdmin.remove(body.path);
    return reply.code(204).send();
  });

  server.post<{ Params: { projectId: string } }>(
    "/api/v1/projects/:projectId/files/open",
    async (request, reply) => {
      const body = requireObject<OpenFileRequest>(request.body);
      if (typeof body.path !== "string" || body.path === "") {
        throw validation((t) => t.http.openPathRequired);
      }
      if (
        body.mode !== "open" &&
        body.mode !== "reveal" &&
        body.mode !== "vscode" &&
        body.mode !== "terminal"
      ) {
        throw validation((t) => t.http.openModeInvalid);
      }
      if (body.line !== undefined && (!Number.isSafeInteger(body.line) || body.line < 1)) {
        throw validation((t) => t.http.lineInvalid);
      }
      await dependencies.workspace.openWithSystem(
        request.params.projectId,
        body.path,
        body.mode,
        body.line,
        typeof body.sessionId === "string" ? body.sessionId : undefined,
      );
      return reply.code(204).send();
    },
  );

  server.post<{ Params: { projectId: string } }>(
    "/api/v1/projects/:projectId/files/exists",
    async (request) => {
      const body = requireObject<ExistingFilesRequest>(request.body);
      if (
        !Array.isArray(body.paths) ||
        body.paths.length > EXISTING_FILES_LIMIT ||
        body.paths.some((path) => typeof path !== "string" || path === "" || path.length > 1024)
      ) {
        throw validation((t) => t.http.existingPathsInvalid(EXISTING_FILES_LIMIT));
      }
      return dependencies.workspace.existingFiles(request.params.projectId, body.paths, typeof body.sessionId === "string" ? body.sessionId : undefined);
    },
  );

  server.get<{ Params: { projectId: string } }>(
    "/api/v1/projects/:projectId/git/status",
    async (request) => dependencies.git.status(request.params.projectId, request.locale),
  );

  server.post<{ Params: { projectId: string } }>(
    "/api/v1/projects/:projectId/git/init",
    async (request) => dependencies.git.init(request.params.projectId, request.locale),
  );

  server.post<{ Params: { projectId: string } }>(
    "/api/v1/projects/:projectId/git/checkpoint",
    async (request) => {
      const body = requireObject<GitCheckpointRequest>(request.body);
      const checkpoint = await dependencies.git.checkpoint(
        request.params.projectId,
        typeof body.message === "string" ? body.message : undefined,
        request.locale,
      );
      return { checkpoint };
    },
  );

  server.get<{ Params: { projectId: string } }>(
    "/api/v1/projects/:projectId/git/checkpoints",
    async (request) => ({
      items: await dependencies.git.listCheckpoints(request.params.projectId),
    }),
  );

  server.post<{ Params: { projectId: string } }>(
    "/api/v1/projects/:projectId/git/restore",
    async (request) => {
      const body = requireObject<GitRestoreRequest>(request.body);
      if (typeof body.hash !== "string" || body.hash === "") {
        throw validation((t) => t.http.restoreHashRequired);
      }
      return dependencies.git.restore(request.params.projectId, body.hash, request.locale);
    },
  );

  server.post<{ Params: { projectId: string } }>(
    "/api/v1/projects/:projectId/git/settings",
    async (request) => {
      const body = requireObject<GitSettingsRequest>(request.body);
      if (typeof body.autoCheckpoint !== "boolean") {
        throw validation((t) => t.http.mustBeBoolean("autoCheckpoint"));
      }
      return dependencies.git.updateSettings(request.params.projectId, {
        autoCheckpoint: body.autoCheckpoint,
      }, request.locale);
    },
  );

  server.post<{ Params: { projectId: string } }>(
    "/api/v1/projects/:projectId/attachments",
    { bodyLimit: ATTACHMENT_BODY_LIMIT },
    async (request, reply) => {
      const isBinary = Buffer.isBuffer(request.body);
      const rawFileNameHeader = headerString(request.headers["x-suduo-file-name"]);
      const decodedFileName = decodeHeaderFileName(rawFileNameHeader);
      const rawMediaTypeHeader =
        headerString(request.headers["x-suduo-media-type"]) ?? "application/octet-stream";
      const idempotencyPayload = isBinary
        ? {
            sha256: createHash("sha256").update(request.body as Buffer).digest("hex"),
            size: (request.body as Buffer).length,
            mediaType: rawMediaTypeHeader,
            fileName: decodedFileName ?? null,
          }
        : request.body;
      return idempotent(
        request,
        reply,
        dependencies.idempotency,
        "attachments:" + request.params.projectId,
        idempotencyPayload,
        async () => ({
          statusCode: 201,
          body: isBinary
            ? await dependencies.workspace.saveAttachment(request.params.projectId, {
                mediaType: rawMediaTypeHeader,
                bytes: request.body as Buffer,
                ...(decodedFileName === undefined ? {} : { fileName: decodedFileName }),
              })
            : await dependencies.workspace.saveAttachment(
                request.params.projectId,
                requireObject<{ mediaType: string; dataBase64: string; fileName?: string }>(request.body),
              ),
        }),
      );
    },
  );

  server.get<{ Params: { projectId: string } }>(
    "/api/v1/projects/:projectId/skills",
    async (request) => dependencies.workspace.listSkills(request.params.projectId),
  );

  server.get<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/changes",
    async (request) =>
      // 委派的子会话、工作目录已经收进分支：按 git 给它改了什么（照常比目录会把所有文件都算成「已删除」）。
      (await dependencies.delegations?.stowedChanges(request.params.sessionId)) ?? {
        ...(await dependencies.workspace.listChanges(request.params.sessionId)),
      },
  );

  server.get<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/diff",
    async (request) => {
      const path = queryObject(request.query)["path"];
      if (!path) {
        throw validation((t) => t.http.diffPathRequired);
      }
      return (await dependencies.delegations?.stowedDiff(request.params.sessionId, path)) ?? dependencies.workspace.diff(request.params.sessionId, path);
    },
  );

  server.get<{ Params: { projectId: string } }>(
    "/api/v1/projects/:projectId/files/watch",
    async (request, reply) => {
      const releaseStream = dependencies.activity?.retainStream();
      try {
        await streamWorkspaceChanges(
          request,
          reply,
          dependencies.workspaceWatcher,
          request.params.projectId,
          dependencies.workspace.projectRoot(request.params.projectId),
        );
      } finally {
        releaseStream?.();
      }
    },
  );

  server.patch<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId",
    async (request, reply) =>
      idempotent(
        request,
        reply,
        dependencies.idempotency,
        "sessions:update:" + request.params.sessionId,
        { body: jsonValue(request.body), ifMatch: request.headers["if-match"] ?? null },
        async () => ({
          statusCode: 200,
          body: await dependencies.sessions.update(
            request.params.sessionId,
            // ADR-0004：会话改名 / 归档 / 审批档 / 模型等由人仲裁，后写生效；If-Match 即使带了也不比对。
            null,
            requireObject<UpdateSessionRequest>(request.body),
          ),
        }),
      ),
  );

  server.delete<{ Params: { sessionId: string }; Querystring: { withChildren?: string } }>(
    "/api/v1/sessions/:sessionId",
    async (request, reply) =>
      idempotent(
        request,
        reply,
        dependencies.idempotency,
        "sessions:delete:" + request.params.sessionId,
        null,
        async () => {
          // withChildren=true 连带删除往下的会话（需求 R11）；子会话上没做完的委派先取消。
          const targets = dependencies.sessions.removalTargets(request.params.sessionId, request.query.withChildren === "true");
          await dependencies.delegations?.beforeSessionsDeleted(targets);
          await dependencies.reviews?.beforeSessionsDeleted(targets);
          for (const id of targets) dependencies.sessions.remove(id);
          dependencies.delegations?.afterSessionsDeleted(targets);
          dependencies.reviews?.afterSessionsDeleted(targets);
          return { statusCode: 204, body: null };
        },
      ),
  );

  server.post<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/messages",
    async (request, reply) => {
      const key = requireIdempotencyKey(request);
      return idempotent(
        request,
        reply,
        dependencies.idempotency,
        "messages:" + request.params.sessionId,
        request.body,
        async () => {
          const accepted = await dependencies.messages.send(
            request.params.sessionId,
            requireObject<SendMessageRequest>(request.body),
            key,
            { locale: request.locale },
          );
          // 你在这个会话里发了消息（包括排队等发的）：它与所在需求组的「已完成」取消（会话列表标记与备注卡片 4.7）。
          afterUserActivity(dependencies.sessionMarks, (marks) => marks.afterUserMessage(request.params.sessionId));
          return { statusCode: 202, body: accepted };
        },
        key,
      );
    },
  );

  server.get<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/context",
    async (request) => {
      if (!dependencies.sessionContext) {
        throw new ApiError(503, "DEPENDENCY_UNAVAILABLE", (t) => t.http.sessionContextUnavailable);
      }
      const context = dependencies.sessionContext;
      return context.describeAsync === undefined ? context.describe(request.params.sessionId) : context.describeAsync(request.params.sessionId);
    },
  );

  server.get<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/approvals",
    async (request) => {
      dependencies.sessions.get(request.params.sessionId);
      const query = approvalQuery(request.query);
      const page = dependencies.approvals.list(request.params.sessionId, query);
      // 委派与评审子会话等确认的卡片一并列出、标明来源（多 Agent 协作 S8，R6）。
      if ((query.status ?? "pending") !== "pending" || (dependencies.delegations === undefined && dependencies.reviews === undefined)) return page;
      const childSources = [
        ...(dependencies.delegations?.activeChildren(request.params.sessionId) ?? []),
        ...(dependencies.reviews?.activeChildren?.(request.params.sessionId) ?? []),
      ];
      const children = childSources.flatMap(({ childSessionId, origin }) =>
        dependencies.approvals.list(childSessionId, { status: "pending" }).items.map((item) => ({ ...item, origin })),
      );
      return children.length === 0 ? page : { ...page, items: [...page.items, ...children] };
    },
  );

  server.get("/", async (request, reply) =>
    sendWebFile(request, reply, dependencies.webRoot, "index.html"),
  );

  // pr9：设置页要把自检结果**内嵌成卡片**而不是跳这个 HTML 页
  //（用户来设置页九成是因为某样东西不工作，把诊断藏在跳转后面方向是反的）。
  // 只加一条 JSON 读取路由，HTML 页原样保留给不开设置页的场景。
  server.get("/api/v1/doctor", async (request) => dependencies.doctor(request.locale));

  server.get("/doctor", async (request, reply) => {
    // 浏览器直接打开的页面不带前端的语言头：?lang= → 已记下的界面语言 → Accept-Language（技术设计 §七）。
    const lang = queryObject(request.query)["lang"];
    const locale = isLocale(lang) ? lang : request.locale;
    const result = await dependencies.doctor(locale);
    return reply
      .header("Cache-Control", "no-store")
      .header(
        "Content-Security-Policy",
        "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'self'; base-uri 'none'; frame-ancestors 'none'",
      )
      .type("text/html; charset=utf-8")
      .send(renderDoctorPage(result, locale));
  });

  server.get("/doctor/client.js", async (_request, reply) =>
    reply
      .header("Cache-Control", "no-store")
      .type("text/javascript; charset=utf-8")
      .send(DOCTOR_PAGE_SCRIPT),
  );

  server.get<{ Params: { "*": string } }>("/*", async (request, reply) => {
    const path = request.params["*"];
    if (path.startsWith("api/")) {
      throw new ApiError(404, "NOT_FOUND", (t) => t.http.apiRouteNotFound);
    }
    return sendWebFile(
      request,
      reply,
      dependencies.webRoot,
      isStaticWebAsset(path) ? path : "index.html",
    );
  });

  server.get<{ Params: { approvalId: string } }>(
    "/api/v1/approvals/:approvalId",
    async (request) => dependencies.approvals.get(request.params.approvalId),
  );

  server.post<{ Params: { approvalId: string } }>(
    "/api/v1/approvals/:approvalId/decision",
    async (request, reply) =>
      idempotent(
        request,
        reply,
        dependencies.idempotency,
        "approvals:decision:" + request.params.approvalId,
        request.body,
        async () => {
          const body = requireObject<DecideApprovalRequest>(request.body);
          if (!(APPROVAL_DECISIONS as readonly string[]).includes(body.decision)) {
            throw validation((t) => t.http.decisionInvalid);
          }
          if (body.optionId !== undefined && typeof body.optionId !== "string") {
            throw validation((t) => t.http.optionIdInvalid);
          }
          return {
            statusCode: 200,
            body: await dependencies.approvals.decide(
              request.params.approvalId,
              body,
            ),
          };
        },
      ),
  );

  server.post<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/interrupt",
    async (request, reply) =>
      idempotent(
        request,
        reply,
        dependencies.idempotency,
        "interrupt:" + request.params.sessionId,
        request.body,
        async () => ({
          statusCode: 202,
          body: await dependencies.interrupts.interrupt(
            request.params.sessionId,
            requireObject<InterruptRequest>(request.body ?? {}),
          ),
        }),
      ),
  );

  server.get<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/events/history",
    async (request, reply) => {
      // 与 SSE 一致，先确认会话存在，确保 404 语义不变。
      dependencies.sessions.get(request.params.sessionId);
      const query = parseHistoryQuery(request.query);
      const page = dependencies.eventStream.history({
        sessionId: request.params.sessionId,
        ...query,
      });
      return sendCompressibleJson(request, reply, page);
    },
  );

  server.get<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/events",
    async (request, reply) => {
      dependencies.sessions.get(request.params.sessionId);
      const after = parseAfter(request.query, request.headers["last-event-id"]);
      const releaseStream = dependencies.activity?.retainStream();
      try {
        await streamEvents(
          request,
          reply,
          dependencies.eventStream,
          request.params.sessionId,
          after,
          dependencies.sseHeartbeatMs ?? 15_000,
        );
      } finally {
        releaseStream?.();
      }
    },
  );

  return server;
}

function registerRequirementsV2Routes(
  server: FastifyInstance,
  dependencies: HttpServerDependencies,
): void {
  const service = dependencies.requirementsV2;
  if (!service) {
    return;
  }
  const workbench = dependencies.myWorkbench;

  server.get("/api/v2/requirements/settings", async () => service.settingsView());

  server.put("/api/v2/requirements/settings", async (request) =>
    service.updateSettings(requireObject<{ baseUrl?: unknown }>(request.body)),
  );

  server.post("/api/v2/auth/register", async (request) =>
    service.register(requireObject(request.body)),
  );

  server.post("/api/v2/auth/login", async (request) =>
    service.login(requireObject(request.body)),
  );

  server.post("/api/v2/auth/logout", async (_request, reply) => {
    service.logout();
    return reply.code(204).send();
  });

  server.post("/api/v2/auth/password", async (request, reply) => {
    void reply.header("Cache-Control", "no-store");
    return service.changePassword(requireObject(request.body));
  });

  server.get("/api/v2/auth/me", async () => service.me());

  server.get("/api/v2/projects", async (request) =>
    service.listProjects(requirementsCursorQuery(request.query, ["includeArchived"])),
  );

  server.post("/api/v2/projects", async (request, reply) =>
    reply.code(201).send(await service.createProject(requireObject(request.body))),
  );

  server.get<{ Params: { projectId: string } }>(
    "/api/v2/projects/:projectId",
    async (request) => service.getProject(request.params.projectId),
  );

  if (workbench) {
    server.get("/api/v2/my/workbench", async (request) => workbench.getWorkbench(request.locale));

    server.get<{ Params: { projectId: string } }>(
      "/api/v2/projects/:projectId/stats",
      async (request) =>
        workbench.getProjectStats(
          request.params.projectId,
          requirementsProjectStatsQuery(request.query),
        ),
    );
  }

  server.patch<{ Params: { projectId: string } }>(
    "/api/v2/projects/:projectId",
    async (request) =>
      service.updateProject(request.params.projectId, requireObject(request.body)),
  );

  server.get<{ Params: { projectId: string } }>(
    "/api/v2/projects/:projectId/requirements",
    async (request) =>
      service.listRequirements(
        request.params.projectId,
        requirementsCursorQuery(request.query, ["status", "search", "assignee", "creator", "priority", "sort"]),
      ),
  );

  server.get<{ Params: { projectId: string; number: string } }>(
    "/api/v2/projects/:projectId/requirements/by-number/:number",
    async (request) =>
      service.getRequirementByNumber(
        request.params.projectId,
        requirementNumberParam(request.params.number),
      ),
  );

  server.get("/api/v2/users", async (request) =>
    service.listUsers(requirementsCursorQuery(request.query, ["q"])),
  );

  // 项目成员（项目成员与角色 4.1，技术设计 4.4）：一比一转发；加人新加入 201、已是成员改角色 200，退出 / 移除 204。
  server.get<{ Params: { projectId: string } }>(
    "/api/v2/projects/:projectId/members",
    async (request) => service.listProjectMembers(request.params.projectId),
  );

  server.post<{ Params: { projectId: string } }>(
    "/api/v2/projects/:projectId/members",
    async (request, reply) => {
      const outcome = await service.addProjectMember(request.params.projectId, requireObject(request.body));
      return reply.code(outcome.created ? 201 : 200).send(outcome.member);
    },
  );

  server.patch<{ Params: { projectId: string; userId: string } }>(
    "/api/v2/projects/:projectId/members/:userId",
    async (request) =>
      service.updateProjectMember(request.params.projectId, request.params.userId, requireObject(request.body)),
  );

  server.delete<{ Params: { projectId: string; userId: string } }>(
    "/api/v2/projects/:projectId/members/:userId",
    async (request, reply) => {
      await service.removeProjectMember(request.params.projectId, request.params.userId);
      return reply.code(204).send();
    },
  );

  server.post<{ Params: { projectId: string } }>(
    "/api/v2/projects/:projectId/requirements",
    async (request, reply) =>
      reply
        .code(201)
        .send(
          await service.createRequirement(
            request.params.projectId,
            requireObject(request.body),
          ),
        ),
  );

  server.get<{ Params: { requirementId: string } }>(
    "/api/v2/requirements/:requirementId",
    async (request) => service.getRequirement(request.params.requirementId),
  );

  server.patch<{ Params: { requirementId: string } }>(
    "/api/v2/requirements/:requirementId",
    async (request) =>
      service.updateRequirement(
        request.params.requirementId,
        requireObject(request.body),
      ),
  );

  server.put<{ Params: { requirementId: string } }>(
    "/api/v2/requirements/:requirementId/read",
    async (request, reply) => {
      const body = request.body;
      const upTo =
        body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>)["upTo"] : undefined;
      if (upTo !== undefined && typeof upTo !== "string") throw validation((t) => t.http.upToInvalid);
      await service.markRequirementRead(request.params.requirementId, upTo === undefined ? {} : { upTo });
      return reply.status(204).send();
    },
  );

  server.get<{ Params: { requirementId: string } }>(
    "/api/v2/requirements/:requirementId/comments",
    async (request) =>
      service.listComments(
        request.params.requirementId,
        requirementsCursorQuery(request.query, []),
      ),
  );

  server.get<{ Params: { requirementId: string } }>(
    "/api/v2/requirements/:requirementId/activity",
    async (request) =>
      service.listRequirementActivity(
        request.params.requirementId,
        requirementsCursorQuery(request.query, []),
      ),
  );

  server.post<{ Params: { requirementId: string } }>(
    "/api/v2/requirements/:requirementId/comments",
    async (request, reply) =>
      reply
        .code(201)
        .send(
          await service.createComment(
            request.params.requirementId,
            requireObject(request.body),
          ),
        ),
  );

  server.get("/api/v2/audit", async (request) =>
    service.listAudit(requirementsAuditQuery(request.query)),
  );

  server.get<{ Params: { requirementId: string } }>(
    "/api/v2/requirements/:requirementId/attachments",
    async (request) => service.listAttachments(request.params.requirementId),
  );

  server.get<{ Params: { requirementId: string } }>(
    "/api/v2/requirements/:requirementId/artifact-versions",
    async (request) => service.listArtifactVersions(request.params.requirementId),
  );

  server.get<{ Params: { versionId: string } }>(
    "/api/v2/artifact-versions/:versionId",
    async (request) => service.getArtifactVersion(request.params.versionId),
  );

  server.get<{
    Params: { versionId: string; fileId: string };
    Querystring: { disposition?: unknown };
  }>(
    "/api/v2/artifact-versions/:versionId/files/:fileId/content",
    async (request, reply) => {
      const abort = new AbortController();
      reply.raw.once("close", () => abort.abort());
      const response = await service.downloadArtifactVersionFile(
        request.params.versionId,
        request.params.fileId,
        abort.signal,
      );
      return sendRemoteFile(reply, response, {
        missingBodyMessage: (t) => t.http.remoteArtifactFileBodyMissing,
        inline: request.query.disposition === "inline",
      });
    },
  );

  // 评论文件（需求附件评论文件与优先级 4.2）：上传流式转发、状态码原样交回；下载透传 Range 与内联（同房间文件）。
  server.post<{ Params: { requirementId: string }; Body: Readable }>(
    "/api/v2/requirements/:requirementId/comment-files",
    async (request, reply) => {
      const contentType = headerValue(request.headers["content-type"]);
      if (!contentType?.toLowerCase().startsWith("multipart/form-data;")) {
        if (request.body instanceof Readable) request.body.resume();
        throw validation((t) => t.http.uploadMustBeMultipart);
      }
      if (!(request.body instanceof Readable)) {
        throw validation((t) => t.http.uploadStreamInvalid);
      }
      const headers: Record<string, string> = {};
      for (const name of UPLOAD_FORWARD_HEADERS) {
        const value = headerValue(request.headers[name]);
        if (value !== undefined) headers[name] = value;
      }
      const abort = new AbortController();
      request.raw.once("aborted", () => abort.abort());
      reply.raw.once("close", () => abort.abort());
      const result = await service.uploadCommentFile({
        requirementId: request.params.requirementId,
        body: request.body,
        contentType,
        headers,
        signal: abort.signal,
      });
      return reply.code(result.status).send(result.body);
    },
  );

  server.get<{ Params: { fileId: string }; Querystring: { disposition?: unknown } }>(
    "/api/v2/comment-files/:fileId/content",
    async (request, reply) => {
      const abort = new AbortController();
      reply.raw.once("close", () => abort.abort());
      const disposition = request.query.disposition;
      const range = headerValue(request.headers["range"]);
      const ifRange = headerValue(request.headers["if-range"]);
      const ifNoneMatch = headerValue(request.headers["if-none-match"]);
      const response = await service.downloadCommentFile(request.params.fileId, {
        ...(range === undefined ? {} : { range }),
        ...(ifRange === undefined ? {} : { ifRange }),
        ...(ifNoneMatch === undefined ? {} : { ifNoneMatch }),
        ...(disposition === "inline" || disposition === "attachment" ? { disposition } : {}),
        signal: abort.signal,
      });
      reply.code(response.status);
      for (const name of FILE_RESPONSE_HEADERS) {
        const value = response.headers.get(name);
        if (value !== null) reply.header(name, value);
      }
      // 远程内容在本机源下打开：不嗅探类型，脚本一律不跑。
      reply.header("X-Content-Type-Options", "nosniff");
      reply.header("Content-Security-Policy", "sandbox");
      reply.header("Cache-Control", response.headers.get("cache-control") ?? "private, no-cache");
      if (!response.body || response.status === 304) {
        await response.body?.cancel().catch(() => undefined);
        return reply.send();
      }
      return reply.send(Readable.fromWeb(response.body as NodeWebReadableStream<Uint8Array>));
    },
  );

  server.get<{ Params: { fileId: string } }>(
    "/api/v2/comment-files/:fileId",
    async (request) => service.getCommentFile(request.params.fileId),
  );

  server.post<{ Params: { fileId: string } }>(
    "/api/v2/comment-files/:fileId/save-as-attachment",
    async (request, reply) => reply.code(201).send(await service.saveCommentFileAsAttachment(request.params.fileId)),
  );

  server.post<{ Params: { requirementId: string }; Body: Readable }>(
    "/api/v2/requirements/:requirementId/attachments",
    async (request, reply) => {
      const contentType = headerValue(request.headers["content-type"]);
      if (!contentType?.toLowerCase().startsWith("multipart/form-data;")) {
        throw validation((t) => t.http.uploadMustBeMultipart);
      }
      if (!(request.body instanceof Readable)) {
        throw validation((t) => t.http.uploadStreamInvalid);
      }
      let idempotencyKey: string;
      try {
        idempotencyKey = requiredUuidHeader(
          "Idempotency-Key",
          request.headers["idempotency-key"],
        );
      } catch (error) {
        request.body.resume();
        throw error;
      }
      const abort = new AbortController();
      request.raw.once("aborted", () => abort.abort());
      reply.raw.once("close", () => abort.abort());
      const mutation = await service.uploadAttachment({
        requirementId: request.params.requirementId,
        body: request.body,
        contentType,
        ...optionalHeader("contentLength", request.headers["content-length"]),
        ...optionalHeader("attachmentSize", request.headers["x-attachment-size"]),
        idempotencyKey,
        signal: abort.signal,
      });
      return reply.code(201).send(mutation);
    },
  );

  server.get<{
    Params: { attachmentId: string };
    Querystring: { disposition?: unknown };
  }>(
    "/api/v2/attachments/:attachmentId/content",
    async (request, reply) => {
      const abort = new AbortController();
      reply.raw.once("close", () => abort.abort());
      const response = await service.downloadAttachment(
        request.params.attachmentId,
        abort.signal,
      );
      return sendRemoteFile(reply, response, {
        missingBodyMessage: (t) => t.http.remoteAttachmentBodyMissing,
        inline: request.query.disposition === "inline",
      });
    },
  );

  server.delete<{ Params: { attachmentId: string } }>(
    "/api/v2/attachments/:attachmentId/content",
    async (request, reply) => {
      return reply.send(
        await service.deleteAttachment({
          attachmentId: request.params.attachmentId,
        }),
      );
    },
  );

  // 没有 RemoteEventsHub 时（旧测试工厂）退回逐连接转发上游。
  if (!dependencies.remoteEvents) server.get("/api/v2/events", async (_request, reply) => {
    const abort = new AbortController();
    const releaseStream = dependencies.activity?.retainStream();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      releaseStream?.();
    };
    reply.raw.once("close", () => abort.abort());
    try {
      const response = await service.openEvents(abort.signal);
      if (!response.body) {
        throw new ApiError(503, "DEPENDENCY_UNAVAILABLE", (t) => t.http.remoteEventsBodyMissing);
      }
      const stream = Readable.fromWeb(
        response.body as NodeWebReadableStream<Uint8Array>,
      );
      stream.once("close", release);
      stream.once("error", release);
      reply.headers({
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      return reply.send(stream);
    } catch (error) {
      release();
      throw error;
    }
  });

  registerProjectMappingRoutes(server, dependencies);

  server.put<{ Params: { projectId: string } }>(
    "/api/v2/projects/:projectId/workspace-mapping",
    async (request) =>
      service.saveMapping(request.params.projectId, requireObject(request.body)),
  );

  server.delete<{ Params: { projectId: string } }>(
    "/api/v2/projects/:projectId/workspace-mapping",
    async (request, reply) => {
      await service.removeMapping(request.params.projectId);
      return reply.code(204).send();
    },
  );

  // 你在需求下开的新会话：这条需求的「已完成」取消（会话列表标记与备注卡片 4.7）。
  server.post<{ Params: { requirementId: string } }>(
    "/api/v2/requirements/:requirementId/sessions",
    async (request, reply) => {
      const session = await service.createRequirementSession(request.params.requirementId, request.locale, sessionStartOptions(request.body));
      afterUserActivity(dependencies.sessionMarks, (marks) => marks.afterUserStartedSession(session.id));
      return reply.code(201).send(session);
    },
  );

  // 交给另一个 Agent 接着做（多 Agent 协作 S7，需求 4.2）。
  server.post<{ Params: { sessionId: string } }>(
    "/api/v2/sessions/:sessionId/continue",
    async (request, reply) => {
      const session = await service.continueSession(request.params.sessionId, request.locale, sessionStartOptions(request.body));
      afterUserActivity(dependencies.sessionMarks, (marks) => marks.afterUserStartedSession(session.id));
      return reply.code(201).send(session);
    },
  );

  server.get<{ Params: { projectId: string } }>(
    "/api/v2/projects/:projectId/sessions",
    async (request) => ({
      items: await service.listProjectSessions(request.params.projectId),
    }),
  );

  // 从 Lark 的一行开会话（需求看板接入 Lark X4，需求 4.5）：开工选项同需求会话；换表后旧表的行另带 baseToken / tableId。
  // 没登录 Lark 也能开（R27）。
  server.post<{ Params: { projectId: string; recordId: string } }>(
    "/api/v2/projects/:projectId/lark/records/:recordId/sessions",
    async (request, reply) => {
      const body = requireObject<Record<string, unknown>>(request.body === undefined || request.body === null ? {} : request.body);
      const { baseToken, tableId, ...start } = body;
      if ((baseToken !== undefined && typeof baseToken !== "string") || (tableId !== undefined && typeof tableId !== "string")) {
        throw validation((t) => t.lark.board.tableIdInvalid);
      }
      const session = await service.createLarkRecordSession(request.params.projectId, request.params.recordId, request.locale, sessionStartOptions(start), {
        ...(typeof baseToken === "string" && baseToken !== "" ? { baseToken } : {}),
        ...(typeof tableId === "string" && tableId !== "" ? { tableId } : {}),
      });
      afterUserActivity(dependencies.sessionMarks, (marks) => marks.afterUserStartedSession(session.id));
      return reply.code(201).send(session);
    },
  );

  // 在 Lark 的一行下建讨论（需求看板接入 Lark X5，需求 4.7）：先建立或合并外部条目（第一次在这一行下建讨论时建锚点，R7），
  // 再在云端建讨论。名字由前端按界面语言给（缺省「<标题> 讨论」）；初始成员 = 创建人 + memberIds。没登录 Lark 也能建。
  server.post<{ Params: { projectId: string; recordId: string } }>(
    "/api/v2/projects/:projectId/lark/records/:recordId/rooms",
    async (request, reply) => {
      const body = requireObject<Record<string, unknown>>(request.body === undefined || request.body === null ? {} : request.body);
      const { baseToken, tableId, name, memberIds } = body;
      if ((baseToken !== undefined && typeof baseToken !== "string") || (tableId !== undefined && typeof tableId !== "string")) {
        throw validation((t) => t.lark.board.tableIdInvalid);
      }
      if (name !== undefined && typeof name !== "string") throw validation((t) => t.http.mustBeNonEmptyString("name"));
      if (memberIds !== undefined && (!Array.isArray(memberIds) || memberIds.some((value) => typeof value !== "string"))) {
        throw validation((t) => t.http.mustBeNonEmptyString("memberIds"));
      }
      return reply.code(201).send(
        await service.createLarkRecordRoom(
          request.params.projectId,
          request.params.recordId,
          {
            ...(typeof name === "string" && name.trim() !== "" ? { name: name.trim() } : {}),
            ...(Array.isArray(memberIds) && memberIds.length > 0 ? { memberIds: memberIds as string[] } : {}),
          },
          {
            ...(typeof baseToken === "string" && baseToken !== "" ? { baseToken } : {}),
            ...(typeof tableId === "string" && tableId !== "" ? { tableId } : {}),
          },
        ),
      );
    },
  );

  server.post<{ Params: { projectId: string } }>(
    "/api/v2/projects/:projectId/sessions",
    async (request, reply) => {
      return reply
        .code(201)
        .send(await service.createProjectSession(request.params.projectId, request.locale, sessionStartOptions(request.body)));
    },
  );
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function optionalHeader<TKey extends "contentLength" | "attachmentSize">(
  key: TKey,
  value: string | string[] | undefined,
): Partial<Record<TKey, string>> {
  const rendered = headerValue(value);
  return rendered === undefined ? {} : { [key]: rendered } as Record<TKey, string>;
}

function requiredUuidHeader(
  name: string,
  value: string | string[] | undefined,
): string {
  const rendered = headerValue(value);
  if (
    rendered === undefined ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(rendered)
  ) {
    throw validation((t) => t.http.mustBeUuid(name));
  }
  return rendered.toLowerCase();
}

/**
 * 转发远端附件 / 产物文件。默认按下载（octet-stream + attachment）；`inline` 时仅当
 * 文件是白名单内的安全类型（扩展名与文件头嗅探一致）才内联，否则同样按下载，不报错。
 */
async function sendRemoteFile(
  reply: FastifyReply,
  response: Response,
  options: { missingBodyMessage: ErrorText; inline: boolean },
): Promise<FastifyReply> {
  if (!response.body) {
    throw new ApiError(503, "DEPENDENCY_UNAVAILABLE", options.missingBodyMessage);
  }
  const body = response.body as NodeWebReadableStream<Uint8Array>;
  const remoteDisposition = response.headers.get("content-disposition");
  const preview = options.inline ? await prepareInlinePreview(body, remoteDisposition) : null;
  copyRemoteHeader(response, reply, "content-length");
  copyRemoteHeader(response, reply, "x-attachment-sha256");
  reply.headers(
    preview?.headers ?? {
      "Cache-Control": "no-store",
      "Content-Type": "application/octet-stream",
      "Content-Disposition":
        remoteDisposition !== null && /^attachment(?:;|$)/iu.test(remoteDisposition)
          ? remoteDisposition
          : "attachment",
      "X-Content-Type-Options": "nosniff",
    },
  );
  return reply.send(preview?.stream ?? Readable.fromWeb(body));
}

function copyRemoteHeader(
  response: Response,
  reply: FastifyReply,
  name: "content-length" | "x-attachment-sha256",
): void {
  const value = response.headers.get(name);
  if (value !== null) reply.header(name, value);
}

function requirementsCursorQuery(
  value: unknown,
  allowedExtra: readonly string[],
): Record<string, string | undefined> {
  const query = queryObject(value);
  const allowed = new Set(["cursor", "limit", ...allowedExtra]);
  for (const key of Object.keys(query)) {
    if (!allowed.has(key)) {
      throw validation((t) => t.http.unsupportedQueryParam(key));
    }
  }
  const limit = query["limit"];
  if (limit !== undefined) {
    const number = Number(limit);
    if (!Number.isSafeInteger(number) || number < 1 || number > 100) {
      throw validation((t) => t.http.limitRange(100));
    }
  }
  return query;
}

function requirementNumberParam(value: string): number {
  const number = Number(value);
  if (!/^[1-9][0-9]{0,8}$/u.test(value) || !Number.isSafeInteger(number)) {
    throw validation((t) => t.http.requirementNumberInvalid);
  }
  return number;
}

function requirementsAuditQuery(value: unknown): ListAuditQuery {
  const query = requirementsCursorQuery(value, ["resourceType", "resourceId", "projectId"]);
  const resourceType = query["resourceType"];
  if (resourceType !== undefined && !isAuditResourceType(resourceType)) {
    throw validation((t) => t.http.resourceTypeInvalid);
  }
  return {
    ...(query["cursor"] === undefined ? {} : { cursor: query["cursor"] }),
    ...(query["limit"] === undefined ? {} : { limit: Number(query["limit"]) }),
    ...(resourceType === undefined ? {} : { resourceType }),
    ...(query["resourceId"] === undefined ? {} : { resourceId: query["resourceId"] }),
    ...(query["projectId"] === undefined ? {} : { projectId: query["projectId"] }),
  };
}

function requirementsProjectStatsQuery(value: unknown): ProjectStatsQuery {
  const query = queryObject(value);
  for (const key of Object.keys(query)) {
    // staleDays 是旧版页面带的（停滞已改为按各状态节奏）：升级后仍开着的旧页面不至于整块统计失败，忽略即可。
    if (key !== "window" && key !== "tz" && key !== "staleDays") {
      throw validation((t) => t.http.unsupportedQueryParam(key));
    }
  }
  const window = query["window"];
  if (window !== "7d" && window !== "30d") {
    throw validation((t) => t.http.statsWindowInvalid);
  }
  const tz = query["tz"];
  if (!tz || tz.trim() === "") {
    throw validation((t) => t.http.timeZoneRequired);
  }
  return { window, tz };
}

function isAuditResourceType(value: string): value is AuditResourceType {
  return (AUDIT_RESOURCE_TYPES as readonly string[]).includes(value);
}

async function streamWorkspaceChanges(
  request: FastifyRequest,
  reply: FastifyReply,
  watcher: WorkspaceWatcher,
  projectId: string,
  rootPath: string,
): Promise<void> {
  reply.hijack();
  reply.raw.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
  });
  const abort = new AbortController();
  request.raw.once("close", () => abort.abort());
  reply.raw.once("close", () => abort.abort());
  const unsubscribe = watcher.subscribe(projectId, rootPath, (notice) => {
    if (!reply.raw.destroyed) {
      reply.raw.write(formatWorkspaceNotice(notice));
    }
  });
  const heartbeat = setInterval(() => {
    if (!reply.raw.destroyed) {
      reply.raw.write(formatSseHeartbeat());
    }
  }, 15_000);
  heartbeat.unref();
  await new Promise<void>((resolveWait) => {
    abort.signal.addEventListener("abort", () => resolveWait(), { once: true });
  });
  clearInterval(heartbeat);
  unsubscribe();
  if (!reply.raw.destroyed) {
    reply.raw.end();
  }
}

function formatWorkspaceNotice(notice: WorkspaceChangeNotice): string {
  return (
    "event: workspace.changed\n" +
    "data: " +
    JSON.stringify(notice) +
    "\n\n"
  );
}

/** 要口令的路由：`/api/*`（口令状态除外）与 `/doctor` 页面。按路由表里的写法判断，没匹配到路由（404）的不算。 */
function requiresLocalAuth(request: FastifyRequest): boolean {
  const route = request.routeOptions.url;
  if (route === undefined) return false;
  if (route === LOCAL_AUTH_STATUS_PATH) return false;
  return route.startsWith("/api/") || route === "/doctor";
}

/** 请求的端口（会话 Cookie 按端口区分）：取 Host 请求头（已由 LoopbackGuard 核过是本机地址）。 */
function requestPort(request: FastifyRequest): string {
  try {
    return new URL("http://" + (request.headers.host ?? "")).port || "80";
  } catch {
    return "80";
  }
}

/**
 * 口令与设备配对入口（ADR-0026 + 远程访问）：
 * - `POST /api/v1/local-auth/launch-codes`：仅本机，只认脚本口令，发一次性启动码（远程 404）；
 * - `GET /auth/launch?code=&next=`：仅本机，启动码换会话 Cookie 并跳回 next（远程 404）；
 * - `GET /api/v1/local-auth/status`：不要口令，本机按本机口令判定，远程按已配对设备凭据判定；
 * - `GET /auth/pair?code=`：仅远程，不消耗配对码，返回极简确认页（防链接预览抢先消费；本机 404）；
 * - `POST /auth/pair`：仅远程，表单提交兑换设备凭据 Cookie 并 303 到 `/`（本机 404）；
 * - `POST /auth/key`：仅远程，表单提交校验访问密钥，对则建设备发 Cookie 并 303 到 `/`，错 / 限速 303 到 `/?keyError=1` / `locked`（本机 404）。
 */
function registerLocalAuthRoutes(
  server: FastifyInstance,
  localAuth: LocalAuth | undefined,
  remoteDevices: RemoteDeviceService | undefined,
  remoteAccessKey: RemoteAccessKeyService | undefined,
): void {
  if (localAuth !== undefined) {
    server.post(LOCAL_AUTH_LAUNCH_CODES_PATH, async (request, reply) => {
      if (!localAuth.hasKey(request.headers.authorization)) {
        throw new ApiError(401, "LOCAL_AUTH_REQUIRED", (t) => t.http.localAuthKeyRequired);
      }
      const body: LocalAuthLaunchCodeResponse = localAuth.mintLaunchCode();
      return reply.header("Cache-Control", "no-store").send(body);
    });
    server.get(LOCAL_AUTH_LAUNCH_PATH, async (request, reply) => {
      const query = queryObject(request.query);
      const code = typeof query["code"] === "string" ? query["code"] : "";
      // 先校验再规范化（非 ASCII 的路径直接放进 Location 会让响应出错）；不合规的跳回首页。
      const next = normalizeLocalAuthNextPath(typeof query["next"] === "string" ? query["next"] : undefined);
      const token = code === "" ? null : localAuth.exchange(code);
      if (token !== null) reply.header("Set-Cookie", localAuthSetCookie(requestPort(request), token));
      return reply
        .header("Cache-Control", "no-store")
        .header("Referrer-Policy", "no-referrer")
        .redirect(next, 302);
    });
  }
  server.get(LOCAL_AUTH_STATUS_PATH, async (request, reply) => {
    const authenticated = request.remote
      ? request.remoteDevice !== null
      : localAuth === undefined
        ? true
        : localAuth.verify(request.headers, requestPort(request));
    const body: LocalAuthStatusResponse = { authenticated };
    return reply.header("Cache-Control", "no-store").send(body);
  });
  if (remoteDevices !== undefined) {
    server.get(REMOTE_PAIR_PATH, async (request, reply) => {
      if (!request.remote) {
        throw new ApiError(404, "NOT_FOUND", (t) => t.http.apiRouteNotFound);
      }
      const query = queryObject(request.query);
      const code = typeof query["code"] === "string" ? query["code"] : "";
      let html: string;
      if (remoteDevices.peekPairingCode(code) === "valid") {
        const userAgent = headerString(request.headers["user-agent"]);
        const defaultDeviceName = deviceNameFromUserAgent(userAgent, request.locale);
        html = renderRemotePairPage({
          code,
          defaultDeviceName,
          locale: request.locale,
        });
      } else {
        html = renderRemotePairInvalidPage({ locale: request.locale });
      }
      return reply
        .type("text/html; charset=utf-8")
        .header("Cache-Control", "no-store")
        // 不能用 no-referrer：那样浏览器提交表单时 Origin 会是 "null"，过不了守卫。same-origin 只对本站带来源，链接不会外泄。
        .header("Referrer-Policy", "same-origin")
        .header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'")
        .send(html);
    });
    // urlencoded 解析只封装在 POST /auth/pair 与 POST /auth/key 表单路由作用域里，其余路由收到 urlencoded 仍是 415。
    server.register(async (scope) => {
      scope.addContentTypeParser(
        "application/x-www-form-urlencoded",
        { parseAs: "string", bodyLimit: 8 * 1024 },
        (_request, body, done) => {
          const text = typeof body === "string" ? body : body.toString("utf8");
          done(null, Object.fromEntries(new URLSearchParams(text)));
        },
      );
      scope.post(REMOTE_PAIR_PATH, async (request, reply) => {
        if (!request.remote) {
          throw new ApiError(404, "NOT_FOUND", (t) => t.http.apiRouteNotFound);
        }
        const body =
          request.body !== null && typeof request.body === "object" && !Array.isArray(request.body)
            ? (request.body as Record<string, unknown>)
            : {};
        const code = typeof body["code"] === "string" ? body["code"] : "";
        const customName = typeof body["name"] === "string" ? body["name"] : undefined;
        const userAgent = headerString(request.headers["user-agent"]);
        const paired =
          code === "" ? null : remoteDevices.exchange(code, userAgent, request.locale, customName);
        if (paired !== null) {
          reply.header("Set-Cookie", remoteDeviceSetCookie(paired.token));
        }
        return reply
          .header("Cache-Control", "no-store")
          .header("Referrer-Policy", "no-referrer")
          .redirect("/", 303);
      });
      if (remoteAccessKey !== undefined) {
        scope.post(REMOTE_KEY_LOGIN_PATH, async (request, reply) => {
          if (!request.remote) {
            throw new ApiError(404, "NOT_FOUND", (t) => t.http.apiRouteNotFound);
          }
          const body =
            request.body !== null && typeof request.body === "object" && !Array.isArray(request.body)
              ? (request.body as Record<string, unknown>)
              : {};
          const password = typeof body["password"] === "string" ? body["password"] : "";
          const customName = typeof body["name"] === "string" ? body["name"] : undefined;
          const attempt = remoteAccessKey.verifyAttempt(password, remoteLoginSource(request));
          if (attempt.outcome === "locked") {
            return reply
              .header("Cache-Control", "no-store")
              .header("Referrer-Policy", "no-referrer")
              .redirect("/?keyError=locked", 303);
          }
          if (attempt.outcome === "invalid") {
            if (attempt.justPaused) {
              remoteDevices.recordActivity({ id: "system", name: "SuDuo" }, "key_login_paused", null);
            }
            return reply
              .header("Cache-Control", "no-store")
              .header("Referrer-Policy", "no-referrer")
              .redirect("/?keyError=1", 303);
          }
          const userAgent = headerString(request.headers["user-agent"]);
          const paired = remoteDevices.loginWithKey(userAgent, request.locale, customName);
          reply.header("Set-Cookie", remoteDeviceSetCookie(paired.token));
          return reply
            .header("Cache-Control", "no-store")
            .header("Referrer-Policy", "no-referrer")
            .redirect("/", 303);
        });
      }
    });
  }
}

function authenticateRemoteDevice(
  request: FastifyRequest,
  reply: FastifyReply,
  remoteDevices: RemoteDeviceService | undefined,
): RemoteDeviceIdentity | null {
  if (remoteDevices === undefined) {
    return null;
  }
  for (const token of cookieValues(request.headers.cookie, REMOTE_DEVICE_COOKIE)) {
    const verified = remoteDevices.verify(token);
    if (verified !== null) {
      if (verified.renewCookie) {
        // 用 reply.raw.setHeader 而不是 reply.header：SSE 路由 hijack 后直接 writeHead 会合并 raw 上的头，普通响应也照样带上。
        const nextCookie = remoteDeviceSetCookie(token);
        const existing = reply.raw.getHeader("Set-Cookie");
        if (existing === undefined) {
          reply.raw.setHeader("Set-Cookie", nextCookie);
        } else if (Array.isArray(existing)) {
          reply.raw.setHeader("Set-Cookie", [...existing.map(String), nextCookie]);
        } else {
          reply.raw.setHeader("Set-Cookie", [String(existing), nextCookie]);
        }
        remoteDevices.markCookieIssued(verified.id);
      }
      return {
        id: verified.id,
        name: verified.name,
        pairedAt: verified.pairedAt,
        pairedBy: verified.pairedBy,
        lastUsedAt: verified.lastUsedAt,
        cookieIssuedAt: verified.cookieIssuedAt,
      };
    }
  }
  return null;
}

function requestPath(url: string): string {
  const queryIndex = url.indexOf("?");
  return queryIndex < 0 ? url : url.slice(0, queryIndex);
}

function matchRemoteAdminAction(
  method: string,
  route: string | undefined,
  body: unknown,
): { action: RemoteAccessAction; detail: string | null } | null {
  if (method === "PUT" && route === "/api/v1/remote-access/enabled") {
    const obj = body !== null && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
    return {
      action: obj?.["enabled"] === true ? "enable" : "disable",
      detail: null,
    };
  }
  if (method === "POST" && route === "/api/v1/remote-access/cloudflare/login") {
    return { action: "login", detail: null };
  }
  if (method === "POST" && route === "/api/v1/remote-access/tunnel") {
    const obj = body !== null && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
    const hostname = obj?.["hostname"];
    return {
      action: "create_tunnel",
      detail: typeof hostname === "string" && hostname.trim() !== "" ? hostname.trim() : null,
    };
  }
  if (method === "DELETE" && route === "/api/v1/remote-access/cloudflare") {
    return { action: "unbind", detail: null };
  }
  if (method === "PUT" && route === "/api/v1/remote-access/cloudflared") {
    return { action: "set_cloudflared_path", detail: null };
  }
  if (method === "POST" && route === "/api/v1/remote-access/cloudflared/install") {
    return { action: "install_cloudflared", detail: null };
  }
  if (method === "POST" && route === REMOTE_ACCESS_KEY_PATH) {
    const obj = body !== null && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
    const action = obj?.["action"];
    if (action === "regenerate") return { action: "key_regenerate", detail: null };
    if (action === "set") return { action: "key_set", detail: null };
    if (action === "enable") return { action: "key_enable", detail: null };
    if (action === "disable") return { action: "key_disable", detail: null };
    if (action === "unpause") return { action: "key_unpause", detail: null };
  }
  return null;
}

/** 密钥登录限速的来源标识：经 Cloudflare 隧道取 cf-connecting-ip，没有时退回 socket remoteAddress。 */
function remoteLoginSource(request: FastifyRequest): string {
  const cfIp = headerString(request.headers["cf-connecting-ip"]);
  if (cfIp !== undefined && cfIp.trim() !== "") {
    return cfIp.trim();
  }
  return request.socket.remoteAddress ?? request.ip ?? "unknown";
}

/**
 * Fastify 请求日志里的地址去掉启动码（ADR-0026 R3：一次性、60 秒，用过即废，也不留在日志里）。
 * 其余字段同 Fastify 默认的请求序列化（不记请求头，Cookie 与口令本来就不进日志）。
 */
function withRedactedRequests(
  logger: boolean | { level?: string; stream: { write(line: string): void } },
): boolean | Record<string, unknown> {
  if (logger === false) return false;
  return {
    ...(logger === true ? {} : logger),
    serializers: {
      req: (request: FastifyRequest) => ({
        method: request.method,
        url: request.url.replace(/([?&](?:code|password|key)=)[^&#]*/gi, "$1<redacted>"),
        host: request.headers.host,
        remoteAddress: request.ip,
        remotePort: request.socket?.remotePort,
      }),
    },
  };
}

/** 放行静态前端产物与主屏幕清单 / 图标 / Service Worker（匿名可读，其余路径回 index.html）。 */
function isStaticWebAsset(path: string): boolean {
  return (
    path.startsWith("assets/") ||
    path.startsWith("icons/") ||
    path === "favicon.svg" ||
    path === "manifest.webmanifest" ||
    path === "sw.js" ||
    path === "apple-touch-icon.png"
  );
}

/**
 * 构建产物里带内容哈希的文件（vite：`名字-8 位哈希.扩展名`）：内容变了名字就变，浏览器可以一直缓存。
 * 哈希段要求含大写字母或数字，免得把 `theme-init.js` 这类普通名字当成带哈希的。
 * 往 `web/public/assets/` 放不带哈希的文件时，名字别取成「连字符 + 8 位含数字或大写」的样子，否则会被长期缓存。
 */
const HASHED_WEB_ASSET = /^assets\/.+-(?=[a-z_-]*[A-Z0-9])[A-Za-z0-9_-]{8}\.[a-z0-9]+$/u;
/** 压缩后明显变小的文本类产物；图片、字体本身已经压过。 */
const COMPRESSIBLE_WEB_EXTENSIONS = new Set([".html", ".js", ".mjs", ".css", ".svg", ".webmanifest"]);
/**
 * 带哈希的产物压缩一次就记下，不用每次请求重压几兆的脚本。连同大小与修改时间一起记：
 * 构建正在写文件时读到的半截内容，文件写完后不会被继续沿用。
 */
const compressedWebAssets = new Map<string, { size: number; mtimeMs: number; body: Buffer }>();

function acceptsGzip(request: FastifyRequest): boolean {
  return /(^|,)\s*gzip\s*(;|,|$)/iu.test(String(request.headers["accept-encoding"] ?? ""));
}

async function readWebFile(
  absolutePath: string,
  gzip: boolean,
  remember: boolean,
): Promise<{ body: Buffer; gzip: boolean }> {
  if (!gzip) {
    return { body: await readFile(absolutePath), gzip: false };
  }
  const info = remember ? await stat(absolutePath) : null;
  if (info !== null) {
    const remembered = compressedWebAssets.get(absolutePath);
    if (remembered !== undefined && remembered.size === info.size && remembered.mtimeMs === info.mtimeMs) {
      return { body: remembered.body, gzip: true };
    }
  }
  const content = await readFile(absolutePath);
  if (content.byteLength < COMPRESS_MIN_BYTES) {
    return { body: content, gzip: false };
  }
  const body = await gzipAsync(content, { level: 6 });
  // 读的途中文件又变了（大小对不上）就不记，下次重读。
  if (info !== null && info.size === content.byteLength) {
    compressedWebAssets.set(absolutePath, { size: info.size, mtimeMs: info.mtimeMs, body });
  }
  return { body, gzip: true };
}

/**
 * 发前端静态文件。手机经隧道打开时，这些文件是每次冷启动都要拿的：
 * - 带内容哈希的产物让浏览器长期缓存（`private`：只进这台设备的浏览器缓存，不进中间的共享缓存）；
 *   其余（index.html、sw.js、清单等）每次都重新取，升级后马上生效。
 * - 文本类产物在请求方接受时用 gzip（主脚本 3.5 MB → 约 1 MB）。
 *
 * 缓存头在读到文件之后才设：文件不存在时的 404 若带着长期缓存头，浏览器可能把「没有这个文件」记上一年。
 */
async function sendWebFile(
  request: FastifyRequest,
  reply: FastifyReply,
  webRoot: string,
  relativePath: string,
) {
  if (relativePath.includes("..") || relativePath.includes("\0")) {
    throw new ApiError(404, "NOT_FOUND", (t) => t.http.staticFileNotFound);
  }
  const absolutePath = resolve(webRoot, relativePath);
  const hashed = HASHED_WEB_ASSET.test(relativePath);
  const compressible = COMPRESSIBLE_WEB_EXTENSIONS.has(extname(relativePath));
  let file: { body: Buffer; gzip: boolean };
  try {
    file = await readWebFile(absolutePath, compressible && acceptsGzip(request), hashed);
  } catch (error) {
    throw new ApiError(404, "NOT_FOUND", (t) => t.http.webBuildMissing, undefined, {
      cause: error,
    });
  }
  reply
    .header(
      "Content-Security-Policy",
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; script-src 'self'",
    )
    .header("Cache-Control", hashed ? "private, max-age=31536000, immutable" : "no-cache")
    .type(staticMediaType(relativePath));
  if (compressible) reply.header("Vary", "Accept-Encoding");
  if (file.gzip) reply.header("Content-Encoding", "gzip");
  return reply.send(file.body);
}

function staticMediaType(path: string): string {
  return (
    {
      ".html": "text/html; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".svg": "image/svg+xml",
      ".png": "image/png",
      ".webmanifest": "application/manifest+json",
      ".woff2": "font/woff2",
      ".woff": "font/woff",
    } as Record<string, string>
  )[extname(path)] ?? "application/octet-stream";
}

async function idempotent(
  request: FastifyRequest,
  reply: FastifyReply,
  service: IdempotencyService,
  scope: string,
  requestValue: unknown,
  operation: () => Promise<OperationResult>,
  knownKey?: string,
) {
  const key = knownKey ?? requireIdempotencyKey(request);
  const begin = service.begin(scope, key, jsonValue(requestValue));
  if (begin.kind === "replay") {
    if (begin.response.statusCode === 204) {
      return reply.code(204).send();
    }
    return reply.code(begin.response.statusCode).send(begin.response.body);
  }
  try {
    const result = await operation();
    service.complete(
      scope,
      key,
      result.statusCode,
      jsonValue(result.body),
      result.resourceType ?? null,
      result.resourceId ?? null,
    );
    if (result.statusCode === 204) {
      return reply.code(204).send();
    }
    return reply.code(result.statusCode).send(result.body);
  } catch (error) {
    if (error instanceof IndeterminateOperationError) {
      service.indeterminate(scope, key);
      throw new ApiError(
        409,
        "IDEMPOTENCY_INDETERMINATE",
        error.text,
        { scope },
        { cause: error },
      );
    }
    if (error instanceof ApiError) {
      service.fail(
        scope,
        key,
        error.statusCode,
        // 重放时原样返回这一份：同一个幂等键是同一个界面的重试，语言不会变。
        jsonValue(errorResponse(error, request.id, request.locale)),
      );
    }
    throw error;
  }
}

async function streamEvents(
  request: FastifyRequest,
  reply: FastifyReply,
  eventStream: SessionEventStream,
  sessionId: string,
  after: number,
  heartbeatMs: number,
): Promise<void> {
  reply.hijack();
  reply.raw.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  reply.raw.write("retry: 3000\n\n");
  const abort = new AbortController();
  request.raw.once("close", () => abort.abort());
  reply.raw.once("close", () => abort.abort());
  const heartbeat = setInterval(() => {
    if (!reply.raw.destroyed) {
      reply.raw.write(formatSseHeartbeat());
    }
  }, heartbeatMs);
  heartbeat.unref();
  try {
    for await (const frame of eventStream.open({
      sessionId,
      after,
      signal: abort.signal,
    })) {
      await writeWithTimeout(
        reply.raw,
        frame.kind === "event" ? formatSseEvent(frame.event) : formatSseControlFrame(frame),
      );
    }
  } finally {
    clearInterval(heartbeat);
    abort.abort();
    if (!reply.raw.destroyed) {
      reply.raw.end();
    }
  }
}

async function writeWithTimeout(
  response: ServerResponse,
  chunk: string,
): Promise<void> {
  if (response.write(chunk)) {
    return;
  }
  await Promise.race([
    once(response, "drain"),
    new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("SSE client blocked for 30 seconds")),
        30_000,
      );
      timer.unref();
    }),
  ]);
}

function requireIdempotencyKey(request: FastifyRequest): string {
  const value = request.headers["idempotency-key"];
  if (typeof value !== "string" || value.length === 0) {
    throw validation((t) => t.http.idempotencyKeyRequired);
  }
  return value;
}

function requireObject<T>(value: unknown): T {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw validation((t) => t.http.bodyMustBeObject);
  }
  return value as T;
}

/**
 * 开会话的请求体（多 Agent，ADR-0014）：Agent、审批档、模型、推理强度，都可不传；取值由会话服务校验。
 * 分工（主理与执行 4.12）：workMode、workerAgentIds；写得不对或一个执行 Agent 都没有就按单独做，不报错。
 */
function sessionStartOptions(value: unknown): SessionStartOptions {
  const body = requireObject<Record<string, unknown>>(value === undefined || value === null ? {} : value);
  const { agentId, approvalMode, model, reasoningEffort, workMode, workerAgentIds, ...rest } = body;
  if (Object.keys(rest).length > 0) {
    throw validation((t) => t.http.sessionStartFieldsOnly);
  }
  if (agentId !== undefined && typeof agentId !== "string") {
    throw validation((t) => t.session.agentIdNotString);
  }
  return {
    ...(agentId === undefined ? {} : { agentId }),
    ...(approvalMode === undefined ? {} : { approvalMode: approvalMode as NonNullable<SessionStartOptions["approvalMode"]> }),
    ...(model === undefined ? {} : { model: model as NonNullable<SessionStartOptions["model"]> | null }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort: reasoningEffort as NonNullable<SessionStartOptions["reasoningEffort"]> | null }),
    ...(workMode === "lead" && Array.isArray(workerAgentIds)
      ? { workMode: "lead" as const, workerAgentIds: workerAgentIds.filter((id): id is string => typeof id === "string") }
      : {}),
  };
}

function parseIfMatch(value: string | string[] | undefined): number {
  if (typeof value !== "string") {
    throw validation((t) => t.http.ifMatchRequired);
  }
  const match = /^"([1-9][0-9]*)"$/.exec(value);
  const version = match ? Number(match[1]) : Number.NaN;
  if (!Number.isSafeInteger(version)) {
    throw validation((t) => t.http.ifMatchFormat);
  }
  return version;
}

function projectQuery(value: unknown): ListProjectsQuery {
  const query = queryObject(value);
  const state = query["state"];
  if (
    state !== undefined &&
    state !== "active" &&
    state !== "removed" &&
    state !== "all"
  ) {
    throw validation((t) => t.http.projectStateInvalid);
  }
  return {
    ...(state === undefined ? {} : { state }),
    ...cursorQuery(query),
  };
}

function sessionQuery(value: unknown): ListSessionsQuery {
  const query = queryObject(value);
  const state = query["state"];
  if (
    state !== undefined &&
    state !== "active" &&
    state !== "archived" &&
    state !== "deleted" &&
    state !== "all"
  ) {
    throw validation((t) => t.http.sessionStateInvalid);
  }
  return {
    ...(state === undefined ? {} : { state }),
    ...cursorQuery(query),
  };
}

function approvalQuery(value: unknown): ListApprovalsQuery {
  const query = queryObject(value);
  const status = query["status"];
  if (
    status !== undefined &&
    status !== "pending" &&
    status !== "history" &&
    status !== "all"
  ) {
    throw validation((t) => t.http.approvalStatusInvalid);
  }
  return {
    ...(status === undefined ? {} : { status }),
    ...cursorQuery(query),
  };
}

function cursorQuery(query: Record<string, string | undefined>) {
  const cursor = query["cursor"];
  const rawLimit = query["limit"];
  const limit = rawLimit === undefined ? undefined : Number(rawLimit);
  return {
    ...(cursor === undefined ? {} : { cursor }),
    ...(limit === undefined ? {} : { limit }),
  };
}

/**
 * 游标优先级（PR3）：有效的 `Last-Event-ID` 优先于 `?after=`。
 * 前端固定带着首次打开时的 `?after=`，而原生 EventSource 自动重连会原样带回这个旧
 * query、同时附上它记住的最新 `Last-Event-ID`；query 优先会让重连从旧游标整段重放。
 * header 只在自动重连时出现（新建 EventSource 不带），所以它总是更新的那个；
 * header 不是合法整数时回落到 query。
 */
function parseAfter(
  queryValue: unknown,
  lastEventId: string | string[] | undefined,
): number {
  const query = queryObject(queryValue);
  const fromHeader =
    typeof lastEventId === "string" ? parseCursor(lastEventId) : null;
  if (fromHeader !== null) {
    return fromHeader;
  }
  const value = query["after"] ?? "0";
  const after = parseCursor(value);
  if (after === null) {
    throw validation((t) => t.http.nonNegativeInteger("after/Last-Event-ID"));
  }
  return after;
}

function parseCursor(value: unknown): number | null {
  if (typeof value !== "string") {
    return null;
  }
  const cursor = Number(value);
  if (!Number.isSafeInteger(cursor) || cursor < 0 || String(cursor) !== value) {
    return null;
  }
  return cursor;
}

/** 一次最多确认多少个路径是否存在。 */
const EXISTING_FILES_LIMIT = 200;

const gzipAsync = promisify(gzip);

const MAX_HISTORY_LIMIT = 1000;
const DEFAULT_HISTORY_LIMIT = 400;

function parseHistoryQuery(queryValue: unknown): {
  after: number;
  before: number | null;
  limit: number;
} {
  const query = queryObject(queryValue);
  const after = parseNonNegativeInteger(query["after"] ?? "0", "after");
  const before = query["before"] === undefined ? null : parseNonNegativeInteger(query["before"], "before");
  const limit = parseNonNegativeInteger(query["limit"] ?? String(DEFAULT_HISTORY_LIMIT), "limit");
  if (before !== null && before <= after) {
    throw validation((t) => t.http.beforeAfterAfter);
  }
  if (limit < 1 || limit > MAX_HISTORY_LIMIT) {
    throw validation((t) => t.http.limitRange(MAX_HISTORY_LIMIT));
  }
  return { after, before, limit };
}

/** 小于这个字节数的响应不压缩：压缩头的开销抵不上省下的。 */
const COMPRESS_MIN_BYTES = 8 * 1024;

/**
 * 发一份 JSON；请求方接受 gzip 且正文够大时压缩后再发。
 * 只给体积大、会经隧道传到别的设备的只读响应用（会话历史），不是全局压缩。
 */
async function sendCompressibleJson(
  request: FastifyRequest,
  reply: FastifyReply,
  body: unknown,
): Promise<FastifyReply> {
  const json = Buffer.from(JSON.stringify(body), "utf8");
  reply.type("application/json; charset=utf-8").header("Vary", "Accept-Encoding");
  if (json.byteLength < COMPRESS_MIN_BYTES || !acceptsGzip(request)) {
    return reply.send(json);
  }
  // 异步压缩，不占住事件循环；级别取速度与体积的折中。
  const compressed = await gzipAsync(json, { level: 5 });
  return reply.header("Content-Encoding", "gzip").send(compressed);
}

function parseNonNegativeInteger(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || String(parsed) !== value) {
    throw validation((t) => t.http.nonNegativeInteger(name));
  }
  return parsed;
}

function queryObject(value: unknown): Record<string, string | undefined> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const result: Record<string, string | undefined> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string") {
      result[key] = item;
    }
  }
  return result;
}

function jsonValue(value: unknown): JsonValue {
  if (value === undefined) {
    return null;
  }
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function headerString(value: string | string[] | undefined): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? undefined : trimmed;
  }
  if (Array.isArray(value) && typeof value[0] === "string") {
    const trimmed = value[0].trim();
    return trimmed === "" ? undefined : trimmed;
  }
  return undefined;
}

function decodeHeaderFileName(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function validation(message: ErrorText): ApiError {
  return new ApiError(400, "VALIDATION_ERROR", message);
}
