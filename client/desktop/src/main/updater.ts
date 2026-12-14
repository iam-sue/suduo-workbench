import type { DesktopUpdateChannel, DesktopUpdateState } from "@suduo/client-contracts";
import type { UpdateDecision, UpdateManifest } from "./update-manifest.js";

/** 实际去查、下、装的那一层（生产用 electron-updater，见 update-backend.ts；测试换成假的）。 */
export interface UpdateBackend {
  /** 有新版本时给出版本号，没有为 null。 */
  check(): Promise<{ version: string } | null>;
  download(onProgress: (percent: number) => void): Promise<void>;
  /** 退出并静默安装（Windows）。调用前本机服务已经停了。 */
  install(): void;
}

/** 热更新后端（拉清单、判层级、下载解压业务包；见 hot-update-backend.ts）。 */
export interface HotUpdateBackend {
  fetchManifest(channel: DesktopUpdateChannel): Promise<UpdateManifest | null>;
  decide(manifest: UpdateManifest): UpdateDecision;
  pending(): { build: string; version: string } | null;
  has(build: string): boolean;
  prepare(manifest: UpdateManifest, onProgress: (percent: number) => void): Promise<void>;
}

export interface DesktopUpdaterDeps {
  /** null：这个运行方式不检查整包更新（开发版，且没指定测试用的更新源）。 */
  backend: UpdateBackend | null;
  /** null：没有热更新（开发态、安装包自带的业务包没有 payload.json）。 */
  hot: HotUpdateBackend | null;
  /** 当前更新通道（每次检查、定时到点时按当时的通道取）。 */
  channel(): DesktopUpdateChannel;
  /** Windows 能在应用里下载安装；Mac 未签名时只能打开发布页（Squirrel.Mac 要求已签名）。 */
  canInstall: boolean;
  releasePage(version: string): string;
  openExternal(url: string): void;
  emit(state: DesktopUpdateState): void;
  /** 整包下好之后、装之前：有进行中的会话先确认（取消就先不装，下好的文件留着，再点「更新」不用重下）。 */
  confirmInstall(): Promise<boolean>;
  /** 整包：走退出流程停掉本机服务，然后调用 install。正在退出（例如退出确认框开着）时返回 false，这次不装。 */
  quitAndInstall(install: () => void): boolean;
  /** 热更新：有进行中的会话时让使用者三选一；没有进行中的会话直接返回 "now"。 */
  confirmApply(): Promise<"now" | "later" | "cancel">;
  /** 热更新现在换：停本机服务、用这个构建重启。正在退出时返回 false，这次不换。 */
  applyNow(build: string): boolean;
  /** 热更新下次启动时换。 */
  scheduleApply(build: string): void;
  log(line: string): void;
  /** 按当前外壳语言取（语言可能在运行中换）。 */
  text(): { devBuild: string; failed(reason: string): string; previewNeedsInstaller: string };
  schedule?: (run: () => void, ms: number) => { cancel(): void };
}

/** 启动后多久第一次自动检查、之后隔多久再查（正式 24 小时，预览 1 小时；技术设计 §5.2）。 */
export const FIRST_CHECK_MS = 30_000;
export const CHECK_INTERVAL_MS = 24 * 60 * 60_000;
export const PREVIEW_CHECK_INTERVAL_MS = 60 * 60_000;

/**
 * 应用内更新（桌面应用 D3 / 热更新）：只提示、不强制（R3 / R5）。自动检查出错只记日志；手动检查与下载出错如实告诉使用者。
 * 两层更新：业务包变化走热更新（下载校验解压 → 确认 → 重启本机服务）；底座变化走整包（Windows 下载静默安装，Mac 打开发布页）。
 */
export class DesktopUpdater {
  private state: DesktopUpdateState = { kind: "idle" };
  private timers: Array<{ cancel(): void }> = [];
  private autoEnabled: (() => boolean) | null = null;
  private autoGeneration = 0;
  /** 正在下载或等确认：横幅、托盘、设置里再点「更新」不再起第二次。 */
  private installing = false;
  /** 最近一次检查拿到的热更新清单，供 install() 下载解压用。 */
  private hotManifest: UpdateManifest | null = null;
  /** 正在进行中的检查，避免多次自动检查并发或手动检查与自动检查竞态。 */
  private checkInFlight: Promise<DesktopUpdateState> | null = null;
  /** 状态代次：开始安装、复位或切换通道时递增，使更早发起的检查结果不再覆盖状态。 */
  private epoch = 0;

  constructor(private readonly deps: DesktopUpdaterDeps) {}

  current(): DesktopUpdateState {
    return this.state;
  }

  /** 是否正在下载解压或等待使用者确认（此时外壳应跳过业务包目录清理）。 */
  busy(): boolean {
    return this.installing;
  }

  /** 是否配置了至少一种更新后端（开发态未设测试源时为 false）。 */
  canCheck(): boolean {
    return this.deps.backend !== null || this.deps.hot !== null;
  }

  /** 定时自动检查；enabled 与通道每次到点时再看（设置里随时可以改）。 */
  startAuto(enabled: () => boolean): void {
    if (!this.canCheck()) return;
    this.autoEnabled = enabled;
    this.scheduleAuto();
  }

  stop(): void {
    this.autoEnabled = null;
    this.autoGeneration += 1;
    for (const timer of this.timers.splice(0)) timer.cancel();
  }

  /** 切回安装包自带版本后复位：作废在跑的检查、清掉缓存的清单，不在安装中时回到 idle。 */
  reset(): void {
    this.epoch += 1;
    this.hotManifest = null;
    if (!this.installing && this.state.kind !== "idle") {
      this.set({ kind: "idle" });
    }
  }

  /** 更新通道变化：作废在跑的检查、清掉另一通道的检查结果，已开启定时检查时按首次间隔重新排。 */
  channelChanged(): void {
    this.epoch += 1;
    this.hotManifest = null;
    if (
      this.state.kind === "available" ||
      this.state.kind === "upToDate" ||
      this.state.kind === "failed" ||
      this.state.kind === "checking"
    ) {
      this.set({ kind: "idle" });
    }
    if (this.autoEnabled !== null) {
      this.scheduleAuto();
    }
  }

  check(manual: boolean): Promise<DesktopUpdateState> {
    if (this.state.kind === "checking" || this.state.kind === "downloading" || this.installing) {
      return Promise.resolve(this.state);
    }
    if (this.checkInFlight !== null) {
      if (!manual) return this.checkInFlight;
      const previous = this.checkInFlight;
      return previous.catch(() => this.state).then(() => this.check(true));
    }
    const { backend, hot } = this.deps;
    if (backend === null && hot === null) {
      if (manual) this.set({ kind: "failed", message: this.deps.text().devBuild });
      return Promise.resolve(this.state);
    }
    const task = this.runCheck(manual, backend, hot).finally(() => {
      if (this.checkInFlight === task) this.checkInFlight = null;
    });
    this.checkInFlight = task;
    return task;
  }

  private async runCheck(
    manual: boolean,
    backend: UpdateBackend | null,
    hot: HotUpdateBackend | null,
  ): Promise<DesktopUpdateState> {
    const before = this.state;
    const epoch = this.epoch;
    if (manual) this.set({ kind: "checking" });
    try {
      if (hot === null) {
        await this.checkFullOnly(backend!, manual, before, epoch);
        return this.state;
      }

      const channel = this.deps.channel();
      const manifest = await hot.fetchManifest(channel);
      // 检查期间开始了安装、复位或切换通道：不拿旧检查结果盖掉当前状态。
      if (this.stale(epoch)) return this.state;

      if (manifest === null) {
        this.hotManifest = null;
        if (backend === null) {
          this.setNoUpdate(manual, before);
        } else {
          await this.checkFullOnly(backend, manual, before, epoch);
        }
        return this.state;
      }

      const decision = hot.decide(manifest);
      const pendingBuild = hot.pending()?.build ?? null;
      if (decision === "none") {
        if (manifest.build === pendingBuild) {
          this.hotManifest = manifest;
          this.set({ kind: "scheduled", version: manifest.version, build: manifest.build });
        } else {
          this.hotManifest = null;
          this.setNoUpdate(manual, before);
        }
      } else if (decision === "hot") {
        this.hotManifest = manifest;
        if (manifest.build === pendingBuild) {
          this.set({ kind: "scheduled", version: manifest.version, build: manifest.build });
        } else {
          this.set({
            kind: "available",
            mode: "hot",
            version: manifest.version,
            build: manifest.build,
            notesUrl: manifest.notesUrl,
            canInstall: true,
            sizeBytes: manifest.payload.size,
          });
        }
      } else {
        this.hotManifest = null;
        if (channel === "preview") {
          // 预览构建要的底座比这台机器新。新的安装包只随正式版本发布：已经发布了就照常提示装它（装完预览的
          // 热更新就能接上）；还没发布就如实说明要等，不给装不上的更新（R6）。
          let installer: { version: string } | null = null;
          if (backend !== null) {
            try {
              installer = await backend.check();
            } catch (error) {
              const reason = error instanceof Error ? error.message : String(error);
              this.deps.log(`full update check on the preview channel failed: ${reason}`);
            }
            if (this.stale(epoch)) return this.state;
          }
          if (installer !== null) {
            this.set({
              kind: "available",
              mode: "full",
              version: installer.version,
              notesUrl: this.deps.releasePage(installer.version),
              canInstall: this.deps.canInstall,
            });
          } else {
            this.set({
              kind: "available",
              mode: "full",
              version: manifest.version,
              build: manifest.build,
              notesUrl: manifest.notesUrl,
              canInstall: false,
              notice: this.deps.text().previewNeedsInstaller,
            });
          }
        } else {
          let installer: { version: string } | null = null;
          if (backend !== null) {
            try {
              // electron-updater 需要先检查过才能下载安装包；失败或没找到时退回打开发布页。
              installer = await backend.check();
            } catch (error) {
              const reason = error instanceof Error ? error.message : String(error);
              this.deps.log(`full update pre-check failed: ${reason}`);
            }
            if (this.stale(epoch)) return this.state;
          }
          const version = installer?.version ?? manifest.version;
          this.set({
            kind: "available",
            mode: "full",
            version,
            notesUrl: this.deps.releasePage(version),
            canInstall: installer !== null && this.deps.canInstall,
          });
        }
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.deps.log(`update check failed: ${reason}`);
      if (this.stale(epoch)) return this.state;
      // 自动检查出错（内网、GitHub 不通）不打扰：回到检查前的样子。
      this.set(manual ? { kind: "failed", message: this.deps.text().failed(reason) } : before);
    }
    return this.state;
  }

  /**
   * 使用者点了「更新」：
   * - 热更新（available + mode="hot" 或 scheduled）：未解压则下载解压 → 确认（现在 / 下次 / 取消）→ 切换或记 pending。
   * - 整包但装不了且带说明（预览通道需要新安装包）：什么都不做。
   * - 其余整包：Windows 下载（显示进度）→ 确认 → 走退出流程静默安装；Mac 打开这个版本的发布页。
   */
  async install(): Promise<void> {
    const state = this.state;
    if (this.installing) return;

    if ((state.kind === "available" && state.mode === "hot") || state.kind === "scheduled") {
      const hot = this.deps.hot;
      const build = state.build;
      if (hot === null || build === undefined) return;
      this.installing = true;
      this.epoch += 1;
      try {
        if (!hot.has(build)) {
          const manifest = this.hotManifest;
          if (manifest === null || manifest.build !== build) {
            this.set({ kind: "failed", message: this.deps.text().failed("missing update manifest") });
            return;
          }
          this.set({ kind: "downloading", version: state.version, percent: 0 });
          try {
            await hot.prepare(manifest, (percent) =>
              this.set({ kind: "downloading", version: state.version, percent: Math.max(0, Math.min(100, Math.round(percent))) }),
            );
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            this.deps.log(`hot update prepare failed: ${reason}`);
            this.set({ kind: "failed", message: this.deps.text().failed(reason) });
            return;
          }
        }
        try {
          const choice = await this.deps.confirmApply();
          if (choice === "now") {
            if (this.deps.applyNow(build)) {
              this.hotManifest = null;
              this.set({ kind: "idle" });
            } else {
              this.set(state);
            }
          } else if (choice === "later") {
            this.deps.scheduleApply(build);
            this.set({ kind: "scheduled", version: state.version, build });
          } else {
            this.set(state);
          }
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          this.deps.log(`hot update apply failed: ${reason}`);
          this.set({ kind: "failed", message: this.deps.text().failed(reason) });
        }
      } finally {
        this.installing = false;
      }
      return;
    }

    if (state.kind !== "available") return;
    if (state.mode === "full" && !state.canInstall && state.notice !== undefined) return;

    if (!state.canInstall || !this.deps.canInstall || this.deps.backend === null) {
      this.deps.openExternal(state.notesUrl);
      return;
    }
    const backend = this.deps.backend;
    this.installing = true;
    this.epoch += 1;
    try {
      this.set({ kind: "downloading", version: state.version, percent: 0 });
      try {
        await backend.download((percent) => this.set({ kind: "downloading", version: state.version, percent: Math.max(0, Math.min(100, Math.round(percent))) }));
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.deps.log(`update download failed: ${reason}`);
        this.set({ kind: "failed", message: this.deps.text().failed(reason) });
        return;
      }
      try {
        if (!(await this.deps.confirmInstall()) || !this.deps.quitAndInstall(() => backend.install())) {
          this.set(state);
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.deps.log(`update install failed: ${reason}`);
        this.set({ kind: "failed", message: this.deps.text().failed(reason) });
      }
    } finally {
      this.installing = false;
    }
  }

  private async checkFullOnly(
    backend: UpdateBackend,
    manual: boolean,
    before: DesktopUpdateState,
    epoch: number,
  ): Promise<void> {
    const found = await backend.check();
    // 检查期间开始了安装、复位或切换通道：不拿旧检查结果盖掉当前状态。
    if (this.stale(epoch)) return;
    if (found === null) this.setNoUpdate(manual, before);
    else this.set({ kind: "available", version: found.version, notesUrl: this.deps.releasePage(found.version), canInstall: this.deps.canInstall });
  }

  private setNoUpdate(manual: boolean, before: DesktopUpdateState): void {
    const pending = this.deps.hot?.pending() ?? null;
    if (pending !== null) {
      this.set({ kind: "scheduled", version: pending.version, build: pending.build });
      return;
    }
    this.set(manual || before.kind === "available" ? { kind: "upToDate" } : before);
  }

  private stale(epoch: number): boolean {
    return this.installing || this.epoch !== epoch;
  }

  private scheduleAuto(): void {
    for (const timer of this.timers.splice(0)) timer.cancel();
    const enabled = this.autoEnabled;
    if (enabled === null) return;
    const generation = ++this.autoGeneration;
    const schedule = this.deps.schedule ?? defaultSchedule;
    const tick = () => {
      if (this.autoGeneration !== generation) return;
      if (enabled()) void this.check(false);
      if (this.autoGeneration !== generation) return;
      const interval = this.deps.channel() === "preview" ? PREVIEW_CHECK_INTERVAL_MS : CHECK_INTERVAL_MS;
      this.timers.push(schedule(tick, interval));
    };
    this.timers.push(schedule(tick, FIRST_CHECK_MS));
  }

  private set(state: DesktopUpdateState): void {
    // 下载进度事件很密：百分比没变就不再推（托盘菜单、页面都不用跟着重画）。
    const previous = this.state;
    if (previous.kind === "downloading" && state.kind === "downloading" && previous.percent === state.percent && previous.version === state.version) return;
    this.state = state;
    this.deps.emit(state);
  }
}

function defaultSchedule(run: () => void, ms: number): { cancel(): void } {
  const timer = setTimeout(run, ms);
  timer.unref();
  return { cancel: () => clearTimeout(timer) };
}
