import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { Readable } from "node:stream";
import jwt from "@fastify/jwt";
import type {
  AuthSessionDto,
  ArtifactVersionDetailDto,
  ChangePasswordRequest,
  CreateCommentRequest,
  CreateProjectRequest,
  CreateRequirementRequest,
  ListAuditQuery,
  ListProjectsQuery,
  ListRequirementActivityQuery,
  ListRequirementsByIdsQuery,
  ListRequirementsQuery,
  ListUsersQuery,
  LoginRequest,
  AttachmentMutationResponse,
  PublishArtifactVersionRequest,
  MarkRequirementReadRequest,
  ProjectDto,
  ProjectStatsQuery,
  RegisterRequest,
  RequirementsCursorQuery,
  RequirementsHealthDto,
  UpdateProjectRequest,
  UpdateRequirementRequest,
} from "@suduo/cloud-contracts";
import {
  CLOUD_FEATURES,
  REQUIREMENTS_V2_SCHEMAS,
  ROOM_SSE_EVENT_NAME,
} from "@suduo/cloud-contracts";
import Fastify, {
  type FastifyInstance,
  type FastifyRequest,
} from "fastify";
import type { AuthService } from "../application/auth-service.js";
import type { AttachmentService } from "../application/attachment-service.js";
import type { ArtifactVersionService } from "../application/artifact-version-service.js";
import type { CollaborationService } from "../application/collaboration-service.js";
import type { RequirementsEventHub } from "../application/event-hub.js";
import {
  ApplicationError,
  errorResponse,
} from "../application/errors.js";
import { roomEventForViewer, type RoomEventRecord } from "../application/rooms/events.js";
import type { RoomsModule } from "../application/rooms/module.js";
import { ProjectMembershipDirectory, type MembershipChange } from "../application/access/membership-directory.js";
import { CROSS_ACCESS, PUBLIC_ACCESS, USER_ACCESS, admin, member } from "../application/access/route-access.js";
import { ProjectInvitationService } from "../application/project-invitation-service.js";
import { ProjectMemberService } from "../application/project-member-service.js";
import { OpsAccountService } from "../application/ops/ops-account-service.js";
import { OpsSecretBox } from "../application/ops/secret-box.js";
import { OpsTransportPolicy } from "../application/ops/transport.js";
import type { RequirementsServiceConfig } from "../config.js";
import type { AttachmentStorage } from "../infrastructure/attachment-storage.js";
import type { Database } from "../infrastructure/database.js";
import type { UserWithTokenVersion } from "../infrastructure/user-repository.js";
import { currentSchemaVersion } from "../infrastructure/migration-runner.js";
import { ProjectAccessRepository } from "../infrastructure/project-access-repository.js";
import { ProjectInvitationRepository } from "../infrastructure/project-invitation-repository.js";
import { ProjectMemberRepository } from "../infrastructure/project-member-repository.js";
import { OpsAccountRepository } from "../infrastructure/ops-account-repository.js";
import { installAccessGuard, projectAccess } from "./access-guard.js";
import { actorId, downloadDisposition, headerValue, idSchema } from "./http-helpers.js";
import { singleMultipartFile } from "./multipart.js";
import { registerAgentRunRoutes } from "./routes/agent-runs-routes.js";
import { registerChangeProposalRoutes } from "./routes/change-proposals-routes.js";
import { registerAgentRoutes } from "./routes/agents-routes.js";
import { registerRoomRoutes } from "./routes/rooms-routes.js";
import { registerSessionShareRoutes } from "./routes/session-shares-routes.js";
import { registerShareCardRoutes } from "./routes/share-cards-routes.js";
import { registerCommentFileRoutes } from "./routes/comment-files-routes.js";
import { registerAiCollabRoutes } from "./routes/ai-collab-routes.js";
import { registerExternalBoardRoutes } from "./routes/external-board-routes.js";
import { registerProjectInvitationRoutes } from "./routes/project-invitations-routes.js";
import { registerProjectMemberRoutes } from "./routes/project-members-routes.js";
import { registerOpsAccountRoutes } from "./routes/ops-accounts-routes.js";
import type { CommentFileService } from "../application/comment-file-service.js";
import type { AiCollabService } from "../application/ai-collab-service.js";
import type { ExternalBoardService } from "../application/external-board-service.js";

interface AuthTokenClaims {
  sub: string;
  loginName: string;
  /** 令牌版本（技术设计 T6）：改密码后加 1；旧版签发的令牌没有此字段，按 0 处理。 */
  tv?: number;
  exp?: number;
}

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: AuthTokenClaims;
    user: AuthTokenClaims;
  }
}

export interface HttpServerDependencies {
  config: RequirementsServiceConfig;
  database: Database;
  auth: AuthService;
  collaboration: CollaborationService;
  attachments: AttachmentService;
  artifactVersions: ArtifactVersionService;
  attachmentStorage: AttachmentStorage;
  events: RequirementsEventHub;
  /** 项目聊天房间与共享 Agent；不给时不注册房间路由，`/v2/events` 只推需求事件。 */
  rooms?: RoomsModule;
  /** 评论文件（需求附件评论文件与优先级 4.2）；不给时不注册评论文件路由。 */
  commentFiles?: CommentFileService;
  /** 多 Agent 协作的团队共享部分（需求共享对象、项目 AI 规范、协作记录）；不给时不注册，也不声明 ai_collab_v1。 */
  aiCollab?: AiCollabService;
  /** 项目外部看板配置与外部条目（需求看板接入 Lark）；不给时不注册，也不声明 external_board_v1。 */
  externalBoards?: ExternalBoardService;
  /** 日志写到这里（测试用：把日志收进内存流再检查里面有没有凭据）；给了就开日志，不看 `config.logger`。 */
  logStream?: NodeJS.WritableStream;
}

export async function buildHttpServer(
  dependencies: HttpServerDependencies,
): Promise<FastifyInstance> {
  const {
    config,
    database,
    auth,
    collaboration,
    attachments,
    artifactVersions,
    attachmentStorage,
    events,
    rooms,
    commentFiles,
    aiCollab,
    externalBoards,
    logStream,
  } = dependencies;
  interface LiveEventStream {
    response: ServerResponse;
    userId: string;
    tokenVersion: number;
  }
  const liveEventStreams = new Map<string, Set<LiveEventStream>>();
  const registerEventStream = (stream: LiveEventStream) => {
    let streams = liveEventStreams.get(stream.userId);
    if (streams === undefined) {
      streams = new Set();
      liveEventStreams.set(stream.userId, streams);
    }
    streams.add(stream);
  };
  const unregisterEventStream = (stream: LiveEventStream) => {
    const streams = liveEventStreams.get(stream.userId);
    if (streams === undefined) return;
    streams.delete(stream);
    if (streams.size === 0) liveEventStreams.delete(stream.userId);
  };
  const closeStaleEventStreams = (userId: string, minTokenVersion: number) => {
    const streams = liveEventStreams.get(userId.toLowerCase());
    if (streams === undefined) return;
    for (const stream of [...streams]) {
      if (stream.tokenVersion < minTokenVersion) {
        stream.response.end();
      }
    }
  };
  const server = Fastify({
    // 部署在反向代理后由 REQUIREMENTS_TRUST_PROXY=true（等价 1）或正整数跳数启用；
    // 传给 Fastify 时一律用数字跳数（不用 true），防止客户端伪造最左端 X-Forwarded-For 绕过限频。
    trustProxy: resolveTrustProxy(config.trustProxy),
    // 任务进度 / 原因的参数取值是「字符串或数字」（`type: ["string", "number"]`）：不能写成 anyOf，
    // 开着类型强转时 anyOf 会在第一个分支把数字转成字符串。其余默认选项（强转、去掉多余字段）不变。
    ajv: { customOptions: { allowUnionTypes: true } },
    logger: config.logger || logStream !== undefined
      ? {
          redact: {
            paths: [
              "req.headers.authorization",
              "req.body.password",
              "req.body.currentPassword",
              "req.body.newPassword",
            ],
            censor: "[REDACTED]",
          },
          serializers: {
            req(request) {
              const version = request.headers?.["accept-version"];
              const remotePort = request.socket?.remotePort;
              return {
                method: request.method,
                url: redactInviteCodeInUrl(request.url),
                ...(typeof version === "string" ? { version } : {}),
                host: request.host,
                remoteAddress: request.ip,
                ...(remotePort === undefined ? {} : { remotePort }),
              };
            },
          },
          ...(logStream === undefined ? {} : { stream: logStream }),
        }
      : false,
  });
  server.addContentTypeParser(/^multipart\/form-data(?:;.*)?$/iu, (_request, payload, done) => {
    done(null, payload);
  });

  // 项目成员守卫（技术设计 K1）：要在注册任何路由之前装上，onRoute 才能检查到每个路由的访问声明。
  const projectAccessRepository = new ProjectAccessRepository(database);
  installAccessGuard(server, projectAccessRepository);
  const membership = new ProjectMembershipDirectory((userId) => projectAccessRepository.memberProjectIds(userId));
  // 团队运维账号（ADR-0025）：凭据用部署配置里的密钥加密（专用密钥，或由登录密钥派生，K12）；移出成员时级联取消他的分配（K9）。
  const ops = new OpsAccountService(
    database,
    new OpsAccountRepository(database),
    new OpsSecretBox({ authSecret: config.authSecret, dedicatedKey: config.opsSecretKey }),
  );
  const projectMemberRepository = new ProjectMemberRepository(database);
  const invitations = new ProjectInvitationService(
    database,
    new ProjectInvitationRepository(database),
    projectMemberRepository,
  );
  const members = new ProjectMemberService(
    database,
    projectMemberRepository,
    rooms?.shares ?? null,
    ops,
    invitations,
  );
  /** 成员身份变了（已提交）：先更新实时事件的成员集合，再推 `project.members_changed`（推给项目成员与当事人）。 */
  const membersChanged = (projectId: string, userId: string, change: MembershipChange | null) => {
    if (change !== null) membership.apply(change);
    events.publish({ type: "project.members_changed", projectId, userId });
  };

  await server.register(jwt, {
    secret: config.authSecret,
    sign: {
      expiresIn: config.authTtlSeconds,
      iss: config.authIssuer,
      aud: config.authAudience,
    },
    verify: {
      allowedIss: config.authIssuer,
      allowedAud: config.authAudience,
    },
  });

  server.addHook("onRequest", async (request) => {
    // 只有声明为 public 的路由（健康检查、注册、登录）不用登录；不认识的路由也要先登录。
    if (request.routeOptions.config.access === "public") return;
    const authorization = request.headers.authorization;
    if (!authorization) {
      throw new ApplicationError(401, "AUTH_REQUIRED", "Sign in required");
    }
    try {
      await request.jwtVerify();
    } catch (error) {
      throw new ApplicationError(401, "AUTH_INVALID", "Your sign-in is invalid or has expired", undefined, {
        cause: error,
      });
    }
    // 令牌版本比对（技术设计 T6）：改密码后旧令牌（含 /v2/auth/refresh）立刻失效；不带 tv 的旧令牌按 0 处理。
    const currentVersion = await auth.tokenVersion(request.user.sub);
    if (currentVersion === null || (request.user.tv ?? 0) !== currentVersion) {
      throw new ApplicationError(401, "AUTH_INVALID", "Your sign-in is invalid or has expired");
    }
  });

  server.setErrorHandler((error, request, reply) => {
    if (error instanceof ApplicationError) {
      if (
        error.code === "AUTH_RATE_LIMITED" &&
        typeof error.details?.["retryAfterSeconds"] === "number"
      ) {
        reply.header("Retry-After", String(error.details["retryAfterSeconds"]));
      }
      void reply.code(error.statusCode).send(errorResponse(error, request.id));
      return;
    }
    if (isValidationError(error)) {
      void reply.code(400).send(
        errorResponse(
          new ApplicationError(400, "VALIDATION_ERROR", "Invalid request parameters", {
            issues: error.validation,
          }),
          request.id,
        ),
      );
      return;
    }
    // 请求体超过路由的上限（Fastify 的 FST_ERR_CTP_BODY_TOO_LARGE）：如实说太大，带上限，不当服务器出错。
    if (isBodyTooLarge(error)) {
      const limit = request.routeOptions.bodyLimit ?? server.initialConfig.bodyLimit;
      void reply.code(413).send(
        errorResponse(new ApplicationError(413, "VALIDATION_ERROR", "The request body is too large", { limit }), request.id),
      );
      return;
    }
    request.log.error(error);
    void reply.code(500).send(
      errorResponse(
        new ApplicationError(500, "INTERNAL_ERROR", "The server failed to process the request"),
        request.id,
      ),
    );
  });

  server.get("/v2/health", { config: PUBLIC_ACCESS }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    try {
      await database.query("SELECT 1");
      const schemaVersion = await currentSchemaVersion(database.pool);
      const health: RequirementsHealthDto = {
        service: "suduo-requirements-service",
        status: "ok",
        version: config.version ?? "dev",
        // 评论文件、AI 协作、外部看板的路由只在注入了对应依赖时注册：没注册就不声明，客户端据此隐藏入口。
        features: CLOUD_FEATURES.filter(
          (feature) =>
            (feature !== "comment_files" || commentFiles !== undefined) &&
            (feature !== "ai_collab_v1" || aiCollab !== undefined) &&
            (feature !== "external_board_v1" || externalBoards !== undefined),
        ),
        database: { status: "ok", schemaVersion },
        uptimeMs: Math.round(process.uptime() * 1_000),
      };
      return health;
    } catch (error) {
      request.log.warn({ error }, "database health check failed");
      return reply.code(503).send(
        errorResponse(
          new ApplicationError(
            503,
            "DEPENDENCY_UNAVAILABLE",
            "Database is unavailable",
          ),
          request.id,
        ),
      );
    }
  });

  server.post<{ Body: RegisterRequest }>(
    "/v2/auth/register",
    { config: PUBLIC_ACCESS, schema: { body: REQUIREMENTS_V2_SCHEMAS.register } },
    async (request, reply) => {
      const account = await auth.register(request.body, request.ip);
      return reply.code(201).send(authSession(server, config, account));
    },
  );

  server.post<{ Body: LoginRequest }>(
    "/v2/auth/login",
    { config: PUBLIC_ACCESS, schema: { body: REQUIREMENTS_V2_SCHEMAS.login } },
    async (request) => {
      const account = await auth.login(request.body, request.ip);
      return authSession(server, config, account);
    },
  );

  server.get("/v2/auth/me", { config: USER_ACCESS }, async (request) =>
    auth.currentUser(actorId(request)),
  );

  // 续期：用当前有效令牌换一个新令牌（本机服务在过期前 1 小时调用，共享期间保持登录）。
  // 与改密码并发时校验查库拿到的 tokenVersion 与当前令牌一致，避免旧令牌换出新版本令牌。
  server.post("/v2/auth/refresh", { config: USER_ACCESS }, async (request) => {
    const account = await auth.currentUserWithTokenVersion(actorId(request));
    if (account.tokenVersion !== (request.user.tv ?? 0)) {
      throw new ApplicationError(401, "AUTH_INVALID", "Your sign-in is invalid or has expired");
    }
    return authSession(server, config, account);
  });

  // 改密码（需求 R10、技术设计 T6）：校验当前密码（错 400 PASSWORD_INCORRECT 并计入限频），
  // 新密码保存后令牌版本 +1 并返回新会话，关闭旧令牌的实时事件流，其它设备的旧令牌随之失效。
  server.post<{ Body: ChangePasswordRequest }>(
    "/v2/auth/password",
    { config: USER_ACCESS, schema: { body: REQUIREMENTS_V2_SCHEMAS.changePassword } },
    async (request) => {
      const account = await auth.changePassword(
        actorId(request),
        request.user.loginName,
        request.body,
        request.ip,
      );
      closeStaleEventStreams(account.user.id, account.tokenVersion);
      return authSession(server, config, account);
    },
  );

  server.post<{ Body: CreateProjectRequest }>(
    "/v2/projects",
    // 新建项目谁都可以（日常协作，需求 4.4）；新建者在同一事务里成为管理员（R8）。
    { config: USER_ACCESS, schema: { body: REQUIREMENTS_V2_SCHEMAS.createProject } },
    async (request, reply) => {
      const project = await collaboration.createProject(actorId(request), request.body);
      membersChanged(project.id, actorId(request), { projectId: project.id, userId: actorId(request), member: true });
      events.publish({ type: "project.changed", projectId: project.id });
      return reply.code(201).send({ ...project, myRole: "admin" } satisfies ProjectDto);
    },
  );

  server.get<{ Querystring: ListProjectsQuery }>(
    "/v2/projects",
    // 只列请求人所在的项目，每个带 myRole（K6）。
    { config: CROSS_ACCESS, schema: { querystring: REQUIREMENTS_V2_SCHEMAS.listProjects } },
    async (request) => collaboration.listProjects(actorId(request), request.query),
  );

  server.get<{ Params: { projectId: string } }>(
    "/v2/projects/:projectId",
    { config: member("project"), schema: { params: idSchema("projectId") } },
    async (request) => withMyRole(await collaboration.getProject(request.params.projectId), request),
  );

  server.get<{
    Params: { projectId: string };
    Querystring: ProjectStatsQuery;
  }>(
    "/v2/projects/:projectId/stats",
    {
      config: member("project"),
      schema: {
        params: idSchema("projectId"),
        querystring: REQUIREMENTS_V2_SCHEMAS.projectStats,
      },
    },
    async (request) =>
      collaboration.getProjectStats(request.params.projectId, request.query),
  );

  server.patch<{
    Params: { projectId: string };
    Body: UpdateProjectRequest;
  }>(
    "/v2/projects/:projectId",
    {
      // 改名、归档、恢复是管理类操作（需求 4.3）。
      config: admin("project"),
      schema: {
        params: idSchema("projectId"),
        body: REQUIREMENTS_V2_SCHEMAS.updateProject,
      },
    },
    async (request) => {
      const { project, changed, inviteLinkRevoked, pendingInviteeIds } = await collaboration.updateProject(
        actorId(request),
        request.params.projectId,
        request.body,
      );
      if (changed) {
        events.publish({ type: "project.changed", projectId: project.id });
        if (inviteLinkRevoked) {
          events.publish({ type: "project.invitations_changed", projectId: project.id });
        }
        for (const inviteeId of pendingInviteeIds ?? []) {
          events.publish({ type: "project.invitations_changed", projectId: project.id, userId: inviteeId });
        }
      }
      return withMyRole(project, request);
    },
  );

  server.post<{
    Params: { projectId: string };
    Body: CreateRequirementRequest;
  }>(
    "/v2/projects/:projectId/requirements",
    {
      config: member("project"),
      schema: {
        params: idSchema("projectId"),
        body: REQUIREMENTS_V2_SCHEMAS.createRequirement,
      },
    },
    async (request, reply) => {
      const requirement = await collaboration.createRequirement(
        actorId(request),
        request.params.projectId,
        request.body,
      );
      events.publish({
        type: "requirement.changed",
        projectId: requirement.projectId,
        requirementId: requirement.id,
        requirementVersion: requirement.version,
      });
      return reply.code(201).send(requirement);
    },
  );

  server.get<{
    Params: { projectId: string };
    Querystring: ListRequirementsQuery;
  }>(
    "/v2/projects/:projectId/requirements",
    {
      config: member("project"),
      schema: {
        params: idSchema("projectId"),
        querystring: REQUIREMENTS_V2_SCHEMAS.listRequirements,
      },
    },
    async (request) =>
      collaboration.listRequirements(
        actorId(request),
        request.params.projectId,
        request.query,
      ),
  );

  server.get<{ Params: { projectId: string; number: number } }>(
    "/v2/projects/:projectId/requirements/by-number/:number",
    // 按编号找不到时原来报「需求不存在」：非成员同样报这一句。
    { config: member("project", { notFound: "Requirement" }), schema: { params: REQUIREMENTS_V2_SCHEMAS.requirementByNumberParams } },
    async (request) =>
      collaboration.getRequirementByNumber(
        request.params.projectId,
        request.params.number,
      ),
  );

  // 全站用户（「添加成员 / 邀请」搜索用，K7）：带 q / limit 时服务端搜索分页；都不带时为旧行为（上限 1000）。
  server.get<{ Querystring: ListUsersQuery }>(
    "/v2/users",
    { config: USER_ACCESS, schema: { querystring: REQUIREMENTS_V2_SCHEMAS.listUsers } },
    async (request) => collaboration.listUsers(request.query),
  );

  server.get<{ Querystring: ListRequirementsByIdsQuery }>(
    "/v2/requirements",
    // 只回请求人所在项目的（K6）。
    { config: CROSS_ACCESS, schema: { querystring: REQUIREMENTS_V2_SCHEMAS.listRequirementsByIds } },
    async (request) => collaboration.listRequirementsByIds(actorId(request), request.query),
  );

  server.get<{ Params: { requirementId: string } }>(
    "/v2/requirements/:requirementId",
    { config: member("requirement"), schema: { params: idSchema("requirementId") } },
    async (request) =>
      collaboration.getRequirement(request.params.requirementId),
  );

  // 已读位置：打开需求详情时调用。幂等、只往后挪；不产生审计与事件（个人状态）。
  server.put<{ Params: { requirementId: string }; Body: MarkRequirementReadRequest | undefined }>(
    "/v2/requirements/:requirementId/read",
    // 请求体可以没有（按现在记）：不挂 body schema，upTo 在服务里校验。
    { config: member("requirement"), schema: { params: idSchema("requirementId") } },
    async (request, reply) => {
      await collaboration.markRequirementRead(actorId(request), request.params.requirementId, request.body ?? {});
      return reply.status(204).send();
    },
  );

  server.get<{ Params: { requirementId: string } }>(
    "/v2/requirements/:requirementId/artifact-versions",
    { config: member("requirement"), schema: { params: idSchema("requirementId") } },
    async (request) => artifactVersions.list(request.params.requirementId),
  );

  server.post<{
    Params: { requirementId: string };
    Body: PublishArtifactVersionRequest;
  }>(
    "/v2/requirements/:requirementId/artifact-versions",
    {
      config: member("requirement"),
      schema: {
        params: idSchema("requirementId"),
        body: REQUIREMENTS_V2_SCHEMAS.publishArtifactVersion,
      },
    },
    async (request, reply) => {
      const result = await artifactVersions.publish(
        actorId(request),
        request.params.requirementId,
        request.body,
      );
      events.publish({
        type: "artifact.published",
        projectId: result.projectId,
        requirementId: result.artifactVersion.requirementId,
        requirementVersion: result.requirementVersion,
      });
      return reply.code(201).send(result.artifactVersion satisfies ArtifactVersionDetailDto);
    },
  );

  server.get<{ Params: { versionId: string } }>(
    "/v2/artifact-versions/:versionId",
    { config: member("artifactVersion"), schema: { params: idSchema("versionId") } },
    async (request) => artifactVersions.getDetail(request.params.versionId),
  );

  server.get<{
    Params: { versionId: string; fileId: string };
  }>(
    "/v2/artifact-versions/:versionId/files/:fileId/content",
    {
      // 版本或文件找不到时原来报「确认版文件不存在」：非成员同样报这一句。
      config: member("artifactVersion", { notFound: "Confirmed version file" }),
      schema: {
        params: {
          type: "object",
          additionalProperties: false,
          required: ["versionId", "fileId"],
          properties: {
            versionId: { type: "string", format: "uuid" },
            fileId: { type: "string", format: "uuid" },
          },
        },
      },
    },
    async (request, reply) => {
      const file = await artifactVersions.getFileForDownload(
        request.params.versionId,
        request.params.fileId,
      );
      const stream = await attachmentStorage.open(file.storageKey);
      reply.headers({
        "Cache-Control": "no-store",
        "Content-Type": "application/octet-stream",
        "Content-Length": String(file.sizeBytes),
        "Content-Disposition": downloadDisposition(file.fileName),
        "X-Content-Type-Options": "nosniff",
        "X-Attachment-Sha256": file.sha256,
      });
      return reply.send(stream);
    },
  );

  server.patch<{
    Params: { requirementId: string };
    Body: UpdateRequirementRequest;
  }>(
    "/v2/requirements/:requirementId",
    {
      config: member("requirement"),
      schema: {
        params: idSchema("requirementId"),
        body: REQUIREMENTS_V2_SCHEMAS.updateRequirement,
      },
    },
    async (request) => {
      const { requirement, changed } = await collaboration.updateRequirement(
        actorId(request),
        request.params.requirementId,
        request.body,
      );
      if (changed) {
        events.publish({
          type: "requirement.changed",
          projectId: requirement.projectId,
          requirementId: requirement.id,
          requirementVersion: requirement.version,
        });
      }
      return requirement;
    },
  );

  server.post<{
    Params: { requirementId: string };
    Body: CreateCommentRequest;
  }>(
    "/v2/requirements/:requirementId/comments",
    {
      config: member("requirement"),
      schema: {
        params: idSchema("requirementId"),
        body: REQUIREMENTS_V2_SCHEMAS.createComment,
      },
    },
    async (request, reply) => {
      const comment = await collaboration.createComment(
        actorId(request),
        request.params.requirementId,
        request.body,
      );
      const requirement = await collaboration.getRequirement(comment.requirementId);
      events.publish({
        type: "comment.created",
        projectId: requirement.projectId,
        requirementId: requirement.id,
        requirementVersion: requirement.version,
      });
      return reply.code(201).send(comment);
    },
  );

  server.get<{
    Params: { requirementId: string };
    Querystring: RequirementsCursorQuery;
  }>(
    "/v2/requirements/:requirementId/comments",
    {
      config: member("requirement"),
      schema: {
        params: idSchema("requirementId"),
        querystring: REQUIREMENTS_V2_SCHEMAS.cursorQuery,
      },
    },
    async (request) =>
      collaboration.listComments(request.params.requirementId, request.query),
  );

  server.get<{
    Params: { requirementId: string };
    Querystring: ListRequirementActivityQuery;
  }>(
    "/v2/requirements/:requirementId/activity",
    {
      config: member("requirement"),
      schema: {
        params: idSchema("requirementId"),
        querystring: REQUIREMENTS_V2_SCHEMAS.cursorQuery,
      },
    },
    async (request) =>
      collaboration.listRequirementActivity(request.params.requirementId, request.query),
  );

  server.get<{ Querystring: ListAuditQuery }>(
    "/v2/audit",
    // 只含请求人所在项目的记录（K6）：带 projectId 而不是成员时为空页，与项目不存在时相同。
    { config: CROSS_ACCESS, schema: { querystring: REQUIREMENTS_V2_SCHEMAS.listAudit } },
    async (request) => collaboration.listAudit(actorId(request), request.query),
  );

  server.get<{ Params: { requirementId: string } }>(
    "/v2/requirements/:requirementId/attachments",
    { config: member("requirement"), schema: { params: idSchema("requirementId") } },
    async (request) => attachments.list(request.params.requirementId),
  );

  server.post<{ Params: { requirementId: string }; Body: Readable }>(
    "/v2/requirements/:requirementId/attachments",
    { config: member("requirement"), schema: { params: idSchema("requirementId") } },
    async (request, reply) => {
      const contentType = headerValue(request.headers["content-type"]);
      if (!contentType || !(request.body instanceof Readable)) {
        throw new ApplicationError(400, "ATTACHMENT_INVALID", "A multipart attachment file is required");
      }
      let uploadMetadata: {
        attachmentId: string;
        declaredSize?: number;
      };
      try {
        uploadMetadata = {
          attachmentId: attachmentOperationKey(request.headers["idempotency-key"]),
          ...optionalAttachmentSize(request.headers["x-attachment-size"]),
        };
      } catch (error) {
        request.body.resume();
        throw error;
      }
      const file = await singleMultipartFile(request.body, contentType, config.maxAttachmentBytes);
      let result;
      try {
        result = await attachments.upload({
          actorId: actorId(request),
          requirementId: request.params.requirementId,
          stream: file.stream,
          fileName: file.filename,
          contentType: file.mimeType,
          ...uploadMetadata,
          beforeCommit: () => file.completion,
        });
      } catch (error) {
        file.cancel();
        throw error;
      }
      events.publish({
        type: "attachment.changed",
        projectId: result.projectId,
        requirementId: result.attachment.requirementId,
        requirementVersion: result.requirementVersion,
      });
      return reply.code(201).send({
        attachment: result.attachment,
        requirementVersion: result.requirementVersion,
      } satisfies AttachmentMutationResponse);
    },
  );

  server.get<{ Params: { attachmentId: string } }>(
    "/v2/attachments/:attachmentId/content",
    { config: member("attachment"), schema: { params: idSchema("attachmentId") } },
    async (request, reply) => {
      const result = await attachments.download(actorId(request), request.params.attachmentId);
      reply.headers({
        "Cache-Control": "no-store",
        "Content-Type": "application/octet-stream",
        "Content-Length": String(result.attachment.sizeBytes),
        "Content-Disposition": downloadDisposition(result.attachment.fileName),
        "X-Content-Type-Options": "nosniff",
        "X-Attachment-Sha256": result.attachment.sha256,
      });
      return reply.send(result.stream);
    },
  );

  server.delete<{ Params: { attachmentId: string } }>(
    "/v2/attachments/:attachmentId/content",
    { config: member("attachment"), schema: { params: idSchema("attachmentId") } },
    async (request, reply) => {
      const result = await attachments.delete(
        actorId(request),
        request.params.attachmentId,
      );
      if (result.cleanupFailed) {
        request.log.warn(
          { attachmentId: request.params.attachmentId },
          "attachment physical cleanup deferred",
        );
      }
      events.publish({
        type: "attachment.changed",
        projectId: result.projectId,
        requirementId: result.attachment.requirementId,
        requirementVersion: result.requirementVersion,
      });
      return reply.send({
        attachment: result.attachment,
        requirementVersion: result.requirementVersion,
      } satisfies AttachmentMutationResponse);
    },
  );

  if (commentFiles !== undefined) {
    registerCommentFileRoutes(server, commentFiles, events);
  }

  if (aiCollab !== undefined) {
    registerAiCollabRoutes(server, aiCollab, events);
  }

  if (externalBoards !== undefined) {
    registerExternalBoardRoutes(server, externalBoards, events);
  }

  registerProjectMemberRoutes(server, {
    members,
    ...(rooms === undefined ? {} : { rooms }),
    membersChanged,
    opsAccountsChanged: (projectId) => events.publish({ type: "ops_accounts.changed", projectId }),
    invitationsChanged: (projectId, userId) => events.publish({ type: "project.invitations_changed", projectId, userId }),
  });

  registerProjectInvitationRoutes(server, {
    invitations,
    events,
    membersChanged,
  });

  registerOpsAccountRoutes(server, { ops, transport: new OpsTransportPolicy(config.opsAllowHttp ?? false), events });
  // 启动时报告还有多少运维账号用旧密钥加密 / 读不出（K12）。只是提示：查不了也不影响启动。
  server.addHook("onReady", async () => {
    try {
      const { legacy, unreadable } = await ops.encryptionReport();
      if (legacy > 0) {
        server.log.warn(
          { opsAccounts: legacy },
          `${String(legacy)} ops account(s) are still encrypted with an older key; each is re-encrypted with the current key the next time it is edited or used`,
        );
      }
      if (unreadable > 0) {
        server.log.warn(
          { opsAccounts: unreadable },
          `${String(unreadable)} ops account(s) were encrypted with a key this server no longer has; a project admin has to enter their credentials again`,
        );
      }
    } catch (error) {
      server.log.warn({ error }, "could not check how ops account credentials are encrypted");
    }
  });

  if (rooms !== undefined) {
    registerRoomRoutes(server, rooms, events);
    registerAgentRoutes(server, rooms);
    registerSessionShareRoutes(server, rooms);
    registerShareCardRoutes(server, rooms);
    registerAgentRunRoutes(server, rooms);
    registerChangeProposalRoutes(server, rooms, events);
  }

  /**
   * 推送：需求事件格式不变（默认 message 事件、uuid id、只提示刷新）；
   * 房间事件是命名事件 `room`，id 为进程内单调序号，带内容。
   * `ready` 帧带 epoch；请求带 `Last-Event-ID`（房间事件序号）且 `?epoch=` 与当前一致时，补发缓冲里更大的 id。
   * 按连接的成员身份过滤（技术设计 K4 / K5）：带项目的事件只推给这个项目的成员（补发同样过滤）；不带项目的（在线状态）照发；
   * `project.members_changed` 另外推给当事人（被移出的人也收到这一条）。成员集合随成员变动就地更新。
   */
  server.get("/v2/events", { config: USER_ACCESS }, async (request, reply) => {
    const me = actorId(request);
    const streamTokenVersion = request.user.tv ?? 0;
    // 先读「我所在的项目」再接管连接：读不出来时照常回错误，不留半开的流。
    const myProjects = await membership.acquire(me);
    const latestVersion = await auth.tokenVersion(me);
    if (latestVersion === null || latestVersion !== streamTokenVersion) {
      myProjects.release();
      throw new ApplicationError(401, "AUTH_INVALID", "Your sign-in is invalid or has expired");
    }
    const visible = (projectId: string | null) => projectId === null || myProjects.projects.has(projectId);
    reply.hijack();
    const raw = reply.raw;
    if (raw.destroyed || request.raw.destroyed) {
      // 读成员集合的这一会儿客户端已经断开：不再建流。
      myProjects.release();
      return;
    }
    raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const realtime = rooms?.realtime;
    const write = (frame: string) => {
      if (raw.writableEnded || raw.destroyed) return;
      raw.write(frame);
      // 慢消费者：积压过多时断开，由客户端重连补拉（房间事件带正文，单帧可能超过默认水位，不能按 write() 的返回值断开）。
      if (raw.writableLength > SSE_MAX_BUFFERED_BYTES) raw.end();
    };
    write(`retry: 2000\nevent: ready\ndata: ${realtime === undefined ? "{}" : JSON.stringify({ epoch: realtime.epoch })}\n\n`);
    const liveStream: LiveEventStream = {
      response: raw,
      userId: me.toLowerCase(),
      tokenVersion: streamTokenVersion,
    };
    registerEventStream(liveStream);
    const unsubscribe = events.subscribe((event) => {
      const targetUser =
        (event.type === "project.members_changed" || event.type === "project.invitations_changed") &&
        event.userId === me;
      if (!visible(event.projectId) && !targetUser) return;
      write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
    });
    let unsubscribeRooms = () => {};
    if (realtime !== undefined) {
      const writeRoom = (event: RoomEventRecord) => {
        if (!visible(event.projectId)) return;
        const outgoing = roomEventForViewer(event, me);
        if (outgoing === null) return;
        write(`id: ${outgoing.id}\nevent: ${ROOM_SSE_EVENT_NAME}\ndata: ${JSON.stringify(outgoing)}\n\n`);
      };
      // 补发与订阅在同一个同步段内完成，期间不会有新事件插进来。
      const lastEventId = parseLastEventId(headerValue(request.headers["last-event-id"]));
      const clientEpoch = (request.query as Record<string, unknown> | undefined)?.["epoch"];
      if (lastEventId !== null && clientEpoch === realtime.epoch) {
        for (const event of realtime.eventsAfter(lastEventId)) writeRoom(event);
      }
      const unsubscribeRealtime = realtime.subscribe(writeRoom);
      unsubscribeRooms = () => {
        unsubscribeRealtime();
      };
    }
    const heartbeat = setInterval(() => {
      write(": heartbeat\n\n");
    }, 15_000);
    heartbeat.unref();
    const cancelAuthExpiration = closeWhenTokenExpires(raw, request.user.exp);
    await new Promise<void>((resolve) => {
      request.raw.once("close", resolve);
      raw.once("close", resolve);
    });
    clearInterval(heartbeat);
    cancelAuthExpiration();
    unsubscribe();
    unsubscribeRooms();
    myProjects.release();
    unregisterEventStream(liveStream);
  });

  server.addHook("preClose", async () => {
    for (const streams of liveEventStreams.values()) {
      for (const stream of streams) stream.response.end();
    }
    liveEventStreams.clear();
  });

  server.addHook("onClose", async () => {
    auth.close?.();
    await rooms?.sweeper.stop();
    await attachments.close();
  });

  return server;
}

/** 单个项目的响应带上请求人的角色（守卫查到的，K11）。 */
function withMyRole(project: ProjectDto, request: FastifyRequest): ProjectDto {
  const role = projectAccess(request).role;
  return role === null ? project : { ...project, myRole: role };
}

/** 单条 SSE 连接允许积压的字节数，超过即断开（客户端会重连补拉）。 */
const SSE_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;

/** 只认数字序号（房间事件的 id）；需求事件的 uuid id 不参与补发。 */
function parseLastEventId(value: string | undefined): number | null {
  if (value === undefined || !/^\d{1,15}$/u.test(value.trim())) return null;
  return Number(value.trim());
}

function isValidationError(error: unknown): error is { validation: unknown } {
  return error instanceof Error && "validation" in error;
}

function optionalAttachmentSize(
  value: string | string[] | undefined,
): { declaredSize?: number } {
  if (value === undefined) return {};
  const raw = Array.isArray(value) ? value[0] : value;
  const size = Number(raw);
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new ApplicationError(400, "ATTACHMENT_INVALID", "Invalid X-Attachment-Size");
  }
  return { declaredSize: size };
}

function attachmentOperationKey(value: string | string[] | undefined): string {
  if (value === undefined) return randomUUID();
  const rendered = Array.isArray(value) ? value[0] : value;
  if (
    rendered === undefined ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(rendered)
  ) {
    throw new ApplicationError(400, "ATTACHMENT_INVALID", "Idempotency-Key must be a UUID");
  }
  return rendered.toLowerCase();
}



function closeWhenTokenExpires(
  response: ServerResponse,
  expiresAtSeconds: number | undefined,
): () => void {
  let timer: NodeJS.Timeout | null = null;
  const schedule = () => {
    const remaining = (expiresAtSeconds ?? 0) * 1_000 - Date.now();
    if (remaining <= 0) {
      response.end();
      return;
    }
    timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647));
    timer.unref();
  };
  schedule();
  return () => {
    if (timer !== null) clearTimeout(timer);
  };
}



function authSession(
  server: FastifyInstance,
  config: RequirementsServiceConfig,
  account: UserWithTokenVersion,
): AuthSessionDto {
  const expiresAt = new Date(Date.now() + config.authTtlSeconds * 1_000);
  return {
    accessToken: server.jwt.sign({
      sub: account.user.id,
      loginName: account.user.loginName,
      tv: account.tokenVersion,
    }),
    tokenType: "Bearer",
    expiresAt: expiresAt.toISOString(),
    user: account.user,
  };
}

function isBodyTooLarge(error: unknown): boolean {
  return error !== null && typeof error === "object" && (error as { code?: unknown }).code === "FST_ERR_CTP_BODY_TOO_LARGE";
}

/** 传给 Fastify 的 trustProxy 始终为 false 或正整数跳数（`true` 折算为 1），避免信任整条 X-Forwarded-For。 */
function resolveTrustProxy(value: boolean | number | undefined): false | number {
  if (value === true) return 1;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 1) return value;
  return false;
}

/** 请求日志脱敏：把 `/join/:code` 与 `/v2/invite-links/:code`（含 `/join` 后缀）里的邀请链接码替换为 `<redacted>`。 */
export function redactInviteCodeInUrl(url: string): string {
  return url.replace(/^(\/(?:join|v2\/invite-links)\/)[^/?#]+/u, "$1<redacted>");
}
