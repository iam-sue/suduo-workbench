import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentDto, AgentUpdateDto, AgentUpdatesDto, AgentUpgradeJobDto, AgentUpgradeReasonCode } from "@suduo/client-contracts";
import { ApiError } from "../api-error.js";
import type { ProxyFetch } from "../../infrastructure/http/proxy-fetch.js";
import { compareVersions, parseVersion } from "./agent-catalog-service.js";
import type { AgentDescriptor, AgentLatestSource } from "./catalog.js";
import { displayCommand, planUpgrade, spawnUpgrade, type PlanUpgradeOptions, type UpgradeSpawn } from "./agent-upgrade-runner.js";

/** 升级命令最长跑 10 分钟；输出只留最后 64 KB。 */
const UPGRADE_TIMEOUT_MS = 10 * 60_000;
const MAX_OUTPUT = 64 * 1024;
/** 查最新版本：单次 15 秒超时；结果 6 小时内不重查（打开设置页时强制查）。 */
const LATEST_TIMEOUT_MS = 15_000;
const LATEST_TTL_MS = 6 * 60 * 60_000;
/** 打开设置页时强制重查，但 1 分钟内不重复查（升级中界面每秒轮询）。 */
const REFRESH_MIN_INTERVAL_MS = 60_000;
/** 后台检查：启动 1 分钟后一次，之后每天一次（需求 R1）。 */
const FIRST_CHECK_DELAY_MS = 60_000;
const CHECK_INTERVAL_MS = 24 * 60 * 60_000;

const CLAUDE_RELEASES = "https://downloads.claude.ai/claude-code-releases";
const NPM_REGISTRY = "https://registry.npmjs.org";

/** 用到的 AgentCatalogService 方法。 */
export interface UpdateCatalog {
  descriptors(): readonly AgentDescriptor[];
  descriptor(agentId: string): AgentDescriptor;
  executablePath(agentId: string): string | null;
  agentStatus(agentId: string): Promise<AgentDto>;
  recheck(agentId: string): Promise<AgentDto>;
  autoUpgradeEnabled(agentId: string): boolean;
}

export interface AgentUpdateServiceOptions {
  agents: UpdateCatalog;
  /** 跟随「网络代理」设置的 fetch。 */
  fetch: ProxyFetch;
  /** 升级命令的进程环境（同 Agent 会话：去掉父会话变量、带出网代理）。 */
  env: () => NodeJS.ProcessEnv;
  /** agent-updates.json；null 只记内存（测试）。 */
  filePath: string | null;
  /** 这家 Agent 还在跑的进程数（升级后它们仍是旧版本；自动升级要等它为 0）。 */
  liveProcesses: (agentId: string) => number;
  /** 升级成功后（Claude 主动问模型列表，需求 R12）；出错不影响升级结果。 */
  afterUpgrade?: (agentId: string) => Promise<void>;
  /** Claude Code 的更新渠道（它设置里的 autoUpdatesChannel）；读不到按 latest。 */
  claudeChannel?: () => Promise<"latest" | "stable">;
  spawn?: UpgradeSpawn;
  plan?: PlanUpgradeOptions;
  platform?: NodeJS.Platform;
  now?: () => number;
  log?: (line: Record<string, unknown>) => void;
}

interface LatestEntry {
  version: string | null;
  checkedAt: number;
}

/** 落盘的每家记录：最近一次升级（不含输出）、最近一次成功的时间、自动升级失败过的目标版本。 */
interface StoredEntry {
  lastJob?: AgentUpgradeJobDto;
  lastUpgradedAt?: number;
  autoFailedVersion?: string;
}

interface StoredFile {
  schemaVersion: 1;
  agents: Record<string, StoredEntry>;
}

/** 与 settings.json 同目录。 */
export function agentUpdatesPathFor(settingsFilePath: string): string {
  return join(dirname(settingsFilePath), "agent-updates.json");
}

/**
 * Agent 版本检查与升级（需求「Agent 版本检查与一键升级」，ADR-0035）：
 * 查最新版本只读公开的发布信息；升级只运行这家官方的升级命令，不下载替换、不提权；不打断正在跑的会话。
 * 同一家正在升级时再点，拿到的是进行中的那一次（界面状态，不是拒绝，ADR-0004）。
 */
export class AgentUpdateService {
  private readonly latest = new Map<string, LatestEntry>();
  private readonly latestInflight = new Map<string, Promise<void>>();
  private readonly jobs = new Map<string, AgentUpgradeJobDto>();
  private stored: Record<string, StoredEntry>;
  private readonly spawn: UpgradeSpawn;
  private readonly now: () => number;
  private timers: NodeJS.Timeout[] = [];

  constructor(private readonly options: AgentUpdateServiceOptions) {
    this.spawn = options.spawn ?? spawnUpgrade;
    this.now = options.now ?? Date.now;
    this.stored = this.load();
  }

  /** 已安装、且 SuDuo 能替它升级的各家；refresh（打开设置页）或缓存过期时在后台重查最新版本，这次先回缓存。 */
  async overview(refresh: boolean): Promise<AgentUpdatesDto> {
    const upgradable = this.options.agents.descriptors().filter((descriptor) => descriptor.update !== undefined);
    const statuses = await Promise.all(upgradable.map((descriptor) => this.options.agents.agentStatus(descriptor.id).catch(() => null)));
    const agents: AgentUpdateDto[] = [];
    upgradable.forEach((descriptor, index) => {
      const status = statuses[index];
      if (status === null || status === undefined || status.status === "not_installed") return;
      if (this.latestStale(descriptor.id, refresh ? REFRESH_MIN_INTERVAL_MS : LATEST_TTL_MS)) void this.refreshLatest(descriptor);
      agents.push(this.dto(descriptor, status.version));
    });
    return { agents };
  }

  /** 一家的版本与升级状态（界面升级时轮询）。 */
  async status(agentId: string): Promise<AgentUpdateDto> {
    const descriptor = this.upgradable(agentId);
    const status = await this.options.agents.agentStatus(agentId).catch(() => null);
    return this.dto(descriptor, status?.version ?? null);
  }

  /** 开始升级；正在升级就回进行中的那一次。立即返回（job 为 running），结果靠轮询。 */
  async upgrade(agentId: string, origin: "user" | "auto" = "user"): Promise<AgentUpdateDto> {
    const descriptor = this.upgradable(agentId);
    const running = this.jobs.get(agentId);
    if (running?.state !== "running") {
      const job: AgentUpgradeJobDto = {
        id: randomUUID(),
        origin,
        state: "running",
        startedAt: this.now(),
        finishedAt: null,
        fromVersion: null,
        toVersion: null,
        output: "",
        reasonCode: null,
        staleProcesses: 0,
        manualCommand: null,
      };
      this.jobs.set(agentId, job);
      void this.run(descriptor, job).catch((error: unknown) => {
        this.log({ event: "agent.upgrade_crashed", agentId, message: error instanceof Error ? error.message : String(error) });
        this.finish(descriptor, job, { state: "failed", reasonCode: "spawn_failed" });
      });
    }
    return this.status(agentId);
  }

  /** 查全部已安装 Agent 的最新版本，再按条件自动升级（需求 R15）：开关开着、有新版本、不是失败过的版本、没有运行中的进程。 */
  async checkAll(): Promise<void> {
    const candidates = this.options.agents.descriptors().filter((descriptor) => descriptor.update?.latest != null);
    for (const descriptor of candidates) {
      const status = await this.options.agents.agentStatus(descriptor.id).catch(() => null);
      if (status === null || status.status === "not_installed") continue;
      await this.refreshLatest(descriptor);
      if (!this.options.agents.autoUpgradeEnabled(descriptor.id)) continue;
      const latest = this.latest.get(descriptor.id)?.version ?? null;
      if (latest === null || status.version === null || compareVersions(latest, status.version) <= 0) continue;
      if (this.stored[descriptor.id]?.autoFailedVersion === latest) continue;
      if (this.jobs.get(descriptor.id)?.state === "running") continue;
      if (this.options.liveProcesses(descriptor.id) > 0) {
        this.log({ event: "agent.auto_upgrade_deferred", agentId: descriptor.id, latest });
        continue;
      }
      this.log({ event: "agent.auto_upgrade", agentId: descriptor.id, from: status.version, latest });
      await this.upgrade(descriptor.id, "auto");
    }
  }

  /** 后台检查：启动 1 分钟后一次，之后每天一次。 */
  start(): void {
    const tick = () => void this.checkAll().catch((error: unknown) => this.log({ event: "agent.update_check_failed", message: error instanceof Error ? error.message : String(error) }));
    const first = setTimeout(tick, FIRST_CHECK_DELAY_MS);
    const daily = setInterval(tick, CHECK_INTERVAL_MS);
    first.unref?.();
    daily.unref?.();
    this.timers = [first, daily];
  }

  stop(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
  }

  private upgradable(agentId: string): AgentDescriptor {
    const descriptor = this.options.agents.descriptor(agentId);
    if (descriptor.update === undefined) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.agentUpgradeUnsupported(descriptor.displayName));
    }
    return descriptor;
  }

  private async run(descriptor: AgentDescriptor, job: AgentUpgradeJobDto): Promise<void> {
    const update = descriptor.update!;
    const agentId = descriptor.id;
    job.fromVersion = (await this.options.agents.agentStatus(agentId).catch(() => null))?.version ?? null;
    const executable = this.options.agents.executablePath(agentId);
    if (executable === null) {
      this.finish(descriptor, job, { state: "failed", reasonCode: "not_installed" });
      return;
    }
    const plan = planUpgrade(update.command, executable, {
      ...this.options.plan,
      ...(this.options.platform === undefined ? {} : { platform: this.options.platform }),
    });
    if (plan.kind === "manual") {
      this.finish(descriptor, job, { state: "failed", reasonCode: plan.reasonCode, manualCommand: plan.command });
      return;
    }
    this.log({ event: "agent.upgrade_started", agentId, origin: job.origin, command: plan.display });
    job.output = `$ ${plan.display}\n`;
    const result = await this.spawn(plan.file, plan.args, {
      env: this.options.env(),
      timeoutMs: UPGRADE_TIMEOUT_MS,
      onOutput: (chunk) => {
        const next = job.output + chunk;
        job.output = next.length > MAX_OUTPUT ? next.slice(next.length - MAX_OUTPUT) : next;
      },
    });
    // 新版本以重新检测为准（需求 R11）；版本没变也算成功（本来就是最新，或 agy / Cursor 这类查不到最新版本的）。
    const after = await this.options.agents.recheck(agentId).catch(() => null);
    job.toVersion = after?.version ?? null;
    // 查得到最新版本时，命令说成功了版本却没跟上（如 Homebrew 管着的安装，命令只给了提示）也算失败：自动升级不再每天重跑。
    const latest = this.latest.get(agentId)?.version ?? null;
    const behind = latest !== null && job.toVersion !== null && compareVersions(latest, job.toVersion) > 0;
    const reasonCode: AgentUpgradeReasonCode | null =
      result.spawnError !== null ? "spawn_failed" : result.timedOut ? "timeout" : result.exitCode !== 0 ? "exit_nonzero" : behind ? "not_updated" : null;
    if (reasonCode !== null) {
      if (result.spawnError !== null) job.output += `\n${result.spawnError}\n`;
      this.finish(descriptor, job, { state: "failed", reasonCode, manualCommand: displayCommand(update.command, executable, this.options.platform) });
      return;
    }
    if (this.options.afterUpgrade !== undefined) {
      await this.options.afterUpgrade(agentId).catch((error: unknown) =>
        this.log({ event: "agent.after_upgrade_failed", agentId, message: error instanceof Error ? error.message : String(error) }),
      );
    }
    this.finish(descriptor, job, { state: "succeeded", reasonCode: null });
  }

  private finish(
    descriptor: AgentDescriptor,
    job: AgentUpgradeJobDto,
    outcome: { state: "succeeded" | "failed"; reasonCode: AgentUpgradeReasonCode | null; manualCommand?: string },
  ): void {
    if (job.state !== "running") return;
    job.state = outcome.state;
    job.reasonCode = outcome.reasonCode;
    job.manualCommand = outcome.manualCommand ?? null;
    job.finishedAt = this.now();
    job.staleProcesses = outcome.state === "succeeded" ? this.options.liveProcesses(descriptor.id) : 0;
    const entry: StoredEntry = { ...this.stored[descriptor.id], lastJob: { ...job, output: "" } };
    if (outcome.state === "succeeded") {
      entry.lastUpgradedAt = job.finishedAt;
      delete entry.autoFailedVersion;
    } else if (job.origin === "auto") {
      const target = this.latest.get(descriptor.id)?.version;
      if (target !== undefined && target !== null) entry.autoFailedVersion = target;
    }
    this.stored = { ...this.stored, [descriptor.id]: entry };
    this.write();
    this.log({ event: "agent.upgrade_finished", agentId: descriptor.id, state: job.state, reasonCode: job.reasonCode, from: job.fromVersion, to: job.toVersion });
  }

  private dto(descriptor: AgentDescriptor, currentVersion: string | null): AgentUpdateDto {
    const update = descriptor.update!;
    const latest = this.latest.get(descriptor.id) ?? null;
    const latestVersion = latest?.version ?? null;
    const job = this.jobs.get(descriptor.id) ?? this.stored[descriptor.id]?.lastJob ?? null;
    return {
      agentId: descriptor.id,
      currentVersion,
      latestVersion,
      latestCheckedAt: latest?.checkedAt ?? null,
      updateAvailable: latestVersion === null || currentVersion === null ? null : compareVersions(latestVersion, currentVersion) > 0,
      latestKnownSource: update.latest !== null,
      command: displayCommand(update.command, this.options.agents.executablePath(descriptor.id), this.options.platform),
      autoUpgrade: this.options.agents.autoUpgradeEnabled(descriptor.id),
      job: job === null ? null : { ...job },
      lastUpgradedAt: this.stored[descriptor.id]?.lastUpgradedAt ?? null,
    };
  }

  private latestStale(agentId: string, maxAgeMs: number): boolean {
    const entry = this.latest.get(agentId);
    return entry === undefined || this.now() - entry.checkedAt > maxAgeMs;
  }

  /** 查一次最新版本（同一家同时只查一次）；查不到记为 null，不算出错。 */
  private refreshLatest(descriptor: AgentDescriptor): Promise<void> {
    const source = descriptor.update?.latest ?? null;
    if (source === null) return Promise.resolve();
    const running = this.latestInflight.get(descriptor.id);
    if (running !== undefined) return running;
    const check = this.fetchLatest(source)
      .catch((error: unknown) => {
        this.log({ event: "agent.latest_failed", agentId: descriptor.id, message: error instanceof Error ? error.message : String(error) });
        return null;
      })
      .then((version) => {
        // 这次没查到就留着上次查到的（断网时不把「有新版本」抹掉）。
        const previous = this.latest.get(descriptor.id)?.version ?? null;
        this.latest.set(descriptor.id, { version: version ?? previous, checkedAt: this.now() });
      })
      .finally(() => this.latestInflight.delete(descriptor.id));
    this.latestInflight.set(descriptor.id, check);
    return check;
  }

  private async fetchLatest(source: AgentLatestSource): Promise<string | null> {
    const signal = AbortSignal.timeout(LATEST_TIMEOUT_MS);
    if (source.kind === "claude-releases") {
      const channel = (await this.options.claudeChannel?.().catch(() => "latest" as const)) ?? "latest";
      const response = await this.options.fetch(`${CLAUDE_RELEASES}/${channel}`, { signal });
      if (response.status !== 200) return null;
      const text = (await response.text()).trim();
      return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(text) ? text : null;
    }
    const response = await this.options.fetch(`${NPM_REGISTRY}/${source.packageName}/latest`, { signal, headers: { accept: "application/json" } });
    if (response.status !== 200) return null;
    const body = JSON.parse(await response.text()) as { version?: unknown };
    return typeof body.version === "string" && parseVersion(body.version) === body.version ? body.version : null;
  }

  private load(): Record<string, StoredEntry> {
    if (this.options.filePath === null) return {};
    try {
      const parsed = JSON.parse(readFileSync(this.options.filePath, "utf8")) as Partial<StoredFile>;
      const agents = parsed.agents;
      if (agents === null || typeof agents !== "object" || Array.isArray(agents)) return {};
      const result: Record<string, StoredEntry> = {};
      for (const [agentId, raw] of Object.entries(agents)) {
        if (raw === null || typeof raw !== "object") continue;
        const entry: StoredEntry = {};
        if (isJob(raw.lastJob)) entry.lastJob = { ...raw.lastJob, output: "" };
        if (typeof raw.lastUpgradedAt === "number") entry.lastUpgradedAt = raw.lastUpgradedAt;
        if (typeof raw.autoFailedVersion === "string") entry.autoFailedVersion = raw.autoFailedVersion;
        result[agentId] = entry;
      }
      return result;
    } catch {
      return {};
    }
  }

  /** 写不进当没写（只是记录，不影响升级）。 */
  private write(): void {
    const filePath = this.options.filePath;
    if (filePath === null) return;
    try {
      mkdirSync(dirname(filePath), { recursive: true });
      const file: StoredFile = { schemaVersion: 1, agents: this.stored };
      const tmp = filePath + ".tmp";
      writeFileSync(tmp, JSON.stringify(file, null, 2) + "\n", { mode: 0o600 });
      renameSync(tmp, filePath);
    } catch (error) {
      this.log({ event: "agent.updates_write_failed", message: error instanceof Error ? error.message : String(error) });
    }
  }

  private log(line: Record<string, unknown>): void {
    this.options.log?.(line);
  }
}

function isJob(value: unknown): value is AgentUpgradeJobDto {
  if (value === null || typeof value !== "object") return false;
  const job = value as Partial<AgentUpgradeJobDto>;
  return typeof job.id === "string" && typeof job.startedAt === "number" && (job.state === "succeeded" || job.state === "failed");
}
