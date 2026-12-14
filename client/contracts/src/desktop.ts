/**
 * 桌面应用（client/desktop，Electron 外壳）与本机服务、前端之间的约定。
 * 技术设计：docs/03_开发计划/客户端桌面应用-技术设计.md。
 */

/** 本机服务的运行形态：外壳拉起的是 desktop，其余（pnpm start、联调栈、install:m1）都是 source。 */
export const SUDUO_RUN_MODES = ["source", "desktop"] as const;
export type SuDuoRunMode = (typeof SUDUO_RUN_MODES)[number];

/** SUDUO_RUN_MODE 只认 desktop；没设、空串或别的值都按 source 处理（不因为写错就起不来）。 */
export function parseRunMode(value: string | undefined): SuDuoRunMode {
  return value === "desktop" ? "desktop" : "source";
}

/** GET /healthz。启动器、pnpm start 与桌面外壳都靠它判断端口上跑的是不是自己要的那个服务。 */
export interface HealthzResponse {
  product: "suduo";
  status: "ok";
  pid: number;
  uptimeMs: number;
  runMode: SuDuoRunMode;
  /** 桌面外壳给自己拉起的服务分配的实例标识（SUDUO_INSTANCE_ID）；其他形态没有。 */
  instanceId?: string;
}

/** GET /api/v1/system/activity：本次启动以来仍在进行中的会话数（含房间任务会话），退出前确认用。 */
export interface SystemActivityResponse {
  runningSessions: number;
}

/** preload 暴露给前端的 window.suDuoDesktop；只在桌面应用里存在（技术设计 §7.2）。 */
export interface SuDuoDesktopBridge {
  info(): Promise<SuDuoDesktopInfo>;
  /** 界面语言变化时告知外壳，菜单、托盘与提示框跟着换。 */
  setLocale(locale: "zh-CN" | "en"): void;
  /** 「设置 → 桌面应用」的偏好（D2）。 */
  getPreferences(): Promise<DesktopPreferencesDto>;
  setPreferences(patch: Partial<Pick<DesktopPreferencesDto, "openAtLogin" | "autoCheckUpdates" | "updateChannel">>): Promise<DesktopPreferencesDto>;
  /**
   * 应用内更新：现在的状态、手动检查、更新、订阅状态变化。「更新」按状态里的 mode 走：热更新下载业务包并重启本机服务；
   * 完整安装包在 Windows 下载并安装，Mac 未签名时打开下载页。
   */
  getUpdateState(): Promise<DesktopUpdateState>;
  checkForUpdates(): Promise<DesktopUpdateState>;
  installUpdate(): Promise<void>;
  onUpdateState(listener: (state: DesktopUpdateState) => void): () => void;
  /** 用系统的文件管理器打开数据目录或日志目录。 */
  openDirectory(kind: "data" | "logs"): Promise<void>;
  /** 把窗口带到前面（点系统通知时：窗口可能关到了菜单栏 / 通知区域）。 */
  showWindow(): void;
  /**
   * 让外壳重新换一次性启动码、重新打开本机服务页面（本机接口凭口令，ADR-0026）：页面显示「请从 SuDuo 启动入口打开」时用。
   * 旧版外壳没有。
   */
  reopen?(): void;
  /**
   * 应用图标上的数字（进行中看板与会话完成提醒）：需要你处理 + 没看的会话数，0 清掉。
   * Mac 的 Dock 显示数字；Windows 没有数字角标，数字变大且窗口不在前台时闪任务栏按钮。旧版外壳没有。
   */
  setBadgeCount?(count: number): void;
}

/**
 * 外壳级别（桌面应用热更新，技术设计 §3.3）。热更新只换业务包（本机服务 + 前端），外壳不动，所以新的业务包会跑在旧外壳上。
 * - DESKTOP_SHELL_LEVEL：这份外壳代码提供的级别。
 * - PAYLOAD_MIN_SHELL_LEVEL：这份业务代码至少需要的外壳级别，打业务包时写进更新清单；已安装的外壳级别不够时改走完整安装包。
 * 外壳加了新能力、业务代码没有它也能正常工作（桥上的新方法标成可选、前端先判断有没有）：两个都不用动。
 * 业务代码必须依赖外壳的新能力：两个一起加一。
 */
export const DESKTOP_SHELL_LEVEL = 1;
export const PAYLOAD_MIN_SHELL_LEVEL = 1;

/** 更新通道：stable 跟版本发布走；preview 是 main 上的最新构建。 */
export const DESKTOP_UPDATE_CHANNELS = ["stable", "preview"] as const;
export type DesktopUpdateChannel = (typeof DESKTOP_UPDATE_CHANNELS)[number];

/** 桌面应用的偏好（存在外壳的 desktop.json）。 */
export interface DesktopPreferencesDto {
  /** 开机自启（默认关；开机时不弹窗口，只出菜单栏 / 通知区域图标）。 */
  openAtLogin: boolean;
  /**
   * 系统那边的实际状态：enabled 已生效；requiresApproval 要在「系统设置 → 通用 → 登录项」里允许（Mac）；
   * unavailable 这个运行方式设不了（开发态不改系统的登录项）；unknown 读不到。
   */
  openAtLoginStatus: "enabled" | "disabled" | "requiresApproval" | "unavailable" | "unknown";
  /** 自动检查更新（默认开：启动 30 秒后一次，之后正式通道每 24 小时、预览通道每小时一次）。 */
  autoCheckUpdates: boolean;
  /** 更新通道（默认 stable）。旧版外壳没有。 */
  updateChannel?: DesktopUpdateChannel;
}

/**
 * 应用内更新的状态（只提示、不强制）。更新分两层（桌面应用热更新 技术设计 §二）：
 * - available：有新版本（notesUrl 是这个版本的发布页）。
 *   - mode = "hot"：只换业务包，点「更新」下载（sizeBytes）后重启本机服务，不重装；两个平台都能装。
 *   - mode = "full"（或没有 mode，旧版外壳）：要完整安装包。Windows 下载并静默安装；Mac 未签名时打开发布页。
 *     canInstall 为 false 且不是 Mac 打开发布页的情况（预览通道的构建要新的安装包）时，notice 说明原因。
 * - downloading：在下载（热更新的业务包，或 Windows 的安装包）；
 * - scheduled：业务包已下好，下次启动时生效（使用者在有进行中的会话时选的）；再点「更新」是现在就换；
 * - failed：手动检查或下载出错（自动检查出错只记日志，不打扰）。
 */
export type DesktopUpdateState =
  | { kind: "idle" | "checking" | "upToDate" }
  | {
      kind: "available";
      version: string;
      notesUrl: string;
      canInstall: boolean;
      mode?: "hot" | "full";
      /** 热更新要下载的大小（字节）。 */
      sizeBytes?: number;
      /** 构建号（提交时间，UTC，YYYYMMDDHHmmss）；预览通道同一个版本号下靠它区分。 */
      build?: string;
      /** 装不了时给使用者看的说明（已按外壳语言写好）。 */
      notice?: string;
    }
  | { kind: "downloading"; version: string; percent: number }
  | { kind: "scheduled"; version: string; build?: string }
  | { kind: "failed"; message: string };

export interface SuDuoDesktopInfo {
  /** 正在用的业务版本（本机服务 + 前端）；没有热更新过时与安装包版本相同。 */
  version: string;
  /** 安装包（外壳）的版本。旧版外壳没有。 */
  shellVersion?: string;
  /** 正在用的业务包的构建号与提交。旧版外壳没有；开发态没有。 */
  build?: string;
  commit?: string;
  platform: "darwin" | "win32" | "linux";
  arch: string;
  /** 本机服务地址，例如 http://127.0.0.1:8790/，在浏览器里打开也能用。 */
  baseUrl: string;
  dataDir: string;
  logDir: string;
}
