import { randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type {
  RemoteAccessCloudflaredInfo,
  RemoteAccessConflict,
  RemoteAccessDnsRecord,
  RemoteAccessInstallInfo,
  RemoteAccessLoginResponse,
  RemoteAccessState,
  RemoteAccessStatus,
  RemoteAccessTunnelRequest,
  RemoteAccessTunnelResponse,
  RemoteAccessUnbindResponse,
} from "@suduo/client-contracts";
import { ApiError } from "../api-error.js";
import type { AgentExec } from "../agents/agent-exec.js";
import type { RemoteAccessSettings, SettingsService } from "../settings-service.js";
import {
  CloudflaredCommandError,
  createCloudflaredTunnel,
  deleteCloudflaredTunnel,
  probeCloudflared,
  routeCloudflaredDns,
  startCloudflaredLogin,
  type CloudflaredLoginHandle,
} from "./cloudflared.js";
import { TunnelSupervisor, type TunnelSupervisorOptions } from "./tunnel-supervisor.js";
import { CloudflaredInstallError, MANAGED_CLOUDFLARED_NAME, installCloudflared } from "./cloudflared-install.js";
import type { ProxyFetch } from "../../infrastructure/http/proxy-fetch.js";

/** cloudflared tunnel login 默认约 8 分钟过期。 */
const LOGIN_TTL_MS = 8 * 60_000;
/**
 * 刚装好的 cloudflared 第一次运行时，macOS 会先做安全扫描（约 40MB 的文件可能超过平时 10 秒的检测时限），
 * 所以装完后的检测放宽超时，失败再试一次。
 */
const POST_INSTALL_VERIFY_TIMEOUT_MS = 60_000;
const POST_INSTALL_VERIFY_ATTEMPTS = 2;
/**
 * 最小隔离配置（不能是空文件，否则 cloudflared 报错）：避免读到用户自己的 ~/.cloudflared/config.yml。
 * 连接协议固定 HTTP/2：默认的 QUIC 走 UDP 7844，本机代理（TUN 模式）常把它挡掉，cloudflared 要反复重试约 2.5 分钟
 * 才退回 HTTP/2（2026-12-03 实测）；HTTP/2 走 TCP，一般网络都通，SuDuo 的流量用它足够。
 */
const MINIMAL_CLOUDFLARED_CONFIG = "no-autoupdate: true\nprotocol: http2\n";
const DOH_TIMEOUT_MS = 5_000;
const DOH_QUERY_TYPES = ["A", "AAAA", "CNAME"] as const;
const DNS_TYPE_NAMES: Readonly<Record<number, string>> = {
  1: "A",
  28: "AAAA",
  5: "CNAME",
};

/**
 * 远程访问生命周期事件（下一片用来清空配对与设备会话、首次建隧道自动生成访问密钥）：
 * - `tunnel-created`：首次建立隧道成功
 * - `hostname-changed`：隧道绑定的域名发生变更
 * - `disabled`：远程访问开关被关闭
 * - `unbound`：解除 Cloudflare 绑定
 */
export type RemoteAccessLifecycleEvent =
  | { type: "tunnel-created"; hostname: string }
  | { type: "hostname-changed"; previousHostname: string; hostname: string }
  | { type: "disabled" }
  | { type: "unbound"; hostname: string | null };

export interface RemoteAccessDeferOptions {
  /**
   * 远程发起且会断开当前隧道的操作（关掉、改域名、解除绑定）传入：
   * 设置、配对清理与事件先同步完成，停/重启看护进程与远端删隧道留到 HTTP 响应发完后执行。
   */
  deferTunnelWork?: (work: () => Promise<void>) => void;
  /** 延迟任务的结果日志（例如远端删隧道是否成功）。 */
  log?: {
    info(obj: Record<string, unknown>, msg: string): void;
    warn(obj: Record<string, unknown>, msg: string): void;
    error(obj: Record<string, unknown>, msg: string): void;
  };
}

export interface RemoteAccessServiceOptions {
  settings: SettingsService;
  /** 本机 secrets 目录；会在其下创建 `cloudflared/` 存放证书与隧道凭据。 */
  secretsDir: string;
  /** 一键安装 cloudflared 放在这里（数据目录下的 tools/cloudflared）；不给就不提供一键安装。 */
  toolsDir?: string;
  /** 一键安装下载用的出网 fetch（跟随「网络代理」设置）。 */
  downloadFetch?: () => ProxyFetch;
  /** 测试可替换安装过程。 */
  installCloudflared?: typeof installCloudflared;
  /** 启动 cloudflared 子进程所用的基础环境变量。 */
  env?: () => NodeJS.ProcessEnv;
  /** 测试可注入假命令执行器。 */
  exec?: AgentExec;
  /** 测试可限制可执行文件判定，避免误触本机已装的真实 cloudflared。 */
  isExecutable?: (candidate: string) => boolean;
  /** 测试可注入假 DoH fetch。 */
  fetch?: typeof fetch;
  /** 测试可覆盖当前时间。 */
  now?: () => number;
  /** 测试可覆盖登录流程超时与终止宽限。 */
  loginUrlTimeoutMs?: number;
  loginProcessTimeoutMs?: number;
  /** 看护进程可覆盖退避与终止宽限（便于测试加速）。 */
  supervisorOptions?: Omit<TunnelSupervisorOptions, "env" | "onStateChange">;
}

interface ActiveLogin {
  url: string;
  expiresAt: string;
  handle: CloudflaredLoginHandle;
}

/**
 * 远程访问门面服务：
 * - 持有 cloudflared 检测结果、进行中的登录态与隧道看护状态，状态变化时通知订阅者。
 * - 管理 `secrets/cloudflared/` 下的证书与隧道凭据（目录 700、文件 600）。
 * - 导出 `remoteHost()` 供下一片的访问守卫使用，导出生命周期事件供下一片清理配对。
 */
export class RemoteAccessService {
  private readonly settings: SettingsService;
  private readonly cloudflaredDir: string;
  private readonly configPath: string;
  private readonly certPath: string;
  private readonly credentialsPath: string;
  private readonly loginHomeDir: string;
  private readonly envProvider: () => NodeJS.ProcessEnv;
  private readonly exec: AgentExec | undefined;
  private readonly isExecutable: ((candidate: string) => boolean) | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly loginUrlTimeoutMs: number | undefined;
  private readonly loginProcessTimeoutMs: number | undefined;
  private readonly supervisor: TunnelSupervisor;
  private readonly toolsDir: string | null;
  private readonly downloadFetch: (() => ProxyFetch) | null;
  private readonly install: typeof installCloudflared;
  private installState: RemoteAccessInstallInfo | null = null;

  private detected = false;
  private cloudflared: RemoteAccessCloudflaredInfo | null = null;
  private activeLogin: ActiveLogin | null = null;
  private startingLogin: Promise<RemoteAccessLoginResponse> | null = null;
  /** 登录代次：unbind() / close() 递增，等授权链接期间被取消时拿到 handle 立刻 cancel 并删 home。 */
  private loginGeneration = 0;
  /** 建完隧道但 route dns 冲突尚未保存设置时，记住已建好的隧道 ID，overwrite 重试时复用。 */
  private pendingTunnelId: string | null = null;
  private port: number | null = null;
  private closed = false;
  private readonly deferredCertPaths = new Set<string>();

  private readonly stateListeners = new Set<(state: RemoteAccessState) => void>();
  private readonly eventListeners = new Set<(event: RemoteAccessLifecycleEvent) => void>();
  private readonly closeListeners = new Set<() => void>();
  private lastBroadcastJson: string | null = null;

  constructor(options: RemoteAccessServiceOptions) {
    this.settings = options.settings;
    this.cloudflaredDir = resolve(options.secretsDir, "cloudflared");
    this.configPath = resolve(this.cloudflaredDir, "config.yml");
    this.certPath = resolve(this.cloudflaredDir, "cert.pem");
    this.credentialsPath = resolve(this.cloudflaredDir, "tunnel.json");
    this.loginHomeDir = resolve(this.cloudflaredDir, "home");
    this.envProvider = options.env ?? (() => process.env);
    this.toolsDir = options.toolsDir ?? null;
    this.downloadFetch = options.downloadFetch ?? null;
    this.install = options.installCloudflared ?? installCloudflared;
    this.exec = options.exec;
    this.isExecutable = options.isExecutable;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    this.loginUrlTimeoutMs = options.loginUrlTimeoutMs;
    this.loginProcessTimeoutMs = options.loginProcessTimeoutMs;
    this.supervisor = new TunnelSupervisor({
      ...options.supervisorOptions,
      env: this.envProvider,
      onStateChange: () => this.notifyStateChange(),
    });
  }

  /**
   * 当前允许远程访问的域名：仅在开关开启且隧道处于 connecting / connected 时返回域名，否则返回 null。
   * 供下一片（访问守卫 / Host 校验）使用。
   */
  remoteHost(): string | null {
    // 访问检查每个请求都会调，只看内存里的设置和看护状态，不碰磁盘。
    const stored = this.settings.remoteAccess();
    if (stored?.enabled !== true || stored.hostname === null) return null;
    const status = this.supervisor.snapshot().status;
    return status === "connecting" || status === "connected" ? stored.hostname : null;
  }

  /** 同步获取当前状态快照（不触发外部命令检测）。 */
  snapshot(): RemoteAccessState {
    const stored = this.settings.remoteAccess();
    const enabled = stored?.enabled ?? false;
    const hostname = stored?.hostname ?? null;
    const hasCert = existsSync(this.certPath);
    const hasTunnel = this.hasConfiguredTunnel(stored);
    const supervisorState = this.supervisor.snapshot();

    let status: RemoteAccessStatus;
    let error: RemoteAccessState["error"] = null;
    if (this.cloudflared === null) {
      status = "not_installed";
    } else if (!hasTunnel && !hasCert) {
      status = "signed_out";
    } else if (!hasTunnel && hasCert) {
      status = "no_tunnel";
    } else if (!enabled) {
      status = "off";
    } else if (supervisorState.status === "connected") {
      status = "connected";
    } else if (supervisorState.status === "error") {
      status = "error";
      error = {
        message: supervisorState.message,
        recentOutput: supervisorState.recentOutput,
      };
    } else {
      status = "connecting";
    }

    return {
      status,
      enabled,
      hostname,
      cloudflared: this.cloudflared === null ? null : { ...this.cloudflared },
      install: this.installState === null ? null : { ...this.installState },
      login:
        this.activeLogin === null
          ? null
          : { url: this.activeLogin.url, expiresAt: this.activeLogin.expiresAt },
      error,
    };
  }

  /** 获取当前状态；若尚未检测过 cloudflared，先检测一次。 */
  async getState(): Promise<RemoteAccessState> {
    if (!this.detected) {
      await this.detectCloudflared();
    }
    return this.snapshot();
  }

  /** 订阅状态变化（供 SSE 推送）。返回取消订阅函数。 */
  subscribeState(listener: (state: RemoteAccessState) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  /** 订阅域名变更、关闭、解除三类生命周期事件（下一片用来清配对）。返回取消订阅函数。 */
  subscribeEvents(listener: (event: RemoteAccessLifecycleEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  /** 订阅服务关闭通知（SSE 路由用来立即释放连接）。 */
  onClose(listener: () => void): () => void {
    if (this.closed) {
      listener();
      return () => undefined;
    }
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  /** 本机 HTTP 服务监听就绪后调用：记录实际端口，若开关已开且已有隧道则自动拉起。 */
  async onServerListen(port: number): Promise<void> {
    this.port = port;
    await this.detectCloudflared();
    if (this.closed) return;
    await this.syncSupervisor();
    this.notifyStateChange();
  }

  /** 设置或清除手动指定的 cloudflared 路径并重新检测。 */
  async setCloudflaredPath(path: string | null): Promise<RemoteAccessState> {
    if (path !== null && typeof path !== "string") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remoteAccess.cloudflaredPathInvalid);
    }
    const normalized = path === null || path.trim() === "" ? null : path.trim();
    const current = this.settings.remoteAccess();
    const next: RemoteAccessSettings | null =
      current === null && normalized === null
        ? null
        : {
            enabled: current?.enabled ?? false,
            hostname: current?.hostname ?? null,
            tunnelId: current?.tunnelId ?? null,
            cloudflaredPath: normalized,
          };
    this.settings.setRemoteAccess(next);
    await this.detectCloudflared();
    if (!this.closed) {
      await this.syncSupervisor();
    }
    this.notifyStateChange();
    return this.snapshot();
  }

  /**
   * 一键安装 cloudflared：在后台下载官方发布、核对 SHA256、放进数据目录，进度经状态推送；
   * 立即返回当前状态（下载要一会儿，不让请求一直挂着）。已经在装时不重复开始。
   */
  async installCloudflaredTool(): Promise<RemoteAccessState> {
    if (this.toolsDir === null || this.downloadFetch === null) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remoteAccess.installUnavailable);
    }
    if (this.installState?.status !== "installing") {
      this.installState = { status: "installing" };
      this.notifyStateChange();
      const toolsDir = this.toolsDir;
      const fetchImpl = this.downloadFetch();
      void (async () => {
        try {
          await this.install({ installDir: toolsDir, fetch: fetchImpl });
          // 检测完成前保持「安装中」，免得界面在检测期间先回到「没找到」。
          let failure: string | null = null;
          for (let attempt = 0; attempt < POST_INSTALL_VERIFY_ATTEMPTS && !this.closed; attempt += 1) {
            failure = await this.detectCloudflared(POST_INSTALL_VERIFY_TIMEOUT_MS);
            if (this.cloudflared !== null) break;
          }
          // 装上了但跑不起来（版本命令失败）也算失败，免得界面停在「没找到」又没有原因；带上具体原因便于排查。
          if (this.cloudflared === null) {
            const path = join(toolsDir, MANAGED_CLOUDFLARED_NAME);
            this.installState = { status: "failed", reason: "verify_failed", detail: failure === null ? path : `${path}\n${failure}` };
          } else {
            this.installState = null;
          }
          if (!this.closed) await this.syncSupervisor();
        } catch (cause) {
          this.installState =
            cause instanceof CloudflaredInstallError
              ? { status: "failed", reason: cause.reason, detail: cause.message }
              : { status: "failed", reason: "extract_failed", detail: cause instanceof Error ? cause.message : String(cause) };
        }
        this.notifyStateChange();
      })();
    }
    return this.snapshot();
  }

  /** 发起 Cloudflare 登录；已有登录在进行时直接返回同一个链接。 */
  async startLogin(): Promise<RemoteAccessLoginResponse> {
    const generation = this.loginGeneration;
    if (!this.detected) {
      await this.detectCloudflared();
    }
    if (this.closed || generation !== this.loginGeneration) {
      throw new ApiError(503, "REMOTE_ACCESS_COMMAND_FAILED", (t) =>
        t.remoteAccess.loginFailed(this.closed ? "service closed" : "login cancelled"),
      );
    }
    if (this.cloudflared === null) {
      throw new ApiError(400, "REMOTE_ACCESS_NOT_INSTALLED", (t) => t.remoteAccess.notInstalled);
    }
    if (this.activeLogin !== null) {
      return { url: this.activeLogin.url, expiresAt: this.activeLogin.expiresAt };
    }
    if (this.startingLogin !== null) {
      return this.startingLogin;
    }

    const executablePath = this.cloudflared.path;
    const promise = (async (): Promise<RemoteAccessLoginResponse> => {
      this.ensurePrivateDir(this.cloudflaredDir);
      rmSync(this.loginHomeDir, { recursive: true, force: true });
      this.ensurePrivateDir(this.loginHomeDir);

      let handle: CloudflaredLoginHandle;
      try {
        handle = await startCloudflaredLogin({
          executablePath,
          loginHomeDir: this.loginHomeDir,
          env: this.envProvider(),
          ...(this.loginUrlTimeoutMs === undefined ? {} : { urlTimeoutMs: this.loginUrlTimeoutMs }),
          ...(this.loginProcessTimeoutMs === undefined
            ? {}
            : { processTimeoutMs: this.loginProcessTimeoutMs }),
        });
      } catch (error) {
        if (generation === this.loginGeneration) {
          rmSync(this.loginHomeDir, { recursive: true, force: true });
        }
        const detail = error instanceof Error ? error.message : String(error);
        throw new ApiError(502, "REMOTE_ACCESS_COMMAND_FAILED", (t) => t.remoteAccess.loginFailed(detail));
      }

      if (this.closed || generation !== this.loginGeneration) {
        await handle.cancel();
        if (this.startingLogin === null && this.activeLogin === null) {
          rmSync(this.loginHomeDir, { recursive: true, force: true });
        }
        throw new ApiError(503, "REMOTE_ACCESS_COMMAND_FAILED", (t) =>
          t.remoteAccess.loginFailed(this.closed ? "service closed" : "login cancelled"),
        );
      }

      const expiresAt = new Date(this.now() + LOGIN_TTL_MS).toISOString();
      const entry: ActiveLogin = { url: handle.url, expiresAt, handle };
      this.activeLogin = entry;
      this.notifyStateChange();

      void handle.done.then((result) => {
        if (this.activeLogin !== entry) {
          return;
        }
        this.activeLogin = null;
        const producedCert = join(this.loginHomeDir, ".cloudflared", "cert.pem");
        if (result.exitCode === 0 && existsSync(producedCert)) {
          this.ensurePrivateDir(this.cloudflaredDir);
          movePrivateFile(producedCert, this.certPath);
        }
        rmSync(this.loginHomeDir, { recursive: true, force: true });
        this.notifyStateChange();
      });

      return { url: entry.url, expiresAt: entry.expiresAt };
    })();

    this.startingLogin = promise;
    try {
      return await promise;
    } finally {
      if (this.startingLogin === promise) {
        this.startingLogin = null;
      }
    }
  }

  /** 创建（或复用）隧道并绑定域名解析；已有 DNS 记录且未 overwrite 时返回 conflict 而非报错。 */
  async createTunnel(
    request: RemoteAccessTunnelRequest,
    options?: RemoteAccessDeferOptions,
  ): Promise<RemoteAccessTunnelResponse> {
    if (!this.detected) {
      await this.detectCloudflared();
    }
    if (this.cloudflared === null) {
      throw new ApiError(400, "REMOTE_ACCESS_NOT_INSTALLED", (t) => t.remoteAccess.notInstalled);
    }
    if (typeof request.hostname !== "string") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remoteAccess.hostnameInvalid);
    }
    if (request.overwrite !== undefined && typeof request.overwrite !== "boolean") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remoteAccess.overwriteInvalid);
    }
    const hostname = normalizeAndValidateHostname(request.hostname);
    if (hostname === null) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remoteAccess.hostnameInvalid);
    }
    if (!existsSync(this.certPath)) {
      throw new ApiError(400, "REMOTE_ACCESS_LOGIN_REQUIRED", (t) => t.remoteAccess.loginRequired);
    }

    const executablePath = this.cloudflared.path;
    const configPath = this.ensureMinimalConfig();
    const stored = this.settings.remoteAccess();
    let tunnelId = existsSync(this.credentialsPath)
      ? (stored?.tunnelId ?? this.pendingTunnelId ?? readTunnelIdFromCredentials(this.credentialsPath))
      : null;

    if (tunnelId === null) {
      this.ensurePrivateDir(this.cloudflaredDir);
      try {
        const created = await createCloudflaredTunnel({
          executablePath,
          configPath,
          certPath: this.certPath,
          credentialsPath: this.credentialsPath,
          env: this.envProvider(),
          ...(this.exec === undefined ? {} : { exec: this.exec }),
        });
        tunnelId = created.tunnelId;
        this.pendingTunnelId = tunnelId;
        if (existsSync(this.credentialsPath) && process.platform !== "win32") {
          chmodSync(this.credentialsPath, 0o600);
        }
      } catch (error) {
        const detail = error instanceof CloudflaredCommandError ? error.message : String(error);
        throw new ApiError(
          502,
          "REMOTE_ACCESS_COMMAND_FAILED",
          (t) => t.remoteAccess.createTunnelFailed(detail),
        );
      }
    }

    let routeResult;
    try {
      routeResult = await routeCloudflaredDns({
        executablePath,
        configPath,
        certPath: this.certPath,
        tunnelId,
        hostname,
        overwrite: request.overwrite === true,
        env: this.envProvider(),
        ...(this.exec === undefined ? {} : { exec: this.exec }),
      });
    } catch (error) {
      const detail = error instanceof CloudflaredCommandError ? error.message : String(error);
      throw new ApiError(
        502,
        "REMOTE_ACCESS_COMMAND_FAILED",
        (t) => t.remoteAccess.routeDnsFailed(detail),
      );
    }

    if (!routeResult.ok) {
      const records = await queryDnsOverHttps(hostname, this.fetchImpl);
      const conflict: RemoteAccessConflict = {
        message: routeResult.message,
        records,
      };
      return { state: this.snapshot(), conflict };
    }

    const previousHostname = stored?.hostname ?? null;
    // 第一次建隧道（之前没有域名）成功后自动开启；改域名时保持原开关不变。
    const enabled = previousHostname === null ? true : (stored?.enabled ?? false);
    this.settings.setRemoteAccess({
      enabled,
      hostname,
      tunnelId,
      cloudflaredPath: stored?.cloudflaredPath ?? null,
    });
    this.pendingTunnelId = null;
    // 建完隧道并完成域名解析后立刻删除证书：证书权限覆盖整个域的解析。
    rmSync(this.certPath, { force: true });

    const hostnameChanged = previousHostname !== null && previousHostname !== hostname;
    if (previousHostname === null) {
      this.emitEvent({ type: "tunnel-created", hostname });
    } else if (hostnameChanged) {
      this.emitEvent({ type: "hostname-changed", previousHostname, hostname });
    }

    if (enabled && !this.closed) {
      if (hostnameChanged && options?.deferTunnelWork !== undefined) {
        options.deferTunnelWork(async () => {
          await this.syncSupervisor();
          this.notifyStateChange();
        });
      } else {
        await this.syncSupervisor();
      }
    }
    this.notifyStateChange();
    return { state: this.snapshot(), conflict: null };
  }

  /** 开关远程访问：开启时拉起看护进程，关闭时停看护并发出「已关闭」事件。 */
  async setEnabled(enabled: boolean, options?: RemoteAccessDeferOptions): Promise<RemoteAccessState> {
    if (typeof enabled !== "boolean") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.remoteAccess.enabledInvalid);
    }
    if (!this.detected) {
      await this.detectCloudflared();
    }
    const stored = this.settings.remoteAccess();
    if (enabled) {
      if (this.cloudflared === null) {
        throw new ApiError(400, "REMOTE_ACCESS_NOT_INSTALLED", (t) => t.remoteAccess.notInstalled);
      }
      if (!this.hasConfiguredTunnel(stored) || stored === null) {
        throw new ApiError(400, "REMOTE_ACCESS_NO_TUNNEL", (t) => t.remoteAccess.noTunnel);
      }
      this.settings.setRemoteAccess({ ...stored, enabled: true });
      if (!this.closed) {
        await this.syncSupervisor();
      }
      this.notifyStateChange();
      return this.snapshot();
    }

    const wasEnabled = stored?.enabled ?? false;
    if (stored !== null) {
      this.settings.setRemoteAccess({ ...stored, enabled: false });
    }
    if (options?.deferTunnelWork !== undefined) {
      if (wasEnabled) {
        this.emitEvent({ type: "disabled" });
      }
      options.deferTunnelWork(async () => {
        if (this.settings.remoteAccess()?.enabled === true) {
          return;
        }
        await this.supervisor.stop();
        this.notifyStateChange();
      });
    } else {
      await this.supervisor.stop();
      if (wasEnabled) {
        this.emitEvent({ type: "disabled" });
      }
    }
    this.notifyStateChange();
    return this.snapshot();
  }

  /**
   * 解除绑定：停看护与进行中的登录；有证书则尝试删除远端隧道；
   * 清理本机凭据、证书与设置里的 remoteAccess；发出「已解除」事件。
   */
  async unbind(options?: RemoteAccessDeferOptions): Promise<RemoteAccessUnbindResponse> {
    this.loginGeneration += 1;
    this.startingLogin = null;
    if (!this.detected) {
      await this.detectCloudflared();
    }
    await this.cancelActiveLogin();

    const stored = this.settings.remoteAccess();
    const dnsRecordHostname = stored?.hostname ?? null;
    const tunnelId =
      stored?.tunnelId ?? this.pendingTunnelId ?? readTunnelIdFromCredentials(this.credentialsPath);
    const hadCustomPath = stored?.cloudflaredPath !== null && stored?.cloudflaredPath !== undefined;
    const cloudflaredPath = this.cloudflared?.path ?? null;
    const hasCert = existsSync(this.certPath);

    if (options?.deferTunnelWork !== undefined) {
      const willDeleteTunnel = cloudflaredPath !== null && tunnelId !== null && hasCert;
      let deferredCertPath: string | null = null;
      if (willDeleteTunnel) {
        // 先把证书移走，让本机状态立刻变成 signed_out，同时保留给回调里的 tunnel delete 使用。
        deferredCertPath = resolve(this.cloudflaredDir, `cert-delete-${randomUUID()}.pem`);
        movePrivateFile(this.certPath, deferredCertPath);
        this.deferredCertPaths.add(deferredCertPath);
      } else {
        rmSync(this.certPath, { force: true });
      }

      rmSync(this.credentialsPath, { force: true });
      rmSync(this.loginHomeDir, { recursive: true, force: true });
      this.pendingTunnelId = null;
      this.settings.setRemoteAccess(null);

      if (hadCustomPath) {
        await this.detectCloudflared();
      }

      this.emitEvent({ type: "unbound", hostname: dnsRecordHostname });
      this.notifyStateChange();

      const log = options.log;
      options.deferTunnelWork(async () => {
        if (this.settings.remoteAccess()?.tunnelId == null) {
          await this.supervisor.stop();
        }
        if (willDeleteTunnel && cloudflaredPath !== null && tunnelId !== null && deferredCertPath !== null) {
          const configPath = this.ensureMinimalConfig();
          try {
            const result = await deleteCloudflaredTunnel({
              executablePath: cloudflaredPath,
              configPath,
              certPath: deferredCertPath,
              tunnelId,
              env: this.envProvider(),
              ...(this.exec === undefined ? {} : { exec: this.exec }),
            });
            if (result.deleted) {
              log?.info({ tunnelId }, "deferred cloudflared tunnel deleted");
            } else {
              log?.warn({ tunnelId, output: result.output }, "deferred cloudflared tunnel delete failed");
            }
          } catch (error) {
            log?.error({ tunnelId, err: error }, "deferred cloudflared tunnel delete failed");
          } finally {
            rmSync(deferredCertPath, { force: true });
            this.deferredCertPaths.delete(deferredCertPath);
          }
        }
        this.notifyStateChange();
      });

      return {
        state: this.snapshot(),
        tunnelDeleted: willDeleteTunnel,
        dnsRecordHostname,
      };
    }

    await this.supervisor.stop();

    let tunnelDeleted = false;
    if (cloudflaredPath !== null && tunnelId !== null && hasCert) {
      try {
        const configPath = this.ensureMinimalConfig();
        const result = await deleteCloudflaredTunnel({
          executablePath: cloudflaredPath,
          configPath,
          certPath: this.certPath,
          tunnelId,
          env: this.envProvider(),
          ...(this.exec === undefined ? {} : { exec: this.exec }),
        });
        tunnelDeleted = result.deleted;
      } catch {
        tunnelDeleted = false;
      }
    }

    rmSync(this.credentialsPath, { force: true });
    rmSync(this.certPath, { force: true });
    rmSync(this.loginHomeDir, { recursive: true, force: true });
    this.pendingTunnelId = null;
    this.settings.setRemoteAccess(null);

    if (hadCustomPath) {
      await this.detectCloudflared();
    }

    this.emitEvent({ type: "unbound", hostname: dnsRecordHostname });
    this.notifyStateChange();
    return {
      state: this.snapshot(),
      tunnelDeleted,
      dnsRecordHostname,
    };
  }

  /** 关闭前通知所有 SSE 流结束，避免阻挡 HTTP 服务停机。 */
  closeStreams(): void {
    for (const listener of [...this.closeListeners]) {
      try {
        listener();
      } catch {
        // 忽略单个监听器的异常。
      }
    }
    this.closeListeners.clear();
  }

  /** 服务关闭：停止看护进程、结束进行中的登录、清理所有监听器。 */
  async close(): Promise<void> {
    this.closed = true;
    this.loginGeneration += 1;
    this.startingLogin = null;
    this.closeStreams();
    await Promise.allSettled([this.cancelActiveLogin(), this.supervisor.close()]);
    for (const certPath of this.deferredCertPaths) {
      rmSync(certPath, { force: true });
    }
    this.deferredCertPaths.clear();
    this.stateListeners.clear();
    this.eventListeners.clear();
  }

  /** 检测 cloudflared；找到文件但跑不起来时返回原因（供安装失败提示）。 */
  private async detectCloudflared(timeoutMs?: number): Promise<string | null> {
    const overridePath = this.settings.remoteAccess()?.cloudflaredPath ?? null;
    const result = await probeCloudflared(overridePath, {
      env: this.envProvider(),
      managedPath: this.toolsDir === null ? null : join(this.toolsDir, MANAGED_CLOUDFLARED_NAME),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(this.exec === undefined ? {} : { exec: this.exec }),
      ...(this.isExecutable === undefined ? {} : { isExecutable: this.isExecutable }),
    });
    this.cloudflared = result.info;
    this.detected = true;
    return result.info === null ? result.failure : null;
  }

  private hasConfiguredTunnel(stored: RemoteAccessSettings | null): boolean {
    return (
      stored !== null &&
      stored.tunnelId !== null &&
      stored.hostname !== null &&
      existsSync(this.credentialsPath)
    );
  }

  private async syncSupervisor(): Promise<void> {
    const stored = this.settings.remoteAccess();
    if (
      this.closed ||
      this.port === null ||
      this.cloudflared === null ||
      stored === null ||
      !stored.enabled ||
      !this.hasConfiguredTunnel(stored) ||
      stored.tunnelId === null
    ) {
      await this.supervisor.stop();
      return;
    }
    const configPath = this.ensureMinimalConfig();
    await this.supervisor.start({
      executablePath: this.cloudflared.path,
      configPath,
      credentialsPath: this.credentialsPath,
      tunnelId: stored.tunnelId,
      port: this.port,
    });
  }

  /** 在 secrets/cloudflared/ 下写最小 config.yml（非空、600），隔绝用户自己的 ~/.cloudflared/config.yml。 */
  private ensureMinimalConfig(): string {
    this.ensurePrivateDir(this.cloudflaredDir);
    writeFileSync(this.configPath, MINIMAL_CLOUDFLARED_CONFIG, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      chmodSync(this.configPath, 0o600);
    }
    return this.configPath;
  }

  private async cancelActiveLogin(): Promise<void> {
    const login = this.activeLogin;
    this.activeLogin = null;
    if (login !== null) {
      await login.handle.cancel();
    }
    rmSync(this.loginHomeDir, { recursive: true, force: true });
  }

  private ensurePrivateDir(dirPath: string): void {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      chmodSync(dirPath, 0o700);
    }
  }

  private notifyStateChange(): void {
    const current = this.snapshot();
    const serialized = JSON.stringify(current);
    if (serialized === this.lastBroadcastJson) {
      return;
    }
    this.lastBroadcastJson = serialized;
    for (const listener of [...this.stateListeners]) {
      try {
        listener(current);
      } catch {
        // 单个订阅者异常不影响其余订阅者。
      }
    }
  }

  private emitEvent(event: RemoteAccessLifecycleEvent): void {
    for (const listener of [...this.eventListeners]) {
      try {
        listener(event);
      } catch {
        // 单个订阅者异常不影响主流程。
      }
    }
  }
}

/** 域名规整与校验：小写化、至少两段、合法标签、非纯数字顶级域（排除 IP）。 */
export function normalizeAndValidateHostname(raw: string): string | null {
  const normalized = raw.trim().toLowerCase();
  if (normalized.length === 0 || normalized.length > 253) {
    return null;
  }
  const labels = normalized.split(".");
  if (labels.length < 2) {
    return null;
  }
  const labelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  for (const label of labels) {
    if (!labelPattern.test(label)) {
      return null;
    }
  }
  const tld = labels[labels.length - 1]!;
  if (/^[0-9]+$/.test(tld)) {
    return null;
  }
  return normalized;
}

/** 通过 Cloudflare DoH 查询 A / AAAA / CNAME 记录（绝不走系统 DNS，避免代理下返回 198.18.x）。 */
async function queryDnsOverHttps(
  hostname: string,
  fetchImpl: typeof fetch,
): Promise<RemoteAccessDnsRecord[]> {
  const seen = new Set<string>();
  const records: RemoteAccessDnsRecord[] = [];
  const encodedHost = encodeURIComponent(hostname);

  const results = await Promise.all(
    DOH_QUERY_TYPES.map(async (queryType): Promise<RemoteAccessDnsRecord[]> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), DOH_TIMEOUT_MS);
      timer.unref?.();
      try {
        const url = `https://cloudflare-dns.com/dns-query?name=${encodedHost}&type=${queryType}`;
        const response = await fetchImpl(url, {
          method: "GET",
          headers: { accept: "application/dns-json" },
          signal: controller.signal,
        });
        if (!response.ok) {
          return [];
        }
        const body = (await response.json()) as { Answer?: unknown };
        if (!Array.isArray(body.Answer)) {
          return [];
        }
        const found: RemoteAccessDnsRecord[] = [];
        for (const item of body.Answer) {
          if (item === null || typeof item !== "object") continue;
          const record = item as { type?: unknown; data?: unknown };
          const typeName =
            typeof record.type === "number" ? DNS_TYPE_NAMES[record.type] : undefined;
          if (typeName === undefined || typeof record.data !== "string" || record.data.trim() === "") {
            continue;
          }
          found.push({ type: typeName, value: record.data.trim() });
        }
        return found;
      } catch {
        return [];
      } finally {
        clearTimeout(timer);
      }
    }),
  );

  for (const group of results) {
    for (const record of group) {
      const key = `${record.type}\0${record.value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      records.push(record);
    }
  }
  return records;
}

function movePrivateFile(sourcePath: string, destinationPath: string): void {
  try {
    renameSync(sourcePath, destinationPath);
  } catch {
    copyFileSync(sourcePath, destinationPath);
    unlinkSync(sourcePath);
  }
  if (process.platform !== "win32") {
    chmodSync(destinationPath, 0o600);
  }
}

function readTunnelIdFromCredentials(credentialsPath: string): string | null {
  if (!existsSync(credentialsPath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(credentialsPath, "utf8")) as Record<string, unknown>;
    const id = parsed["TunnelID"] ?? parsed["tunnel_id"] ?? parsed["id"];
    return typeof id === "string" && id.trim() !== "" ? id.trim() : null;
  } catch {
    return null;
  }
}
