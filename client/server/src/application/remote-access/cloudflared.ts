import { randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import type { RemoteAccessCloudflaredInfo } from "@suduo/client-contracts";
import { execAgentCommand, type AgentExec, type AgentExecResult } from "../agents/agent-exec.js";
import { defaultIsExecutable, resolveExecutable } from "../agents/resolver.js";

const VERSION_TIMEOUT_MS = 10_000;
const SUBCOMMAND_TIMEOUT_MS = 30_000;
const LOGIN_URL_TIMEOUT_MS = 30_000;
/** cloudflared 约 8 分钟拿不到授权会自己退出；外层给 10 分钟兜底，避免进程永久挂死。 */
const LOGIN_PROCESS_TIMEOUT_MS = 10 * 60_000;
const KILL_GRACE_MS = 5_000;
const EXIT_WAIT_MS = 1_500;

const VERSION_PATTERN = /cloudflared\s+version\s+([^\s]+)/i;
const LOGIN_URL_PATTERN = /https:\/\/dash\.cloudflare\.com\/argotunnel[^\s"'<>]*/;
const TUNNEL_ID_FALLBACK_PATTERN = /with id ([0-9a-f-]{36})/i;
const DNS_ALREADY_EXISTS_PATTERN = /already exists|record with that host/i;
const CONNECTED_OUTPUT_MARKER = "Registered tunnel connection";

export class CloudflaredCommandError extends Error {
  constructor(
    readonly command: string,
    readonly output: string,
    readonly exitCode: number | null = null,
    readonly timedOut = false,
    readonly spawnError: string | null = null,
  ) {
    const summary =
      output.trim() ||
      (timedOut
        ? `${command} timed out`
        : spawnError
          ? `${command} spawn failed (${spawnError})`
          : `${command} exited with code ${String(exitCode ?? "unknown")}`);
    super(summary);
    this.name = "CloudflaredCommandError";
  }
}

export interface CloudflaredLoginResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  output: string;
}

export interface CloudflaredLoginHandle {
  url: string;
  pid: number | null;
  done: Promise<CloudflaredLoginResult>;
  cancel(): Promise<void>;
}

export interface CloudflaredTunnelRunInput {
  executablePath: string;
  configPath: string;
  credentialsPath: string;
  port: number;
  tunnelId: string;
  env?: NodeJS.ProcessEnv;
}

export type CloudflaredRouteDnsResult =
  | { ok: true; output: string }
  | { ok: false; alreadyExists: true; message: string };

/**
 * 找 cloudflared 可执行文件：设置了手动路径时只认它，否则按 PATH 与常见安装目录查找，
 * 都没有时再看 SuDuo 一键安装放在数据目录里的那一份（managedPath）。
 */
export function resolveCloudflaredExecutable(
  overridePath: string | null,
  env: NodeJS.ProcessEnv = process.env,
  isExecutable?: (candidate: string) => boolean,
  managedPath?: string | null,
): string | null {
  const found = resolveExecutable(["cloudflared"], {
    override: overridePath,
    env,
    ...(isExecutable === undefined ? {} : { isExecutable }),
  });
  if (found !== null || (overridePath !== null && overridePath.trim() !== "")) return found;
  if (managedPath === undefined || managedPath === null) return null;
  return (isExecutable ?? defaultIsExecutable(process.platform))(managedPath) ? managedPath : null;
}

export interface CloudflaredProbeOptions {
  env?: NodeJS.ProcessEnv;
  exec?: AgentExec;
  timeoutMs?: number;
  isExecutable?: (candidate: string) => boolean;
  /** SuDuo 一键安装的位置。 */
  managedPath?: string | null;
}

/**
 * 检测 cloudflared 并说明结果：找到且版本命令正常时带 info；
 * 找到了文件但跑不起来时带 path 与 failure（超时 / 退出码 / 输出），供界面说明原因。
 */
export type CloudflaredProbeResult =
  | { info: RemoteAccessCloudflaredInfo }
  | { info: null; path: string | null; failure: string | null };

export async function probeCloudflared(
  overridePath: string | null,
  options: CloudflaredProbeOptions = {},
): Promise<CloudflaredProbeResult> {
  const env = options.env ?? process.env;
  const executablePath = resolveCloudflaredExecutable(overridePath, env, options.isExecutable, options.managedPath);
  if (executablePath === null) {
    return { info: null, path: null, failure: null };
  }
  const exec = options.exec ?? execAgentCommand;
  const timeoutMs = options.timeoutMs ?? VERSION_TIMEOUT_MS;
  const result = await exec(executablePath, ["--version"], { timeoutMs, env });
  const combined = combineOutput(result);
  if (result.spawnError !== null) {
    return { info: null, path: executablePath, failure: `--version spawn failed (${result.spawnError})` };
  }
  if (result.timedOut) {
    return { info: null, path: executablePath, failure: `--version timed out after ${String(Math.round(timeoutMs / 1000))}s` };
  }
  if (result.exitCode !== 0) {
    const status = result.exitCode === null ? "was killed" : `exited with code ${String(result.exitCode)}`;
    return { info: null, path: executablePath, failure: [`--version ${status}`, combined.slice(0, 500)].filter((part) => part !== "").join(": ") };
  }
  const match = VERSION_PATTERN.exec(combined);
  if (!match?.[1]) {
    return { info: null, path: executablePath, failure: `--version output has no version: ${combined.slice(0, 200) || "(empty)"}` };
  }
  return { info: { path: executablePath, version: match[1] } };
}

/** 检测本机 cloudflared 路径与版本（解析 `cloudflared version X`）。 */
export async function detectCloudflared(
  overridePath: string | null,
  options: CloudflaredProbeOptions = {},
): Promise<RemoteAccessCloudflaredInfo | null> {
  return (await probeCloudflared(overridePath, options)).info;
}

/**
 * 发起 Cloudflare 登录：`cloudflared tunnel login`。
 * 必须把子进程的 HOME 指向隔离目录（实测 cert.pem 总是写到 `$HOME/.cloudflared/cert.pem`，
 * `--origincert` / `TUNNEL_ORIGIN_CERT` 管不到）。
 */
export function startCloudflaredLogin(input: {
  executablePath: string;
  loginHomeDir: string;
  env?: NodeJS.ProcessEnv;
  urlTimeoutMs?: number;
  processTimeoutMs?: number;
  killGraceMs?: number;
}): Promise<CloudflaredLoginHandle> {
  const baseEnv = input.env ?? process.env;
  const childEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    HOME: input.loginHomeDir,
    ...(process.platform === "win32" ? { USERPROFILE: input.loginHomeDir } : {}),
  };
  const child = spawnCloudflaredProcess(input.executablePath, ["tunnel", "login"], childEnv);
  const pid = child.pid ?? null;
  const urlTimeoutMs = input.urlTimeoutMs ?? LOGIN_URL_TIMEOUT_MS;
  const processTimeoutMs = input.processTimeoutMs ?? LOGIN_PROCESS_TIMEOUT_MS;
  const killGraceMs = input.killGraceMs ?? KILL_GRACE_MS;

  const exitHook = (): void => {
    if (pid !== null) killProcessTree(pid, "SIGKILL");
  };
  if (pid !== null) {
    process.on("exit", exitHook);
  }

  let output = "";
  let lineBuffer = "";
  let finished = false;
  let cancelled = false;
  let exitGraceTimer: NodeJS.Timeout | null = null;
  let processTimer: NodeJS.Timeout | null = null;
  let resolveDone!: (result: CloudflaredLoginResult) => void;
  const done = new Promise<CloudflaredLoginResult>((resolve) => {
    resolveDone = resolve;
  });

  const cleanupHooks = (): void => {
    if (pid !== null) {
      process.off("exit", exitHook);
    }
    if (exitGraceTimer !== null) {
      clearTimeout(exitGraceTimer);
      exitGraceTimer = null;
    }
    if (processTimer !== null) {
      clearTimeout(processTimer);
      processTimer = null;
    }
  };

  const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (finished) return;
    finished = true;
    cleanupHooks();
    resolveDone({ exitCode: code, signal, output: output.trim() });
  };

  const cancel = async (): Promise<void> => {
    if (finished) return;
    cancelled = true;
    if (pid !== null) {
      killProcessTree(pid, "SIGTERM");
    }
    const forced = setTimeout(() => {
      if (!finished && pid !== null) {
        killProcessTree(pid, "SIGKILL");
      }
    }, killGraceMs);
    forced.unref?.();
    let capTimer: NodeJS.Timeout | undefined;
    const cap = new Promise<void>((resolve) => {
      capTimer = setTimeout(resolve, killGraceMs + EXIT_WAIT_MS);
      capTimer.unref?.();
    });
    await Promise.race([done.then(() => undefined), cap]);
    clearTimeout(forced);
    clearTimeout(capTimer);
    if (!finished) {
      if (pid !== null) killProcessTree(pid, "SIGKILL");
      finish(null, "SIGKILL");
    }
  };

  processTimer = setTimeout(() => {
    if (!finished && pid !== null) {
      killProcessTree(pid, "SIGKILL");
    }
  }, processTimeoutMs);
  processTimer.unref?.();

  return new Promise<CloudflaredLoginHandle>((resolveStart, rejectStart) => {
    let settledStart = false;
    const urlTimer = setTimeout(() => {
      if (settledStart) return;
      settledStart = true;
      void cancel();
      rejectStart(new CloudflaredCommandError("cloudflared tunnel login", output.trim(), null, true));
    }, urlTimeoutMs);
    urlTimer.unref?.();

    const tryResolveUrl = (text: string): void => {
      if (settledStart) return;
      const match = LOGIN_URL_PATTERN.exec(text);
      if (!match?.[0]) return;
      settledStart = true;
      clearTimeout(urlTimer);
      resolveStart({
        url: match[0],
        pid,
        done,
        cancel,
      });
    };

    const onChunk = (chunk: string): void => {
      output += chunk;
      lineBuffer += chunk;
      let newline = lineBuffer.indexOf("\n");
      while (newline >= 0) {
        const line = lineBuffer.slice(0, newline);
        lineBuffer = lineBuffer.slice(newline + 1);
        tryResolveUrl(line);
        newline = lineBuffer.indexOf("\n");
      }
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", onChunk);
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", onChunk);

    child.once("error", (error: NodeJS.ErrnoException) => {
      finish(null, null);
      if (!settledStart) {
        settledStart = true;
        clearTimeout(urlTimer);
        rejectStart(
          new CloudflaredCommandError(
            "cloudflared tunnel login",
            output.trim() || error.message,
            null,
            false,
            error.code ?? error.message,
          ),
        );
      }
    });

    child.once("close", (code, signal) => {
      if (lineBuffer !== "") {
        tryResolveUrl(lineBuffer);
        lineBuffer = "";
      }
      finish(code, signal);
      if (!settledStart) {
        settledStart = true;
        clearTimeout(urlTimer);
        rejectStart(
          new CloudflaredCommandError(
            "cloudflared tunnel login",
            output.trim() || (cancelled ? "login cancelled" : ""),
            code,
          ),
        );
      }
    });

    child.once("exit", (code, signal) => {
      exitGraceTimer = setTimeout(() => finish(code, signal), 1_000);
      exitGraceTimer.unref?.();
    });
  });
}

/** 建具名隧道：`cloudflared tunnel --config <config> --origincert <cert> create --output json --credentials-file <cred> suduo-<8位随机hex>`。 */
export async function createCloudflaredTunnel(input: {
  executablePath: string;
  configPath: string;
  certPath: string;
  credentialsPath: string;
  name?: string;
  env?: NodeJS.ProcessEnv;
  exec?: AgentExec;
  timeoutMs?: number;
}): Promise<{ tunnelId: string; name: string; output: string }> {
  const name = input.name ?? `suduo-${randomBytes(4).toString("hex")}`;
  const exec = input.exec ?? execAgentCommand;
  const result = await exec(
    input.executablePath,
    [
      "tunnel",
      "--config",
      input.configPath,
      "--origincert",
      input.certPath,
      "create",
      "--output",
      "json",
      "--credentials-file",
      input.credentialsPath,
      name,
    ],
    {
      timeoutMs: input.timeoutMs ?? SUBCOMMAND_TIMEOUT_MS,
      env: input.env ?? process.env,
    },
  );
  const output = combineOutput(result);
  if (result.spawnError !== null || result.timedOut || result.exitCode !== 0) {
    throw new CloudflaredCommandError(
      "cloudflared tunnel create",
      output,
      result.exitCode,
      result.timedOut,
      result.spawnError,
    );
  }
  const tunnelId = parseTunnelId(result.stdout, output);
  if (tunnelId === null) {
    throw new CloudflaredCommandError("cloudflared tunnel create", output, result.exitCode);
  }
  return { tunnelId, name, output };
}

/** 配解析：`cloudflared tunnel --config <config> --origincert <cert> route dns [--overwrite-dns] <id> <hostname>`。 */
export async function routeCloudflaredDns(input: {
  executablePath: string;
  configPath: string;
  certPath: string;
  tunnelId: string;
  hostname: string;
  overwrite?: boolean;
  env?: NodeJS.ProcessEnv;
  exec?: AgentExec;
  timeoutMs?: number;
}): Promise<CloudflaredRouteDnsResult> {
  const exec = input.exec ?? execAgentCommand;
  const args = [
    "tunnel",
    "--config",
    input.configPath,
    "--origincert",
    input.certPath,
    "route",
    "dns",
    ...(input.overwrite ? ["--overwrite-dns"] : []),
    input.tunnelId,
    input.hostname,
  ];
  const result = await exec(input.executablePath, args, {
    timeoutMs: input.timeoutMs ?? SUBCOMMAND_TIMEOUT_MS,
    env: input.env ?? process.env,
  });
  const output = combineOutput(result);
  if (result.spawnError === null && !result.timedOut && result.exitCode === 0) {
    return { ok: true, output };
  }
  if (result.spawnError === null && !result.timedOut && DNS_ALREADY_EXISTS_PATTERN.test(output)) {
    return { ok: false, alreadyExists: true, message: output };
  }
  throw new CloudflaredCommandError(
    "cloudflared tunnel route dns",
    output,
    result.exitCode,
    result.timedOut,
    result.spawnError,
  );
}

/** 删隧道：`cloudflared tunnel --config <config> --origincert <cert> delete -f <id>`。 */
export async function deleteCloudflaredTunnel(input: {
  executablePath: string;
  configPath: string;
  certPath: string;
  tunnelId: string;
  env?: NodeJS.ProcessEnv;
  exec?: AgentExec;
  timeoutMs?: number;
}): Promise<{ deleted: boolean; output: string }> {
  const exec = input.exec ?? execAgentCommand;
  const result = await exec(
    input.executablePath,
    ["tunnel", "--config", input.configPath, "--origincert", input.certPath, "delete", "-f", input.tunnelId],
    {
      timeoutMs: input.timeoutMs ?? SUBCOMMAND_TIMEOUT_MS,
      env: input.env ?? process.env,
    },
  );
  const output = combineOutput(result);
  return {
    deleted: result.spawnError === null && !result.timedOut && result.exitCode === 0,
    output,
  };
}

/** 运行隧道：`cloudflared tunnel --config <config> --no-autoupdate run --credentials-file <cred> --url http://127.0.0.1:<port> <id>`。 */
export function spawnCloudflaredTunnelRun(input: CloudflaredTunnelRunInput): ChildProcess {
  const args = [
    "tunnel",
    "--config",
    input.configPath,
    "--no-autoupdate",
    "run",
    "--credentials-file",
    input.credentialsPath,
    "--url",
    `http://127.0.0.1:${String(input.port)}`,
    input.tunnelId,
  ];
  return spawnCloudflaredProcess(input.executablePath, args, input.env ?? process.env);
}

/** 判断 `cloudflared tunnel run` 的输出行是否表明隧道连接已注册成功。 */
export function isCloudflaredConnectedOutput(line: string): boolean {
  return line.includes(CONNECTED_OUTPUT_MARKER);
}

/** 按 PID 停掉 cloudflared 及其整个进程组（照 upstream-mcp-pool.ts）。 */
export function killProcessTree(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      }).on("error", () => undefined);
    } catch {
      // 进程已经退出。
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // 进程组已经不存在。
  }
}

function spawnCloudflaredProcess(
  file: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): ChildProcess {
  if (process.platform === "win32") {
    if (/\.(cmd|bat)$/i.test(file)) {
      return spawn(
        "cmd.exe",
        ["/d", "/s", "/c", `"${[file, ...args].map(quoteWindows).join(" ")}"`],
        {
          env,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          windowsVerbatimArguments: true,
        },
      );
    }
    return spawn(file, [...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  }
  // 自成进程组，停止时按组 SIGTERM / SIGKILL，不留孤儿进程。
  return spawn(file, [...args], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
}

function quoteWindows(value: string): string {
  return /[\s"&|<>^]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function combineOutput(result: AgentExecResult): string {
  return [result.stderr.trim(), result.stdout.trim()].filter((part) => part !== "").join("\n");
}

function parseTunnelId(stdout: string, combinedOutput: string): string | null {
  try {
    const parsed = JSON.parse(stdout) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const id = (parsed as Record<string, unknown>)["id"];
      if (typeof id === "string" && id.trim() !== "") {
        return id.trim();
      }
    }
  } catch {
    // JSON 解析失败，退回正则提取。
  }
  const match = TUNNEL_ID_FALLBACK_PATTERN.exec(combinedOutput);
  return match?.[1] ?? null;
}
