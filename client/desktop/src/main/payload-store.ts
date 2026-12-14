import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isBuildNumber, parsePayloadMeta, type PayloadMeta } from "./update-manifest.js";

/** 选中的业务包位置与元信息。 */
export interface PayloadChoice {
  dir: string;
  meta: PayloadMeta | null;
  source: "builtIn" | "downloaded";
}

/** <root>/state.json 的结构（桌面应用热更新 技术设计 §3.2、§5.1）。 */
export interface PayloadStoreState {
  schema: 1;
  builtInBuild: string | null;
  active: string | null;
  pending: string | null;
  failed: string[];
}

export interface PayloadStoreInput {
  root: string;
  builtInDir: string;
  shellLevel: number;
  log(line: string): void;
}

export interface PayloadChooseResult {
  current: PayloadChoice;
  firstStart: boolean;
  fallback: PayloadChoice | null;
}

const STATE_FILE = "state.json";
const PAYLOAD_META_FILE = "payload.json";
const DOWNLOADS_DIR = "downloads";

/**
 * 管理 <外壳数据目录>/payloads/ 下的业务包与 state.json。
 * 外壳是单实例（ADR-0004），只有一个写者，不加锁；state.json 原子写，坏文件改名留底后按空状态继续。
 */
export class PayloadStore {
  private readonly root: string;
  private readonly builtInDir: string;
  private readonly shellLevel: number;
  private readonly log: (line: string) => void;
  private readonly stateFile: string;

  constructor(input: PayloadStoreInput) {
    this.root = input.root;
    this.builtInDir = input.builtInDir;
    this.shellLevel = input.shellLevel;
    this.log = input.log;
    this.stateFile = join(this.root, STATE_FILE);
  }

  /** 安装包自带业务包的 payload.json；没有（开发态、老安装包）时为 null，这时一切下载的都不用。 */
  builtIn(): PayloadMeta | null {
    return readPayloadMeta(this.builtInDir);
  }

  /**
   * 启动本机服务前调用：决定用哪一份。
   * - 自带的没有 payload.json → 用自带的（meta 为 null），不读也不写 state。
   * - state.builtInBuild 与自带的 build 不同（换过安装包，或第一次）→ 清空 active / pending / failed，记下新的 builtInBuild，用自带的。
   * - 有 pending：目录在、payload.json 合格、base 与自带的相同、minShell ≤ shellLevel、不在 failed 里 → 选它，firstStart = true，
   *   fallback = 「没有 pending 时本来会选的那一份」；不合格 → 清掉 pending，往下走。
   * - 有 active：同样的合格条件 → 选它，firstStart = false，fallback = 自带的；不合格 → 清掉 active，往下走。
   * - 其余 → 自带的。
   */
  choose(): PayloadChooseResult {
    const builtInMeta = this.builtIn();
    if (builtInMeta === null) {
      return {
        current: { dir: this.builtInDir, meta: null, source: "builtIn" },
        firstStart: false,
        fallback: null,
      };
    }

    const builtInChoice: PayloadChoice = {
      dir: this.builtInDir,
      meta: builtInMeta,
      source: "builtIn",
    };

    const currentState = this.loadState();
    if (currentState.builtInBuild !== builtInMeta.build) {
      this.saveState({
        schema: 1,
        builtInBuild: builtInMeta.build,
        active: null,
        pending: null,
        failed: [],
      });
      return { current: builtInChoice, firstStart: false, fallback: null };
    }

    let dirty = false;

    if (currentState.pending !== null) {
      const pendingChoice = this.resolveEligible(currentState.pending, builtInMeta, currentState.failed);
      if (pendingChoice !== null) {
        // 没有 pending 时本来会选的那一份：active 合格且不是同一个构建时退回它，否则退回自带的。
        let fallback: PayloadChoice = builtInChoice;
        if (currentState.active !== null && currentState.active !== currentState.pending) {
          const activeChoice = this.resolveEligible(currentState.active, builtInMeta, currentState.failed);
          if (activeChoice !== null) {
            fallback = activeChoice;
          } else {
            currentState.active = null;
            dirty = true;
          }
        }
        if (dirty) this.saveState(currentState);
        return { current: pendingChoice, firstStart: true, fallback };
      }
      this.log(`payload-store: dropping ineligible pending build ${currentState.pending}`);
      currentState.pending = null;
      dirty = true;
    }

    if (currentState.active !== null) {
      const activeChoice = this.resolveEligible(currentState.active, builtInMeta, currentState.failed);
      if (activeChoice !== null) {
        if (dirty) this.saveState(currentState);
        return { current: activeChoice, firstStart: false, fallback: builtInChoice };
      }
      this.log(`payload-store: dropping ineligible active build ${currentState.active}`);
      currentState.active = null;
      dirty = true;
    }

    if (dirty) this.saveState(currentState);
    return { current: builtInChoice, firstStart: false, fallback: null };
  }

  /** 首次启动就绪了：active = build，pending 清空。 */
  markStarted(build: string): void {
    assertBuildNumber(build);
    const currentState = this.loadState();
    currentState.active = build;
    currentState.pending = null;
    this.saveState(currentState);
  }

  /** 首次启动没起来：加进 failed（去重），pending 清空；它恰好是 active 时 active 也清空。 */
  markFailed(build: string): void {
    assertBuildNumber(build);
    const currentState = this.loadState();
    if (!currentState.failed.includes(build)) {
      currentState.failed.push(build);
    }
    currentState.pending = null;
    if (currentState.active === build) {
      currentState.active = null;
    }
    this.saveState(currentState);
  }

  /**
   * 把刚标成「起不来」的构建放回「等下次启动换」：退回的那一份也没起来时用。
   * 两份都起不来时把更新的那份拉黑只会让人没路可走——数据库多半已经被它升级过，能接着用的只有它（或更新的）。
   * 目录已经不在了就只从名单里拿掉。
   */
  restorePending(build: string): void {
    assertBuildNumber(build);
    const currentState = this.loadState();
    currentState.failed = currentState.failed.filter((item) => item !== build);
    if (this.has(build)) {
      currentState.pending = build;
    }
    this.saveState(currentState);
  }

  /** 下次启动时换成它（目录必须已经解压好，否则抛错）。 */
  schedule(build: string): void {
    assertBuildNumber(build);
    if (!this.has(build)) {
      throw new Error(`Payload build is not extracted: ${build}`);
    }
    const currentState = this.loadState();
    currentState.pending = build;
    this.saveState(currentState);
  }

  /** 停用已下载的：active、pending 清空（failed 保留）。 */
  useBuiltIn(): void {
    const currentState = this.loadState();
    currentState.active = null;
    currentState.pending = null;
    this.saveState(currentState);
  }

  state(): Readonly<PayloadStoreState> {
    const currentState = this.loadState();
    return { ...currentState, failed: [...currentState.failed] };
  }

  isFailed(build: string): boolean {
    return this.loadState().failed.includes(build);
  }

  /** 读指定已下载构建的 payload.json；构建号非法、目录不在、文件不合格或 build 对不上时返回 null。 */
  readMeta(build: string): PayloadMeta | null {
    if (!isBuildNumber(build)) return null;
    const meta = readPayloadMeta(this.payloadDir(build));
    return meta !== null && meta.build === build ? meta : null;
  }

  /** 这个构建已经解压好了（目录在且 payload.json 合格、build 对得上）。 */
  has(build: string): boolean {
    return this.readMeta(build) !== null;
  }

  payloadDir(build: string): string {
    assertBuildNumber(build);
    return join(this.root, build);
  }

  downloadsDir(): string {
    return join(this.root, DOWNLOADS_DIR);
  }

  /**
   * 删掉不再需要的：除了 keep 里的构建、active、pending 之外的 <构建号>/，所有 *.tmp/，downloads/ 里的全部。
   * 删不掉的（Windows 上被占用）记日志、不抛错。
   */
  cleanup(keep?: readonly string[]): void {
    let entries;
    try {
      entries = readdirSync(this.root, { withFileTypes: true });
    } catch {
      return;
    }

    const currentState = this.loadState();
    const keepSet = new Set<string>();
    if (currentState.active !== null) keepSet.add(currentState.active);
    if (currentState.pending !== null) keepSet.add(currentState.pending);
    if (keep !== undefined) {
      for (const build of keep) keepSet.add(build);
    }

    for (const entry of entries) {
      const target = join(this.root, entry.name);
      if (entry.name === DOWNLOADS_DIR && entry.isDirectory()) {
        this.cleanDirectoryContents(target);
      } else if (entry.isDirectory() && entry.name.endsWith(".tmp")) {
        this.removeBestEffort(target);
      } else if (entry.isDirectory() && isBuildNumber(entry.name) && !keepSet.has(entry.name)) {
        this.removeBestEffort(target);
      }
    }
  }

  private resolveEligible(
    build: string,
    builtInMeta: PayloadMeta,
    failed: readonly string[],
  ): PayloadChoice | null {
    if (!isBuildNumber(build) || failed.includes(build)) return null;
    const dir = this.payloadDir(build);
    const meta = readPayloadMeta(dir);
    if (meta === null) return null;
    if (meta.build !== build) return null;
    if (meta.base !== builtInMeta.base) return null;
    if (meta.minShell > this.shellLevel) return null;
    return { dir, meta, source: "downloaded" };
  }

  private loadState(): PayloadStoreState {
    let text: string;
    try {
      text = readFileSync(this.stateFile, "utf8");
    } catch {
      return emptyState();
    }
    const parsed = parseState(text);
    if (parsed !== null) return parsed;

    // 坏文件改名留底，按空状态继续，不让外壳因此起不来。
    const broken = `${this.stateFile}.broken-${String(Date.now())}`;
    try {
      renameSync(this.stateFile, broken);
    } catch {
      // 改名失败就算了，下次保存会覆盖它。
    }
    this.log(`payload-store: invalid state.json moved to ${broken}`);
    return emptyState();
  }

  private saveState(state: PayloadStoreState): void {
    mkdirSync(dirname(this.stateFile), { recursive: true });
    const temporary = `${this.stateFile}.${String(process.pid)}.tmp`;
    writeFileSync(temporary, JSON.stringify(state, null, 2) + "\n", "utf8");
    renameSync(temporary, this.stateFile);
  }

  private cleanDirectoryContents(dir: string): void {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      this.log(`payload-store: failed to read ${dir}: ${errorMessage(error)}`);
      return;
    }
    for (const entry of entries) {
      this.removeBestEffort(join(dir, entry.name));
    }
  }

  private removeBestEffort(target: string): void {
    try {
      rmSync(target, { recursive: true, force: true });
    } catch (error) {
      this.log(`payload-store: failed to remove ${target}: ${errorMessage(error)}`);
    }
  }
}

function emptyState(): PayloadStoreState {
  return {
    schema: 1,
    builtInBuild: null,
    active: null,
    pending: null,
    failed: [],
  };
}

function parseState(text: string): PayloadStoreState | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value["schema"] !== 1) return null;
  const builtInBuild = parseOptionalBuild(value["builtInBuild"]);
  const active = parseOptionalBuild(value["active"]);
  const pending = parseOptionalBuild(value["pending"]);
  if (builtInBuild === undefined || active === undefined || pending === undefined) return null;
  const rawFailed = value["failed"];
  if (!Array.isArray(rawFailed) || !rawFailed.every((item) => isBuildNumber(item))) return null;
  return {
    schema: 1,
    builtInBuild,
    active,
    pending,
    failed: [...rawFailed],
  };
}

function parseOptionalBuild(value: unknown): string | null | undefined {
  if (value === null) return null;
  return isBuildNumber(value) ? value : undefined;
}

function assertBuildNumber(build: string): void {
  if (!isBuildNumber(build)) {
    throw new Error(`Invalid build number: ${build}`);
  }
}

function readPayloadMeta(dir: string): PayloadMeta | null {
  let text: string;
  try {
    text = readFileSync(join(dir, PAYLOAD_META_FILE), "utf8");
  } catch {
    return null;
  }
  return parsePayloadMeta(text);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
