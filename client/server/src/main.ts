import {
  CODEX_VERSION,
  M1_RUNTIME_SECURITY_POLICY,
  SUDUO_DEFAULTS,
  cliLocale,
  parseRunMode,
} from "@suduo/client-contracts";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { messagesFor, type ServerMessages } from "./i18n/messages/index.js";
import { seedCodexHome } from "./infrastructure/platform/codex-home.js";
import { resolvePinnedCodexBin, withNodeOnPath } from "./infrastructure/platform/codex-bin.js";
import { defaultSuDuoDataDir } from "./infrastructure/platform/host-platform.js";
import { applyRuntimeConfigFromArgs } from "./infrastructure/platform/runtime-config.js";
import { createSuDuoApplication } from "./server-application.js";

export const SERVER_SHELL = {
  name: "@suduo/client-server",
  codexVersion: CODEX_VERSION,
  runtimeSecurity: M1_RUNTIME_SECURITY_POLICY,
} as const;

export { createSuDuoApplication } from "./server-application.js";
export { buildHttpServer } from "./infrastructure/http/http-server.js";

if (isMainModule()) {
  await startFromEnvironment();
}

async function startFromEnvironment(): Promise<void> {
  applyRuntimeConfigFromArgs(process.argv.slice(2));
  const runMode = parseRunMode(process.env["SUDUO_RUN_MODE"]);
  const instanceId = process.env["SUDUO_INSTANCE_ID"] || undefined;
  // 本机服务会在多处启动 Codex（app-server、沙箱探测、诊断、MCP / 模型服务检查），都继承本进程的环境；
  // 在入口一次性把自己所用 node 的目录补进 PATH，继承来的其余目录原样保留。
  // 桌面应用例外：它直接运行 Codex 的二进制，用不着 PATH 里的 node；而它的 node 是安装包自带的，
  // 补进 PATH 会让使用者项目里执行的 node 变成 SuDuo 自带的那个（客户端桌面应用技术设计 §4.4）。
  if (runMode !== "desktop") {
    const withNode = withNodeOnPath(definedEnvironment());
    for (const key of Object.keys(withNode)) {
      if (/^path$/i.test(key)) process.env[key] = withNode[key];
    }
  }
  const host = process.env["SUDUO_HOST"] ?? SUDUO_DEFAULTS.host;
  if (host !== "127.0.0.1") {
    throw new Error(cliText().hostMustBeLoopback);
  }
  const port = parseInteger(
    process.env["SUDUO_PORT"],
    SUDUO_DEFAULTS.port,
    "SUDUO_PORT",
    1,
    65_535,
  );
  if (
    process.env["SUDUO_CODEX_TRANSPORT"] !== undefined &&
    process.env["SUDUO_CODEX_TRANSPORT"] !== "stdio"
  ) {
    throw new Error(cliText().transportStdioOnly);
  }
  // 实际用的 Codex 由 workspace 锁定解析（resolvePinnedCodexBin），这个变量只是安装时写下的版本号。
  // 升级代码后没重跑安装时它会是旧值：只提醒，不让服务起不来（否则 systemd 会一直重启）。
  if (
    process.env["SUDUO_CODEX_VERSION"] !== undefined &&
    process.env["SUDUO_CODEX_VERSION"] !== CODEX_VERSION
  ) {
    process.stderr.write(
      "SuDuo: " + cliText().codexVersionMismatch(process.env["SUDUO_CODEX_VERSION"], CODEX_VERSION) + "\n",
    );
  }
  // 空字符串按未设置处理（与 pnpm start 一致）。
  const dataDir = process.env["SUDUO_DATA_DIR"] || defaultSuDuoDataDir();
  mkdirSync(dataDir, { recursive: true });
  const databasePath =
    process.env["SUDUO_DB_PATH"] ?? resolve(dataDir, "suduo.sqlite");
  const codexHome =
    process.env["SUDUO_CODEX_HOME"] ?? process.env["CODEX_HOME"];
  if (codexHome !== undefined && codexHome !== "" && !existsSync(codexHome)) {
    process.stderr.write("SuDuo: " + cliText().codexHomeMissing(codexHome) + "\n");
  }
  const codexDefaults = process.env["SUDUO_CODEX_DEFAULTS"];
  if (codexHome && codexDefaults && existsSync(codexDefaults)) {
    const seed = seedCodexHome(codexDefaults, codexHome);
    if (seed.seeded.length > 0) {
      process.stdout.write(
        JSON.stringify({ type: "suduo.codex-home-seeded", files: seed.seeded }) +
          "\n",
      );
    }
  }
  const idleExitMs = parseInteger(
    process.env["SUDUO_IDLE_EXIT_MS"],
    0,
    "SUDUO_IDLE_EXIT_MS",
    0,
  );
  let shutdownForExit: (() => Promise<void>) | null = null;
  const requestExit = (reason: string) => {
    process.stdout.write(
      JSON.stringify({ type: "suduo.exit-requested", reason }) + "\n",
    );
    const failSafe = setTimeout(() => process.exit(0), 10_000);
    failSafe.unref();
    void shutdownForExit?.();
  };
  const application = createSuDuoApplication({
    databasePath,
    dataDir,
    codexBin: resolvePinnedCodexBin(
      process.env["SUDUO_CODEX_BIN"] === undefined
        ? {}
        : { configuredBin: process.env["SUDUO_CODEX_BIN"] },
    ),
    ...(codexHome === undefined ? {} : { codexHome }),
    globalSkills: process.env["SUDUO_GLOBAL_SKILLS"] !== "0",
    settingsFile: resolve(dataDir, "settings.json"),
    // SuDuo 保管的 Key（A2，ADR-0018）：数据目录的 secrets/（700）里，文件 600。
    secretsFile: resolve(dataDir, "secrets", "access.json"),
    // 我的能力（能力层一期）：Skill 装在 capabilities/skills/<名>/。
    capabilitiesDir: resolve(dataDir, "capabilities"),
    ...(process.env["SUDUO_REQUIREMENTS_SERVICE_URL"] === undefined
      ? {}
      : { requirementsServiceUrl: process.env["SUDUO_REQUIREMENTS_SERVICE_URL"] }),
    // 仅供开发与界面验证：Lark 接口指到本机的假 Lark（只认 loopback 地址，桌面应用里不认）。
    ...(runMode === "desktop" || larkDevEndpoint(process.env["SUDUO_LARK_DEV_ENDPOINT"]) === undefined
      ? {}
      : { larkDevEndpoint: larkDevEndpoint(process.env["SUDUO_LARK_DEV_ENDPOINT"])! }),
    v2DataDirectory:
      process.env["SUDUO_V2_DATA_DIR"] ?? resolve(dataDir, "requirements-v2"),
    sseHeartbeatMs: parseInteger(
      process.env["SUDUO_SSE_HEARTBEAT_MS"],
      SUDUO_DEFAULTS.sseHeartbeatMs,
      "SUDUO_SSE_HEARTBEAT_MS",
      5_000,
      60_000,
    ),
    sseReplayPageSize: parseInteger(
      process.env["SUDUO_SSE_REPLAY_PAGE_SIZE"],
      SUDUO_DEFAULTS.sseReplayPageSize,
      "SUDUO_SSE_REPLAY_PAGE_SIZE",
      100,
      2_000,
    ),
    runtimeRestartMaxMs: parseInteger(
      process.env["SUDUO_RUNTIME_RESTART_MAX_MS"],
      SUDUO_DEFAULTS.runtimeRestartMaxMs,
      "SUDUO_RUNTIME_RESTART_MAX_MS",
      1_000,
      120_000,
    ),
    fsWatchDebounceMs: parseInteger(
      process.env["SUDUO_FS_WATCH_DEBOUNCE_MS"],
      300,
      "SUDUO_FS_WATCH_DEBOUNCE_MS",
      50,
      5_000,
    ),
    fsPollIntervalMs: parseInteger(
      process.env["SUDUO_FS_POLL_INTERVAL_MS"],
      2_000,
      "SUDUO_FS_POLL_INTERVAL_MS",
      250,
      60_000,
    ),
    fsForcePolling: process.env["SUDUO_FS_FORCE_POLLING"] === "true",
    logger: process.env["SUDUO_LOG_LEVEL"] !== "silent",
    port,
    installed: process.argv.includes("--runtime-config") || runMode === "desktop",
    runMode,
    ...(instanceId === undefined ? {} : { instanceId }),
    idleExitMs,
    onExitRequested: requestExit,
    onBackgroundError: (error) => {
      process.stderr.write(
        "SuDuo background error: " +
          (error instanceof Error ? error.stack ?? error.message : String(error)) +
          "\n",
      );
    },
  });
  await application.server.listen({ host, port });
  const pidFile = process.env["SUDUO_PID_FILE"];
  if (pidFile) {
    mkdirSync(dirname(pidFile), { recursive: true });
    writeFileSync(
      pidFile,
      JSON.stringify({ pid: process.pid, startedAt: Date.now() }) + "\n",
      { mode: 0o600 },
    );
  }
  process.stdout.write(
    JSON.stringify({
      type: "suduo.ready",
      host,
      port,
      databasePath,
      codexHome: codexHome ?? null,
    }) + "\n",
  );

  // 可重入：终端里的 Ctrl+C、启动器调用的关闭接口、systemd 的 SIGTERM 可能先后到达，只关一次；
  // 后续信号不再走默认动作把进程直接杀掉（那样关闭流程走不完）。
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    const failSafe = setTimeout(() => process.exit(0), 10_000);
    failSafe.unref();
    await application.close();
    removePidFile(pidFile);
    process.exitCode = 0;
  };
  shutdownForExit = shutdown;
  process.once("exit", () => removePidFile(pidFile));
  process.on("SIGINT", () => void shutdown());
  if (process.platform === "win32") {
    process.on("SIGBREAK", () => void shutdown());
  } else {
    process.on("SIGTERM", () => void shutdown());
  }
}

function removePidFile(path: string | undefined): void {
  if (!path) {
    return;
  }
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown };
    if (value.pid === process.pid) {
      rmSync(path, { force: true });
    }
  } catch {
    // A forced Windows task stop can leave a stale pid file for the uninstaller.
  }
}

function parseInteger(
  value: string | undefined,
  fallback: number,
  name: string,
  minimum = 1,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  if (value === undefined || value === "") {
    return fallback;
  }
  const parsed = Number(value);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < minimum ||
    parsed > maximum
  ) {
    throw new Error(cliText().integerOutOfRange(name, minimum, maximum));
  }
  return parsed;
}

/**
 * 启动阶段的提示与报错按系统语言（中英双语 S8：SUDUO_LOCALE → LC_ALL → LC_MESSAGES → LANG → 系统区域）。
 * 用到时才取，不在模块加载时固定；runtime config 不能设置语言相关的变量，所以先后取都一样。
 */
function cliText(): ServerMessages["cli"] {
  return messagesFor(cliLocale(process.env)).cli;
}

function isMainModule(): boolean {
  if (process.argv[1] === undefined) return false;
  const entry = resolve(process.argv[1]);
  const self = fileURLToPath(import.meta.url);
  if (entry === self) return true;
  // Node 把入口文件的 import.meta.url 解析成真实路径，argv[1] 却保留启动时写的路径：所在目录是符号链接
  // （Windows 上是目录联接）时两者字面不同，不比真实路径的话服务会什么都不做、以退出码 0 结束。
  // 桌面应用热更新后本机服务在使用者的数据目录下，那里被链接到别的盘并不少见。
  try {
    return realpathSync(entry) === realpathSync(self);
  } catch {
    return false;
  }
}

function definedEnvironment(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

/** `SUDUO_LARK_DEV_ENDPOINT`：只接受 http(s)://127.0.0.1 或 localhost（开发与界面验证用的假 Lark），其余一律忽略。 */
function larkDevEndpoint(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  try {
    const url = new URL(value.trim());
    if ((url.protocol !== "http:" && url.protocol !== "https:") || (url.hostname !== "127.0.0.1" && url.hostname !== "localhost")) return undefined;
    return `${url.protocol}//${url.host}`;
  } catch {
    return undefined;
  }
}
