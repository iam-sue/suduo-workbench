import { constants, existsSync } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, win32 } from "node:path";
import type {
  LarkRecordDto,
  LarkSite,
  ListRequirementItemsResponse,
  RequirementDetailItemDto,
  RequirementListItemDto,
  RequirementLocalFields,
  SessionListExternalItemDto,
  SessionStartOptions,
} from "@suduo/client-contracts";
import type {
  AuthSessionDto,
  ChangePasswordRequest,
  CreateCommentRequest,
  CreateProjectRequest,
  CreateRequirementRequest,
  ListAuditQuery,
  ListRequirementActivityResponse,
  ListUsersResponse,
  LoginRequest,
  RegisterRequest,
  RequirementDto,
  RequirementPriority,
  UpdateProjectRequest,
  UpdateRequirementRequest,
  CreateExternalItemRoomRequest,
  RoomDto,
} from "@suduo/cloud-contracts";
import { formatExternalItemNumber, PROJECT_PLAYBOOKS, PROJECT_ROLES, REQUIREMENT_COMMENT_MAX_FILES, REQUIREMENT_PRIORITIES, type ProjectRole } from "@suduo/cloud-contracts";
import { isSuDuoMemoryWriteToolName, type Locale, type RuntimeToolSpec } from "@suduo/client-contracts";
import { ApiError } from "./api-error.js";
import { pathKey } from "./project-service.js";
import { allMessages, messagesFor, type ServerMessages } from "../i18n/messages/index.js";
import type { SessionService, SessionThreadSetup } from "./session-service.js";
import type { DatabasePort } from "../infrastructure/db/database-port.js";
import type { ProjectRepository } from "../infrastructure/db/repositories/project-repository.js";
import type { RequirementSessionRefRepository } from "../infrastructure/db/repositories/requirement-session-ref-repository.js";
import type { SessionGraphInput, SessionRecord } from "../infrastructure/db/repositories/session-repository.js";
import type { WorkspaceMappingRecord, WorkspaceMappingRepository } from "../infrastructure/db/repositories/workspace-mapping-repository.js";
import type { RequirementsCredentialStore } from "../infrastructure/requirements-v2/credential-store.js";
import type { RequirementsRemoteClient } from "../infrastructure/requirements-v2/remote-client.js";
import { playbookLines, type SessionContextService } from "./session-tools/session-context.js";
import type { ExternalToolTarget } from "./session-tools/lark-tools.js";
import type { ExternalSessionRefRepository } from "../infrastructure/db/repositories/external-session-ref-repository.js";
import {
  normalizeRequirementsServiceUrl,
  type RequirementsSettingsStore,
} from "../infrastructure/requirements-v2/settings-store.js";
import { verifyWorkspaceMappingPath } from "./workspace-mapping-verifier.js";
import { larkTableFallbackUrl } from "../infrastructure/lark/lark-url.js";

export interface RequirementsSettingsView {
  configured: boolean;
  baseUrl: string | null;
  session: { user: AuthSessionDto["user"]; expiresAt: string } | null;
  mappingCount: number;
}




/** 从 Lark 行开会话要用到的（需求看板接入 Lark X4，本机服务组装时接上）。 */
export interface RequirementsV2Lark {
  /** 以本人身份读一行（按字段对应整理；换表后旧表的行按它自己的 base / table）。 */
  record(projectId: string, recordId: string, options: { baseToken: string; tableId: string }): Promise<LarkRecordDto>;
  /** 设置里应用的站点；没设置应用为 null。 */
  appSite(): LarkSite | null;
  externalRefs: Pick<ExternalSessionRefRepository, "getBySessionId">;
}

/** 从 Lark 行开会话（或接着做 / 委派 / 评审 / 试做）时的目标与读到的这一行。 */
export interface ResolvedExternalTarget {
  remoteProjectId: string;
  target: ExternalToolTarget;
  record: LarkRecordDto | null;
  readError: unknown;
  url: string | null;
}

const LARK_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;

export class RequirementsV2Service {
  /** Lark（X4）；没接时不能从 Lark 行开会话。 */
  private lark: RequirementsV2Lark | null = null;

  setLark(lark: RequirementsV2Lark): void {
    this.lark = lark;
  }

  /**
   * 同一远程项目的映射写入和会话创建必须线性化：会话一旦开始使用某个
   * 本机目录，就不能在快照或 runtime 创建期间被解除或切换到另一个目录。
   */
  private readonly mappingOperations = new Map<string, Promise<void>>();

  constructor(
    private readonly settings: RequirementsSettingsStore,
    private readonly credentials: RequirementsCredentialStore,
    private readonly remote: RequirementsRemoteClient,
    private readonly mappings: WorkspaceMappingRepository,
    private readonly projects: ProjectRepository,
    private readonly sessions: SessionService,
    private readonly sessionRefs: RequirementSessionRefRepository,
    private readonly database: DatabasePort,
    /** 需求卡、工具清单与开工水位线（ADR-0008）。不传时需求会话不能创建。 */
    private readonly sessionContext: SessionContextService | null = null,
    /** 登录 / 改服务地址后通知（远程连接相关的后台任务据此重连）。 */
    private readonly onRemoteConnectionChanged?: () => void,
    /** 新会话建好后异步拍「改动」面板基线。 */
    private readonly onSessionCreated?: (sessionId: string) => void,
  ) {}

  settingsView(): RequirementsSettingsView {
    const baseUrl = this.settings.getBaseUrl();
    const session = baseUrl ? this.credentials.getForBaseUrl(baseUrl) : null;
    return {
      configured: baseUrl !== null,
      baseUrl,
      session:
        session === null
          ? null
          : { user: session.user, expiresAt: session.expiresAt },
      mappingCount: this.mappings.list(baseUrl).length,
    };
  }

  updateSettings(input: { baseUrl?: unknown }): RequirementsSettingsView {
    if (!input || typeof input.baseUrl !== "string") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remote.validation.baseUrlNotString);
    }
    let normalized: string;
    try {
      normalized = normalizeRequirementsServiceUrl(input.baseUrl);
    } catch {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remote.validation.baseUrlInvalid);
    }
    const previous = this.settings.getBaseUrl();
    if (previous !== normalized) {
      this.credentials.clear();
    }
    this.settings.setBaseUrl(normalized);
    // 启动时没配地址的话，升级前的存量关联还没认领服务器：记为这次配上的服务器（启动时也做一次）。
    this.mappings.adoptUnscoped(normalized);
    this.onRemoteConnectionChanged?.();
    return this.settingsView();
  }

  /** `locale` 是发起试连的请求的语言（成功时的说明按它生成）。 */
  async testSettings(input: { baseUrl?: unknown }, locale: Locale) {
    if (!input || typeof input.baseUrl !== "string") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remote.validation.baseUrlNotString);
    }
    let baseUrl: string;
    try {
      baseUrl = normalizeRequirementsServiceUrl(input.baseUrl);
    } catch {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remote.validation.baseUrlInvalid);
    }
    return this.remote.testConnection(baseUrl, locale);
  }

  async register(input: RegisterRequest) {
    validateRegister(input);
    const baseUrl = this.requireConfiguredBaseUrl();
    return this.saveRemoteSession(
      await this.remote.register(input, baseUrl),
      baseUrl,
    );
  }

  async login(input: LoginRequest) {
    validateLogin(input);
    const baseUrl = this.requireConfiguredBaseUrl();
    return this.saveRemoteSession(await this.remote.login(input, baseUrl), baseUrl);
  }

  /** 改密码：校验后调云端，新会话走与登录相同的保存与重连路径（其它设备令牌随之失效）。 */
  async changePassword(input: ChangePasswordRequest) {
    validateChangePassword(input);
    const baseUrl = this.requireConfiguredBaseUrl();
    return this.saveRemoteSession(
      await this.remote.changePassword(
        { currentPassword: input.currentPassword, newPassword: input.newPassword },
        baseUrl,
      ),
      baseUrl,
    );
  }

  logout(): void {
    this.credentials.clear();
    // 退出后上游推送、续期、本机 Agent 心跳都要停下（房间与共享 Agent）。
    this.onRemoteConnectionChanged?.();
  }

  me() {
    return this.remote.me();
  }

  listProjects(query: Record<string, string | undefined>) {
    return this.remote.listProjects(query);
  }

  createProject(input: CreateProjectRequest) {
    validateNonBlank(input.name, (t) => t.remote.validation.fields.projectName, 120);
    return this.remote.createProject(input);
  }

  getProject(projectId: string) {
    return this.remote.getProject(projectId);
  }

  updateProject(projectId: string, input: UpdateProjectRequest) {
    if (input.name !== undefined) validateNonBlank(input.name, (t) => t.remote.validation.fields.projectName, 120);
    // 工作方式的档位（K3）：取值不认识是输入校验；谁能改由团队服务器管（项目管理员）。
    if (input.playbook !== undefined && !(PROJECT_PLAYBOOKS as readonly unknown[]).includes(input.playbook)) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remote.validation.playbookInvalid);
    }
    if (input.name === undefined && input.isArchived === undefined && input.playbook === undefined) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remote.validation.patchEmpty);
    }
    return this.remote.updateProject(projectId, input);
  }

  async listRequirements(
    projectId: string,
    query: Record<string, string | undefined>,
  ): Promise<ListRequirementItemsResponse> {
    const page = await this.remote.listRequirements(projectId, query);
    return { ...page, items: this.withLocalSessionCounts(page.items) };
  }

  async createRequirement(
    projectId: string,
    input: CreateRequirementRequest,
  ): Promise<RequirementListItemDto> {
    validateNonBlank(input.title, (t) => t.remote.validation.fields.requirementTitle, 200);
    if (input.summary !== undefined) validateSummary(input.summary);
    if (input.assigneeId !== undefined) validateAssigneeId(input.assigneeId);
    if (input.priority !== undefined) validatePriority(input.priority);
    return this.withLocalSessionCount(await this.remote.createRequirement(projectId, input));
  }

  async getRequirement(requirementId: string): Promise<RequirementDetailItemDto> {
    return this.withLocalSessionCount(await this.remote.getRequirement(requirementId));
  }

  async getRequirementByNumber(
    projectId: string,
    number: number,
  ): Promise<RequirementDetailItemDto> {
    return this.withLocalSessionCount(
      await this.remote.getRequirementByNumber(projectId, number),
    );
  }

  async updateRequirement(
    requirementId: string,
    input: UpdateRequirementRequest,
  ): Promise<RequirementListItemDto> {
    if (input.title !== undefined) validateNonBlank(input.title, (t) => t.remote.validation.fields.requirementTitle, 200);
    if (input.summary !== undefined) validateSummary(input.summary);
    if (input.assigneeId !== undefined) validateAssigneeId(input.assigneeId);
    if (input.priority !== undefined) validatePriority(input.priority);
    if (
      input.title === undefined &&
      input.summary === undefined &&
      input.status === undefined &&
      input.assigneeId === undefined &&
      input.priority === undefined
    ) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remote.validation.patchEmpty);
    }
    return this.withLocalSessionCount(
      await this.remote.updateRequirement(requirementId, input),
    );
  }

  markRequirementRead(requirementId: string, input: { upTo?: string } = {}): Promise<void> {
    return this.remote.markRequirementRead(requirementId, input);
  }

  listRequirementActivity(
    requirementId: string,
    query: Record<string, string | undefined>,
  ): Promise<ListRequirementActivityResponse> {
    return this.remote.listRequirementActivity(requirementId, query);
  }

  listUsers(query: Record<string, string | undefined> = {}): Promise<ListUsersResponse> {
    return this.remote.listUsers(query);
  }

  /** 项目成员名单（项目成员与角色 4.1）：照转云端；较早的云端没有这个接口时回 404 `NOT_FOUND`，界面据此提示升级云端（K11）。 */
  listProjectMembers(projectId: string) {
    return this.remote.listProjectMembers(projectId);
  }

  /** 加入成员（管理员）：只查形状，用户是否存在、是不是管理员由云端判断。 */
  addProjectMember(projectId: string, input: { userId?: unknown; role?: unknown }) {
    const userId = validateMemberUserId(input.userId);
    const role = validateMemberRole(input.role);
    return this.remote.addProjectMember(projectId, { userId, role });
  }

  updateProjectMember(projectId: string, userId: string, input: { role?: unknown }) {
    return this.remote.updateProjectMember(projectId, validateMemberUserId(userId), { role: validateMemberRole(input.role) });
  }

  /** 移除成员（管理员）或退出（`userId` 是自己）；最后一位管理员由云端拒绝（409，需求 R3）。 */
  removeProjectMember(projectId: string, userId: string) {
    return this.remote.removeProjectMember(projectId, validateMemberUserId(userId));
  }

  listComments(requirementId: string, query: Record<string, string | undefined>) {
    return this.remote.listComments(requirementId, query);
  }

  /** 正文与文件至少有一样（只带文件时正文可省略或为空）；文件至多 REQUIREMENT_COMMENT_MAX_FILES 个。 */
  createComment(requirementId: string, input: CreateCommentRequest) {
    const fileIds: unknown = input.fileIds;
    if (
      fileIds !== undefined &&
      (!Array.isArray(fileIds) ||
        fileIds.length > REQUIREMENT_COMMENT_MAX_FILES ||
        fileIds.some((id) => typeof id !== "string" || id.trim() === ""))
    ) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remote.validation.commentFilesInvalid);
    }
    const files = (fileIds ?? []) as string[];
    if (files.length === 0) {
      validateNonBlank(input.body, (t) => t.remote.validation.fields.commentBody, 4_000);
    } else if (input.body !== undefined && (typeof input.body !== "string" || input.body.length > 4_000)) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remote.validation.commentFilesInvalid);
    }
    return this.remote.createComment(requirementId, {
      ...(input.body === undefined ? {} : { body: input.body }),
      ...(files.length === 0 ? {} : { fileIds: files }),
    });
  }

  uploadCommentFile(input: Parameters<RequirementsRemoteClient["uploadCommentFile"]>[0]) {
    return this.remote.uploadCommentFile(input);
  }

  downloadCommentFile(fileId: string, options: Parameters<RequirementsRemoteClient["downloadCommentFile"]>[1]) {
    return this.remote.downloadCommentFile(fileId, options);
  }

  getCommentFile(fileId: string) {
    return this.remote.getCommentFile(fileId);
  }

  saveCommentFileAsAttachment(fileId: string) {
    return this.remote.saveCommentFileAsAttachment(fileId);
  }



  listAudit(query: ListAuditQuery) {
    return this.remote.listAudit(query);
  }

  listAttachments(requirementId: string) {
    return this.remote.listAttachments(requirementId);
  }

  listArtifactVersions(requirementId: string) {
    return this.remote.listArtifactVersions(requirementId);
  }

  getArtifactVersion(versionId: string) {
    return this.remote.getArtifactVersion(versionId);
  }

  uploadAttachment(input: {
    requirementId: string;
    body: AsyncIterable<Uint8Array>;
    contentType: string;
    contentLength?: string;
    attachmentSize?: string;
    idempotencyKey: string;
    signal: AbortSignal;
  }) {
    return this.remote.uploadAttachment(input);
  }

  downloadAttachment(attachmentId: string, signal: AbortSignal) {
    return this.remote.downloadAttachment(attachmentId, signal);
  }



  downloadArtifactVersionFile(
    versionId: string,
    fileId: string,
    signal: AbortSignal,
  ) {
    return this.remote.downloadArtifactVersionFile(versionId, fileId, signal);
  }


  deleteAttachment(input: { attachmentId: string }) {
    return this.remote.deleteAttachment(input);
  }

  openEvents(signal: AbortSignal) {
    return this.remote.openEvents(signal);
  }

  /** `locale` 是请求的语言，复验结论（verification.message）按它生成；不传时用中文。 */
  /** `locale`：复验结论（`verify`）用的语言。 */
  async listMappings(options: { verify?: boolean; locale: Locale }) {
    // 可用性灯只检查已保存的本机目录；不触网也不清理过期凭证，确保 verify=1
    // 严格是零副作用的本机只读操作。
    if (!options.verify) {
      await this.remote.me();
    }
    // 只列当前服务器的关联：换过服务器时，别的服务器的关联留着，换回去原样生效。
    const items = this.mappings.list(this.settings.getBaseUrl()).flatMap((mapping) => {
      const project = this.projects.getById(mapping.localProjectId);
      return project
        ? [
            {
              remoteProjectId: mapping.remoteProjectId,
              localProjectId: mapping.localProjectId,
              rootPath: project.rootPath,
              localProjectName: project.name,
              lastValidatedAt: mapping.lastValidatedAt,
            },
          ]
        : [];
    });
    if (!options.verify) {
      return items;
    }
    const t = messagesFor(options.locale);
    return await Promise.all(
      items.map(async (item) => ({
        ...item,
        verification: await verifyWorkspaceMappingPath(item.rootPath, t),
      })),
    );
  }

  async saveMapping(remoteProjectId: string, input: { rootPath?: unknown }) {
    if (!input || typeof input.rootPath !== "string") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.workspace.mapping.rootPathNotString);
    }
    // 先定下服务器再查项目：中途换了地址的话，查项目会落到新服务器上而查不到，不会把旧服务器的项目记到新服务器名下。
    const serverOrigin = this.requireConfiguredBaseUrl();
    const remoteProject = await this.remote.getProject(remoteProjectId);
    const rootPath = await validateWorkspacePath(input.rootPath);
    const rootPathKey = pathKey(rootPath);
    // 一个目录可以关联多个项目（选目录时告知，不拒绝，ADR-0004）：会话的所属项目建时就记下，不靠目录反查。
    const saved = await this.withMappingOperation(remoteProjectId, () =>
      this.database.transaction(() => {
        const existingProject = this.projects.getByRootPathKey(rootPathKey);
        if (existingProject?.state === "removed") {
          throw new ApiError(
            409,
            "WORKSPACE_MAPPING_CONFLICT",
            (t) => t.workspace.mapping.projectRemoved,
          );
        }
        const localProject =
          existingProject ??
          this.projects.create({
            name: normalizedLocalProjectName(remoteProject.name, rootPath),
            rootPath,
            rootPathKey,
          });
        return {
          record: this.mappings.save({
            remoteProjectId,
            localProjectId: localProject.id,
            serverOrigin,
          }),
          rootPath: localProject.rootPath,
          name: localProject.name,
        };
      })(),
    );
    return mappingView(saved.record, saved.rootPath, saved.name);
  }

  /** 纯本机操作：不向服务器查项目，项目已删除、没有权限或离线时也能解除。 */
  async removeMapping(remoteProjectId: string): Promise<void> {
    await this.withMappingOperation(remoteProjectId, () => {
      this.mappings.remove(remoteProjectId);
    });
  }

  /** `locale`：会话的语言（创建请求的语言），需求卡、规则与工具说明按它写。 */
  async createRequirementSession(
    requirementId: string,
    locale: Locale,
    start: SessionStartOptions = {},
    /** 与另一个会话的关系（接着做，多 Agent 协作 S7）。 */
    graph?: SessionGraphInput,
    /** 改写开场说明与工具（委派的子会话附角色说明、去掉委派工具，多 Agent 协作 S8）。 */
    adjustSetup?: (setup: SessionThreadSetup) => SessionThreadSetup,
    /** 会话标题（委派的子任务、评审会话另起名字）；不给时用需求标题。 */
    title?: string,
    /** 会话实际干活的目录（并行试做的 worktree，S10）；不给时在项目目录。 */
    workspacePath?: string,
  ) {
    this.sessions.checkStartOptions(start);
    const sessionContext = this.sessionContext;
    if (!sessionContext) {
      throw new ApiError(503, "DEPENDENCY_UNAVAILABLE", (t) => t.remote.requirementSessionUnavailable);
    }
    const located = await this.remote.getRequirement(requirementId);
    return this.withMappingOperation(located.projectId, async () => {
      const localProject = await this.requireValidatedLocalProject(located.projectId);
      // 先打水位线再读需求：开工以后的变化以水位线为分界，不会漏掉两次请求之间的改动。
      const auditAnchor = await sessionContext.captureAnchor(located.projectId, located.id);
      const requirement = await this.remote.getRequirement(requirementId);
      const baseSetup = await sessionContext.requirementSetup({
        locale,
        projectRoot: workspacePath ?? localProject.rootPath,
        notesRoot: localProject.rootPath,
        requirement,
      });
      const setup = adjustSetup === undefined ? baseSetup : adjustSetup(baseSetup);
      const session = await this.sessions.createFromRequirement(localProject.id, {
        locale,
        title: title ?? requirement.title,
        remoteProjectId: requirement.projectId,
        remoteRequirementId: requirement.id,
        requirementVersion: requirement.version,
        auditAnchor,
        requirementNumber: requirementNumberOf(requirement),
        setup,
        start,
        ...(graph === undefined ? {} : { graph }),
        ...(workspacePath === undefined ? {} : { workspacePath }),
      });
      this.onSessionCreated?.(session.id);
      return session;
    });
  }

  /**
   * 从 Lark 的一行开会话（需求看板接入 Lark X4；需求 4.5、R27；技术设计 4.2）：先建立或合并外部条目（LK-n），以本人身份读这一行
   * 组装需求卡；没登录、没权限等读不到时照样开工，需求卡只有标题与链接（R27）。目录与关联检查同需求会话。
   */
  async createLarkRecordSession(
    remoteProjectId: string,
    recordId: string,
    locale: Locale,
    start: SessionStartOptions = {},
    location: { baseToken?: string; tableId?: string } = {},
    extra: { title?: string; graph?: SessionGraphInput; adjustSetup?: (setup: SessionThreadSetup) => SessionThreadSetup; workspacePath?: string } = {},
  ) {
    this.sessions.checkStartOptions(start);
    const resolved = await this.resolveLarkRecord(remoteProjectId, recordId, location);
    return this.createExternalSession(resolved, locale, start, extra);
  }

  /**
   * 在 Lark 的一行下建讨论（需求看板接入 Lark X5，需求 4.7）：先建立或合并外部条目（R6、R7），再在云端建讨论。
   * 读不到这一行（没登录 Lark 等）照样建，锚点标题保留已有的快照。讨论不需要本机代码目录。
   */
  async createLarkRecordRoom(
    remoteProjectId: string,
    recordId: string,
    input: CreateExternalItemRoomRequest,
    location: { baseToken?: string; tableId?: string } = {},
  ): Promise<RoomDto> {
    const resolved = await this.resolveLarkRecord(remoteProjectId, recordId, location);
    return this.remote.createExternalItemRoom(resolved.target.externalItemId, input);
  }

  /**
   * Lark 的一行 → 外部条目（R6：按（项目、表、行）合并，没有就建）与读到的内容。看板配置、锚点在云端；读 Lark 以本人身份。
   * 读不到（Lark 那边的原因）不挡开工，记下原因；云端的错误照常报。
   */
  async resolveLarkRecord(remoteProjectId: string, recordId: string, location: { baseToken?: string; tableId?: string } = {}): Promise<ResolvedExternalTarget> {
    const lark = this.lark;
    if (lark === null) throw new ApiError(503, "DEPENDENCY_UNAVAILABLE", (t) => t.remote.requirementSessionUnavailable);
    if (!LARK_ID_PATTERN.test(recordId)) throw new ApiError(400, "VALIDATION_ERROR", (t) => t.lark.board.recordIdInvalid);
    for (const value of [location.baseToken, location.tableId]) {
      if (value !== undefined && !LARK_ID_PATTERN.test(value)) throw new ApiError(400, "VALIDATION_ERROR", (t) => t.lark.board.tableIdInvalid);
    }
    await this.remote.getProject(remoteProjectId);
    const config = (await this.remote.getExternalBoard(remoteProjectId)).board;
    const baseToken = location.baseToken ?? config?.baseToken;
    const tableId = location.tableId ?? config?.tableId;
    if (baseToken === undefined || tableId === undefined) throw new ApiError(409, "LARK_BOARD_NOT_CONFIGURED", (t) => t.lark.board.notConfigured);
    const fromCurrentTable = config !== null && config.baseToken === baseToken && config.tableId === tableId;
    const existing = await this.remote
      .listExternalItems(remoteProjectId, { baseToken, tableId })
      .then((response) => response.items.find((item) => item.recordId === recordId) ?? null)
      .catch(() => null);
    let record: LarkRecordDto | null = null;
    let readError: unknown = null;
    try {
      record = await lark.record(remoteProjectId, recordId, { baseToken, tableId });
    } catch (error) {
      // 读不到 Lark（没设置、没登录、需要重新登录、没权限、找不到、连不上……）：照样开工（R27）。
      if (!(error instanceof ApiError) || !error.code.startsWith("LARK_")) throw error;
      readError = error;
    }
    const site: LarkSite = (fromCurrentTable ? config.site : existing?.site) ?? config?.site ?? lark.appSite() ?? "lark";
    const url = record?.sharedUrl ?? existing?.url ?? (fromCurrentTable ? config.url : null) ?? larkTableFallbackUrl(site, baseToken, tableId);
    const item = await this.remote.ensureExternalItem(remoteProjectId, {
      source: "lark",
      site,
      baseToken,
      tableId,
      recordId,
      url,
      title: record?.title ?? "",
    });
    return {
      remoteProjectId,
      target: {
        externalItemId: item.id,
        number: item.number,
        title: record?.title.trim() ? record.title : item.titleSnapshot,
        site,
        baseToken,
        tableId,
        recordId,
      },
      record,
      readError,
      url,
    };
  }

  /** 在外部条目上开会话：需求卡 + Lark 工具；会话同时记所属项目与外部条目（K9）。 */
  async createExternalSession(
    resolved: ResolvedExternalTarget,
    locale: Locale,
    start: SessionStartOptions = {},
    extra: { title?: string; graph?: SessionGraphInput; adjustSetup?: (setup: SessionThreadSetup) => SessionThreadSetup; workspacePath?: string } = {},
  ) {
    this.sessions.checkStartOptions(start);
    const sessionContext = this.sessionContext;
    if (!sessionContext) {
      throw new ApiError(503, "DEPENDENCY_UNAVAILABLE", (t) => t.remote.requirementSessionUnavailable);
    }
    const { remoteProjectId, target } = resolved;
    return this.withMappingOperation(remoteProjectId, async () => {
      const localProject = await this.requireValidatedLocalProject(remoteProjectId);
      const baseSetup = await sessionContext.externalSetup({
        locale,
        projectRoot: extra.workspacePath ?? localProject.rootPath,
        notesRoot: localProject.rootPath,
        remoteProjectId,
        target,
        record: resolved.record,
        readError: resolved.readError,
        url: resolved.url,
      });
      const setup = extra.adjustSetup === undefined ? baseSetup : extra.adjustSetup(baseSetup);
      // 标题读不到（没登录 Lark、还没有标题快照）时用短代号，免得会话列表里只有「新会话」。
      const title = extra.title ?? (target.title.trim() !== "" ? target.title : target.number === null ? undefined : formatExternalItemNumber("lark", target.number));
      const session = await this.sessions.create(
        localProject.id,
        { purpose: "general", ...(title === undefined ? {} : { title: title.slice(0, 300) }), ...start },
        setup,
        {
          locale,
          remoteProjectId,
          externalItem: {
            externalItemId: target.externalItemId,
            externalItemNumber: target.number,
            titleSnapshot: target.title,
            site: target.site,
            baseToken: target.baseToken,
            tableId: target.tableId,
            recordId: target.recordId,
          },
          ...(extra.graph === undefined ? {} : { graph: extra.graph }),
          ...(extra.workspacePath === undefined ? {} : { workspacePath: extra.workspacePath }),
        },
      );
      // 协作记录（X5）：onSessionCreated 里报「开工」，报到这一行的外部条目上（AiActivityReporter 按会话找到外部条目）。
      this.onSessionCreated?.(session.id);
      return session;
    });
  }

  /** 已有外部条目（接着做、委派、评审）：以本人身份重读这一行组装需求卡，读不到照样开（不再建外部条目）。 */
  private async rereadExternal(remoteProjectId: string, target: ExternalToolTarget): Promise<ResolvedExternalTarget> {
    let record: LarkRecordDto | null = null;
    let readError: unknown = null;
    try {
      if (this.lark === null) throw new ApiError(503, "DEPENDENCY_UNAVAILABLE", (t) => t.remote.requirementSessionUnavailable);
      record = await this.lark.record(remoteProjectId, target.recordId, { baseToken: target.baseToken, tableId: target.tableId });
    } catch (error) {
      readError = error;
    }
    // 读不到这一行时照样给链接（R27）：锚点的链接，再不行用表的链接。
    const anchorUrl =
      record?.sharedUrl ??
      (await this.remote
        .listExternalItems(remoteProjectId, { baseToken: target.baseToken, tableId: target.tableId })
        .then((response) => response.items.find((item) => item.id === target.externalItemId)?.url ?? null)
        .catch(() => null));
    return { remoteProjectId, target, record, readError, url: anchorUrl ?? larkTableFallbackUrl(target.site, target.baseToken, target.tableId) };
  }

  /**
   * 远程需求 / 项目对应的本机项目（并行试做在它的目录上建 worktree，S10）。需求的给出编号与标题。
   * 没关联目录等问题与开会话时报的一样。
   */
  async localProjectFor(target: { remoteRequirementId: string } | { remoteProjectId: string } | { remoteProjectId: string; larkRecordId: string; baseToken?: string; tableId?: string }) {
    if ("larkRecordId" in target) {
      // 从 Lark 的一行发起的并行试做（X4）：标签用短代号「LK-n 标题」。
      const resolved = await this.resolveLarkRecord(target.remoteProjectId, target.larkRecordId, {
        ...(target.baseToken === undefined ? {} : { baseToken: target.baseToken }),
        ...(target.tableId === undefined ? {} : { tableId: target.tableId }),
      });
      const localProject = await this.requireValidatedLocalProject(target.remoteProjectId);
      return {
        localProject,
        remoteProjectId: target.remoteProjectId,
        requirement: null,
        external: { id: resolved.target.externalItemId, number: resolved.target.number, title: resolved.target.title },
      };
    }
    if ("remoteRequirementId" in target) {
      const requirement = await this.remote.getRequirement(target.remoteRequirementId);
      const localProject = await this.requireValidatedLocalProject(requirement.projectId);
      return { localProject, remoteProjectId: requirement.projectId, requirement: { id: requirement.id, number: requirementNumberOf(requirement), title: requirement.title } };
    }
    await this.remote.getProject(target.remoteProjectId);
    const localProject = await this.requireValidatedLocalProject(target.remoteProjectId);
    return { localProject, remoteProjectId: target.remoteProjectId, requirement: null };
  }

  /** `locale`：会话的语言（创建请求的语言）：没给标题时的默认名、项目卡与工具说明按它写。 */
  async createProjectSession(
    remoteProjectId: string,
    locale: Locale,
    start: SessionStartOptions = {},
    /** 接着做 / 委派（多 Agent 协作 S7 / S8）：沿用原会话的标题、记下关系、改写开场说明与工具。 */
    extra: { title?: string; graph?: SessionGraphInput; adjustSetup?: (setup: SessionThreadSetup) => SessionThreadSetup; workspacePath?: string } = {},
  ) {
    this.sessions.checkStartOptions(start);
    await this.remote.getProject(remoteProjectId);
    return this.withMappingOperation(remoteProjectId, async () => {
      const localProject = await this.requireValidatedLocalProject(remoteProjectId);
      const baseSetup =
        (await this.sessionContext?.projectSetup({
          locale,
          projectRoot: extra.workspacePath ?? localProject.rootPath,
          remoteProjectId,
        })) ?? {};
      const setup = extra.adjustSetup === undefined ? baseSetup : extra.adjustSetup(baseSetup);
      const session = await this.sessions.create(
        localProject.id,
        { purpose: "general", ...(extra.title === undefined ? {} : { title: extra.title }), ...start },
        setup,
        { locale, remoteProjectId, ...(extra.graph === undefined ? {} : { graph: extra.graph }), ...(extra.workspacePath === undefined ? {} : { workspacePath: extra.workspacePath }) },
      );
      this.onSessionCreated?.(session.id);
      return session;
    });
  }

  /**
   * 交给另一个 Agent 接着做（多 Agent 协作 S7，需求 4.2）：在原会话的需求 / 项目 / 本机项目下开一个新会话，
   * 记下「接续自」关系（根会话沿用原会话的根）。新会话的首条消息由界面预填「接着 @原会话 继续：」，用户确认后发出。
   */
  async continueSession(sourceId: string, locale: Locale, start: SessionStartOptions = {}) {
    const source = this.sessions.record(sourceId);
    if (source.state === "deleted") {
      throw new ApiError(404, "NOT_FOUND", (t) => t.session.notFound);
    }
    if (source.kind !== "normal") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.roomTaskNotContinuable);
    }
    // 接着做沿用原会话的分工（主理与执行 4.12），请求里另选了就按请求的。
    const inherited: SessionStartOptions =
      start.workMode === undefined && source.workMode === "lead" ? { ...start, workMode: "lead", workerAgentIds: source.workerAgentIds ?? [] } : start;
    return this.createRelatedSession(source, locale, inherited, "continue");
  }

  /**
   * 在原会话的需求 / 项目 / 本机项目下开一个有关系的新会话（接着做、委派，多 Agent 协作 S7 / S8）：
   * 根会话沿用原会话的根；委派的子会话在开场说明后附角色说明、不挂委派工具（深度 1，R2）。
   * 原会话在独立工作目录（并行试做的 worktree，S10）里干活时，新会话也在那里，不回到项目目录。
   */
  async createRelatedSession(
    source: SessionRecord,
    locale: Locale,
    start: SessionStartOptions,
    relation: "continue" | "delegate" | "review",
    options: {
      title?: string;
      role?: string;
      dropTools?: (name: string) => boolean;
      addTools?: RuntimeToolSpec[];
      /** 新会话在这个目录干活（委派的独立工作目录，主理与执行 ADR-0030）；不给就跟原会话同一个目录。 */
      workspacePath?: string;
    } = {},
  ) {
    const graph: SessionGraphInput = { parentSessionId: source.id, rootSessionId: source.rootSessionId ?? source.id, relation };
    // 委派的子会话、评审不带「工作方式」的规则（分级与确认由发起的会话负责）；接着做是人换一个 Agent 继续，照带。
    const adjustSetup = (setup: SessionThreadSetup): SessionThreadSetup => adjustThreadSetup(setup, { ...options, dropPlaybook: relation !== "continue" });
    // 接着做沿用原会话的名字；原会话还是默认名或第一条消息的占位名时不抄（抄了就定死、跟不上原会话之后起好的名），
    // 新会话按自己的第一条消息起名（需求「会话自动命名」4.1）。
    const title = options.title ?? (source.titleSource === "default" || source.titleSource === "first_message" ? undefined : source.title);
    const workspacePath = options.workspacePath ?? source.workspacePath ?? undefined;
    // 工作目录删了（并行试做清理过）：新会话没有目录可用，开线程会失败，先说清楚。
    if (workspacePath !== undefined && !existsSync(workspacePath)) throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.workspaceGone);
    const context = this.sessionContext?.toolContext(source.id) ?? null;
    if (context?.requirement) {
      return this.createRequirementSession(context.requirement.remoteRequirementId, locale, start, graph, adjustSetup, options.title, workspacePath);
    }
    if (context?.external) {
      // 从 Lark 行开的会话接着做 / 委派 / 评审：仍挂这一行（X4）。
      const resolved = await this.rereadExternal(context.remoteProjectId, context.external);
      return this.createExternalSession(resolved, locale, start, { ...(title === undefined ? {} : { title }), graph, adjustSetup, ...(workspacePath === undefined ? {} : { workspacePath }) });
    }
    if (context !== null) {
      return this.createProjectSession(context.remoteProjectId, locale, start, { ...(title === undefined ? {} : { title }), graph, adjustSetup, ...(workspacePath === undefined ? {} : { workspacePath }) });
    }
    // 没关联 SuDuo 项目的本机会话：同一本机项目下开（没有 SuDuo 工具，只带角色说明）。
    this.sessions.checkStartOptions(start);
    const session = await this.sessions.create(
      source.projectId,
      { ...(title === undefined ? {} : { title }), purpose: source.purpose, ...start },
      adjustSetup({}),
      { locale, graph, ...(workspacePath === undefined ? {} : { workspacePath }) },
    );
    this.onSessionCreated?.(session.id);
    return session;
  }

  async listProjectSessions(remoteProjectId: string) {
    await this.remote.getProject(remoteProjectId);
    return this.withMappingOperation(remoteProjectId, async () => {
      await this.requireValidatedLocalProject(remoteProjectId);
      const references = new Map(
        this.sessionRefs
          .listByRemoteProjectId(remoteProjectId)
          .map((reference) => [reference.sessionId, reference]),
      );
      // 按会话记下的所属项目列，不按当前关联的目录：项目换过目录时，以前目录里的会话也在。
      const externalRefs = this.lark?.externalRefs ?? null;
      return this.sessions
        .listForRemoteProject(remoteProjectId, { state: "active", limit: 100 })
        .items.map((session) => {
          const reference = references.get(session.id);
          const external = externalRefs?.getBySessionId(session.id) ?? null;
          return {
            session,
            // 从 Lark 行开的会话（X4）：开工对话框据此找「这一行已有的会话」。
            externalItem:
              external === null
                ? null
                : ({
                    externalItemId: external.externalItemId,
                    number: external.externalItemNumber,
                    title: external.titleSnapshot === "" ? null : external.titleSnapshot,
                    recordId: external.recordId,
                    baseToken: external.baseToken,
                    tableId: external.tableId,
                  } satisfies SessionListExternalItemDto),
            requirement:
              reference === undefined
                ? null
                : {
                    remoteRequirementId: reference.remoteRequirementId,
                    requirementVersion: reference.requirementVersion,
                    contextMode: reference.contextMode,
                    createdAt: reference.createdAt,
                  },
          };
        });
    });
  }

  /** 远程 DTO 原样保留，只追加本机会话数；远程服务本身不知道本机会话。 */
  private withLocalSessionCounts<T extends RequirementDto>(
    items: readonly T[],
  ): Array<T & RequirementLocalFields> {
    const counts = this.sessionRefs.countLiveSessionsByRequirementIds(
      items.map((item) => item.id),
    );
    return items.map((item) => ({
      ...item,
      localSessionCount: counts.get(item.id) ?? 0,
    }));
  }

  private withLocalSessionCount<T extends RequirementDto>(
    item: T,
  ): T & RequirementLocalFields {
    const [withCount] = this.withLocalSessionCounts([item]);
    return withCount ?? { ...item, localSessionCount: 0 };
  }

  private requireConfiguredBaseUrl(): string {
    const baseUrl = this.settings.getBaseUrl();
    if (!baseUrl) {
      throw new ApiError(409, "REMOTE_SERVICE_NOT_CONFIGURED", (t) => t.remote.notConfiguredShort);
    }
    return baseUrl;
  }

  private saveRemoteSession(session: AuthSessionDto, requestBaseUrl: string) {
    const baseUrl = this.requireConfiguredBaseUrl();
    if (baseUrl !== requestBaseUrl) {
      throw new ApiError(
        409,
        "AUTH_INVALID",
        (t) => t.remote.baseUrlChangedSignInAgain,
      );
    }
    this.credentials.save({
      baseUrl,
      accessToken: session.accessToken,
      expiresAt: session.expiresAt,
      user: session.user,
    });
    this.onRemoteConnectionChanged?.();
    return { user: session.user, expiresAt: session.expiresAt };
  }

  private async requireValidatedLocalProject(remoteProjectId: string) {
    const mapping = this.mappings.getByRemoteProjectId(remoteProjectId);
    if (!mapping) {
      throw new ApiError(
        409,
        "WORKSPACE_MAPPING_REQUIRED",
        (t) => t.workspace.mapping.missing,
        { remoteProjectId },
      );
    }
    const localProject = this.projects.getById(mapping.localProjectId);
    if (!localProject || localProject.state !== "active") {
      throw new ApiError(
        409,
        "WORKSPACE_MAPPING_REQUIRED",
        (t) => t.workspace.mapping.invalid,
        { remoteProjectId },
      );
    }
    const validatedRootPath = await validateWorkspacePath(localProject.rootPath);
    if (pathKey(validatedRootPath) !== localProject.rootPathKey) {
      throw new ApiError(
        409,
        "WORKSPACE_MAPPING_REQUIRED",
        (t) => t.workspace.mapping.changed,
        { remoteProjectId },
      );
    }
    this.mappings.touchValidated(remoteProjectId);
    return localProject;
  }

  private async withMappingOperation<T>(
    remoteProjectId: string,
    operation: () => T | Promise<T>,
  ): Promise<T> {
    const previous = this.mappingOperations.get(remoteProjectId) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.catch(() => undefined).then(() => current);
    this.mappingOperations.set(remoteProjectId, queued);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (this.mappingOperations.get(remoteProjectId) === queued) {
        this.mappingOperations.delete(remoteProjectId);
      }
    }
  }
}

async function validateWorkspacePath(input: string): Promise<string> {
  if (!input.trim() || input.includes("\0") || (!isAbsolute(input) && !win32.isAbsolute(input))) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.workspace.mapping.rootPathNotAbsolute);
  }
  let resolved: string;
  try {
    resolved = await realpath(input);
    const information = await stat(resolved);
    if (!information.isDirectory()) throw new Error("not a directory");
    await access(resolved, constants.R_OK | constants.W_OK | constants.X_OK);
  } catch (error) {
    throw new ApiError(
      400,
      "VALIDATION_ERROR",
      (t) => t.workspace.mapping.rootPathNotAccessible,
      undefined,
      { cause: error },
    );
  }
  return resolved;
}

function validateRegister(input: RegisterRequest): void {
  validateLogin(input);
  validateNonBlank(input.displayName, (t) => t.remote.validation.fields.displayName, 80);
}

function validateLogin(input: LoginRequest): void {
  validateNonBlank(input.loginName, (t) => t.remote.validation.fields.loginName, 64);
  if (input.loginName.length < 3 || !/^[A-Za-z0-9._-]+$/u.test(input.loginName)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remote.validation.loginNameInvalid);
  }
  if (typeof input.password !== "string" || input.password.length < 1 || input.password.length > 128) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remote.validation.passwordLengthInvalid);
  }
}

function validateChangePassword(input: ChangePasswordRequest): void {
  if (typeof input.currentPassword !== "string" || input.currentPassword.length < 1 || input.currentPassword.length > 128) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remote.validation.currentPasswordInvalid);
  }
  if (typeof input.newPassword !== "string" || input.newPassword.length < 8 || input.newPassword.length > 128) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remote.validation.newPasswordLengthInvalid);
  }
}

/** label 是字段名（按请求语言取）。 */
function validateNonBlank(
  value: unknown,
  label: (t: ServerMessages) => string,
  maximum: number,
): asserts value is string {
  if (typeof value !== "string" || value.trim() === "" || value.length > maximum) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remote.validation.lengthOutOfRange(label(t), maximum));
  }
}

/** 描述允许为空字符串（Markdown，可空）。 */
function validateSummary(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length > 4_000) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remote.validation.summaryTooLong);
  }
}

/** 负责人：用户 id 或 null（清空）；用户是否存在由远程服务判定。 */
function validateAssigneeId(value: unknown): asserts value is string | null {
  if (value !== null && (typeof value !== "string" || value.trim() === "" || value.length > 64)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remote.validation.assigneeInvalid);
  }
}

/** 成员的用户 id：非空、不超过 64 字的字符串（是否存在由云端判断）。 */
function validateMemberUserId(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > 64) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remote.validation.memberUserInvalid);
  }
  return value;
}

/** 成员角色：管理员或成员（ADR-0024 两档）。 */
function validateMemberRole(value: unknown): ProjectRole {
  if (!(PROJECT_ROLES as readonly unknown[]).includes(value)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remote.validation.memberRoleInvalid);
  }
  return value as ProjectRole;
}

/** 优先级：四档之一或 null（清空）。 */
function validatePriority(value: unknown): asserts value is RequirementPriority | null {
  if (value !== null && !(REQUIREMENT_PRIORITIES as readonly unknown[]).includes(value)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remote.validation.priorityInvalid);
  }
}

function normalizedLocalProjectName(remoteName: string, rootPath: string): string {
  return remoteName.trim().slice(0, 200) || basename(rootPath).slice(0, 200);
}

function mappingView(mapping: WorkspaceMappingRecord, rootPath: string, localProjectName: string) {
  return {
    remoteProjectId: mapping.remoteProjectId,
    localProjectId: mapping.localProjectId,
    rootPath,
    localProjectName,
    lastValidatedAt: mapping.lastValidatedAt,
  };
}

/**
 * 需求编号（项目内递增）。旧版需求服务的 DTO 没有该字段时为 null；用结构读取，
 * 同一份代码在有无 number 字段的契约版本下都成立。
 */
function requirementNumberOf(requirement: object): number | null {
  const value = (requirement as { number?: unknown }).number;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
}

/**
 * 有关系的会话的开场：在开场说明后附角色说明，去掉不给它的工具、加上只给它的工具（委派的子会话 S8、评审会话 S9；
 * 线程重建时同样套用）。没有 SuDuo 工具的会话（没关联项目）不加工具。
 *
 * `dropPlaybook`（K3）：委派的子会话、评审、并行试做不带项目「工作方式」的规则，也不挂内置的流程 Skill——那几条
 *（先写文档等人确认、拿不准就问人）是说给和人对话的会话听的：子会话的对话方是发起的 Agent，会停下来等一个不会来的确认；
 * 评审只读；试做的每一版都先写一份文档再停下就比不了实现。记下的档位跟着改成轻量（挂 Skill 时按它）。
 */
export function adjustThreadSetup(
  setup: SessionThreadSetup,
  options: { role?: string; dropTools?: (name: string) => boolean; addTools?: RuntimeToolSpec[]; dropPlaybook?: boolean },
): SessionThreadSetup {
  const kept = setup.dynamicTools === undefined || options.dropTools === undefined ? setup.dynamicTools : setup.dynamicTools.filter((tool) => !options.dropTools!(tool.name));
  const tools = kept === undefined || options.addTools === undefined ? kept : [...kept, ...options.addTools.filter((tool) => !kept.some((existing) => existing.name === tool.name))];
  // 项目记忆的写工具被去掉的会话（委派子会话、评审、试做，ADR-0028 R7）：开场里「什么时候记」那条换成「这里只能读」。
  const hadMemoryWrite = (setup.dynamicTools ?? []).some((tool) => isSuDuoMemoryWriteToolName(tool.name));
  const keepsMemoryWrite = (kept ?? []).some((tool) => isSuDuoMemoryWriteToolName(tool.name));
  const original = setup.developerInstructions ?? "";
  const withoutRules = options.dropPlaybook === true ? withoutPlaybookRules(original) : original;
  const instructions = hadMemoryWrite && !keepsMemoryWrite ? memoryRuleReadOnly(withoutRules) : withoutRules;
  const opening = options.dropPlaybook === true && setup.opening?.playbook === "docs" ? { ...setup.opening, playbook: "light" as const } : setup.opening;
  return {
    ...setup,
    ...(opening === undefined ? {} : { opening }),
    ...(instructions === (setup.developerInstructions ?? "") ? {} : { developerInstructions: instructions }),
    ...(options.role === undefined
      ? {}
      : { developerInstructions: [instructions, options.role].filter((text) => text !== "").join("\n\n") }),
    ...(tools === undefined ? {} : { dynamicTools: tools }),
  };
}

/** 把开场里「工作方式」一段去掉（哪种语言写的就去掉哪种语言的）。 */
function withoutPlaybookRules(instructions: string): string {
  for (const t of allMessages()) {
    const block = playbookLines(t).join("\n");
    // 取最后一处：内置的这一段在项目 AI 规范之后；团队自己的规范里就算逐字抄了一份，去掉的也不该是它。
    const at = instructions.lastIndexOf(`\n${block}`);
    if (at >= 0) return instructions.slice(0, at) + instructions.slice(at + block.length + 1);
  }
  return instructions;
}

/** 把开场里项目记忆的「什么时候记」换成「这个会话里只能读」（哪种语言写的就换成哪种语言的）。 */
function memoryRuleReadOnly(instructions: string): string {
  for (const t of allMessages()) {
    for (const rule of [t.memory.prompt.rule, t.memory.prompt.ruleOnRequest]) {
      if (instructions.includes(rule)) return instructions.replace(rule, t.memory.prompt.ruleReadOnly);
    }
  }
  return instructions;
}
