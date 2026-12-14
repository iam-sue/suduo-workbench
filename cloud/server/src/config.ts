import { isAbsolute, relative, resolve } from "node:path";
import {
  REQUIREMENTS_SERVICE_MAX_ACTIVE_ATTACHMENTS_PER_REQUIREMENT,
} from "@suduo/cloud-contracts";
import { DEFAULT_ROOM_FILE_EXTENSIONS } from "./application/rooms/file-types.js";
import { resolveServiceVersion } from "./version.js";

const MAX_ATTACHMENT_BYTES = 314_572_800;

export interface RequirementsServiceConfig {
  host: string;
  port: number;
  databaseUrl: string;
  databasePoolMax: number;
  databaseConnectionTimeoutMs: number;
  authSecret: string;
  authTtlSeconds: number;
  authIssuer: string;
  authAudience: string;
  attachmentRoot: string;
  maxAttachmentBytes: number;
  maxAttachmentsPerRequirement: number;
  allowedAttachmentExtensions: ReadonlySet<string>;
  /**
   * 房间文件根目录（绝对路径，SuDuo 独占，与附件根目录分开）。
   * 可选只为兼容直接构造配置的旧测试；`loadConfig` 总会给出，缺省为 `<附件根目录>-rooms`。
   */
  roomFileRoot?: string;
  /** 房间文件允许的扩展名；缺省为常见图片 / 文档 / 压缩包 / 视频。 */
  allowedRoomFileExtensions?: ReadonlySet<string>;
  runMigrations: boolean;
  logger: boolean;
  /** 产品版本，健康检查对外报告；直接构造配置的测试可不传，按 "dev" 处理。 */
  version?: string;
  /**
   * 运维凭据的专用加密密钥（`REQUIREMENTS_OPS_SECRET_KEY`，base64 的 32 字节，技术设计 K12）。
   * 没配时由 `REQUIREMENTS_AUTH_SECRET` 派生；直接构造配置的测试可不传。
   */
  opsSecretKey?: Buffer;
  /** 部署方显式放开：运维凭据也可以经明文 HTTP 传输（`REQUIREMENTS_OPS_ALLOW_HTTP`，缺省 false，K13）。 */
  opsAllowHttp?: boolean;
  /**
   * 信任的反向代理跳数（`REQUIREMENTS_TRUST_PROXY`，缺省 false）：
   * `false` 不信任转发头；`true` 等价 1（只信任最近一跳代理）；正整数表示信任的代理跳数。
   */
  trustProxy?: boolean | number;
}

export function loadConfig(
  environment: NodeJS.ProcessEnv = process.env,
): RequirementsServiceConfig {
  const databaseUrl = required(environment, "REQUIREMENTS_DATABASE_URL");
  const authSecret = required(environment, "REQUIREMENTS_AUTH_SECRET");
  const attachmentRoot = required(environment, "REQUIREMENTS_ATTACHMENT_ROOT");
  if (!isAbsolute(attachmentRoot)) {
    throw new Error("REQUIREMENTS_ATTACHMENT_ROOT must be an absolute path");
  }
  const roomFileRoot = environment["REQUIREMENTS_ROOM_FILE_ROOT"]?.trim() || defaultRoomFileRoot(attachmentRoot);
  if (!isAbsolute(roomFileRoot)) {
    throw new Error("REQUIREMENTS_ROOM_FILE_ROOT must be an absolute path");
  }
  if (overlaps(roomFileRoot, attachmentRoot)) {
    throw new Error("REQUIREMENTS_ROOM_FILE_ROOT and REQUIREMENTS_ATTACHMENT_ROOT must not be the same directory or contain each other");
  }
  if (authSecret.length < 32) {
    throw new Error("REQUIREMENTS_AUTH_SECRET must be at least 32 characters");
  }

  return {
    host: environment["REQUIREMENTS_HOST"]?.trim() || "0.0.0.0",
    port: integer(environment, "REQUIREMENTS_PORT", 4100, 1, 65_535),
    databaseUrl,
    databasePoolMax: integer(
      environment,
      "REQUIREMENTS_DATABASE_POOL_MAX",
      10,
      2,
      100,
    ),
    databaseConnectionTimeoutMs: integer(
      environment,
      "REQUIREMENTS_DATABASE_CONNECTION_TIMEOUT_MS",
      5_000,
      100,
      60_000,
    ),
    authSecret,
    authTtlSeconds: durationSeconds(
      environment["REQUIREMENTS_AUTH_TTL"] ?? "8h",
    ),
    authIssuer:
      environment["REQUIREMENTS_AUTH_ISSUER"]?.trim() ||
      "suduo-requirements-service",
    authAudience:
      environment["REQUIREMENTS_AUTH_AUDIENCE"]?.trim() ||
      "suduo-local-bff",
    attachmentRoot,
    maxAttachmentBytes: integer(
      environment,
      "REQUIREMENTS_MAX_ATTACHMENT_BYTES",
      MAX_ATTACHMENT_BYTES,
      MAX_ATTACHMENT_BYTES,
      MAX_ATTACHMENT_BYTES,
    ),
    maxAttachmentsPerRequirement: integer(
      environment,
      "REQUIREMENTS_MAX_ATTACHMENTS_PER_REQUIREMENT",
      REQUIREMENTS_SERVICE_MAX_ACTIVE_ATTACHMENTS_PER_REQUIREMENT,
      1,
      REQUIREMENTS_SERVICE_MAX_ACTIVE_ATTACHMENTS_PER_REQUIREMENT,
    ),
    allowedAttachmentExtensions: attachmentExtensions(
      environment["REQUIREMENTS_ALLOWED_ATTACHMENT_EXTENSIONS"],
    ),
    roomFileRoot,
    allowedRoomFileExtensions: extensionSet(
      environment["REQUIREMENTS_ALLOWED_ROOM_FILE_EXTENSIONS"],
      DEFAULT_ROOM_FILE_EXTENSIONS,
      "REQUIREMENTS_ALLOWED_ROOM_FILE_EXTENSIONS",
    ),
    runMigrations: boolean(environment, "REQUIREMENTS_RUN_MIGRATIONS", true),
    logger: boolean(environment, "REQUIREMENTS_LOGGER", true),
    version: resolveServiceVersion(environment),
    ...opsSecretKey(environment["REQUIREMENTS_OPS_SECRET_KEY"]),
    opsAllowHttp: boolean(environment, "REQUIREMENTS_OPS_ALLOW_HTTP", false),
    trustProxy: trustProxy(environment, "REQUIREMENTS_TRUST_PROXY"),
  };
}

/** 运维凭据的专用密钥：base64（或 base64url）的正好 32 字节；没设或为空表示不用专用密钥（由登录密钥派生）。 */
function opsSecretKey(raw: string | undefined): { opsSecretKey?: Buffer } {
  const value = raw?.trim();
  if (value === undefined || value === "") return {};
  const key = /^[A-Za-z0-9+/_-]+={0,2}$/u.test(value) ? Buffer.from(value, "base64") : Buffer.alloc(0);
  if (key.length !== 32) {
    throw new Error("REQUIREMENTS_OPS_SECRET_KEY must be 32 random bytes in base64, for example: openssl rand -base64 32");
  }
  return { opsSecretKey: key };
}

/**
 * 附件缺省允许的扩展名：与房间文件同一份清单（需求附件评论文件与优先级 R13）。
 * 附件是需求的额外存储，PRD、截图、压缩包、视频都可能放进来；评论文件也按这份清单收，保证「存为附件」一定成功。
 */
const DEFAULT_ATTACHMENT_EXTENSIONS = DEFAULT_ROOM_FILE_EXTENSIONS;

function attachmentExtensions(raw: string | undefined): ReadonlySet<string> {
  return extensionSet(raw, DEFAULT_ATTACHMENT_EXTENSIONS, "REQUIREMENTS_ALLOWED_ATTACHMENT_EXTENSIONS");
}

function extensionSet(
  raw: string | undefined,
  defaults: readonly string[],
  name: string,
): ReadonlySet<string> {
  const values = raw === undefined || raw.trim() === ""
    ? defaults
    : raw.split(",").map((value) => value.trim().toLowerCase());
  const normalized = new Set<string>();
  for (const value of values) {
    const extension = value.startsWith(".") ? value : `.${value}`;
    if (!/^\.[a-z0-9]{1,12}$/u.test(extension)) {
      throw new Error(`${name} contains an invalid extension`);
    }
    normalized.add(extension);
  }
  if (normalized.size === 0) {
    throw new Error(`${name} must not be empty`);
  }
  return normalized;
}

/** 缺省房间文件根目录：附件根目录同级的 `<附件根>-rooms`。 */
export function defaultRoomFileRoot(attachmentRoot: string): string {
  return `${resolve(attachmentRoot)}-rooms`;
}

function overlaps(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  const inside = (child: string, parent: string) => {
    const path = relative(parent, child);
    return path === "" || (!path.startsWith("..") && !isAbsolute(path));
  };
  return inside(a, b) || inside(b, a);
}

function required(environment: NodeJS.ProcessEnv, name: string): string {
  const value = environment[name]?.trim();
  if (!value) {
    throw new Error(`${name} is not set`);
  }
  return value;
}

function integer(
  environment: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const raw = environment[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function boolean(
  environment: NodeJS.ProcessEnv,
  name: string,
  fallback: boolean,
): boolean {
  const raw = environment[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`${name} must be true or false`);
}

/**
 * 解析反向代理信任跳数（`REQUIREMENTS_TRUST_PROXY`）：
 * 接受 `false` / `true` / 正整数；`true` 等价 1（只信任最近一跳，避免客户端伪造 X-Forwarded-For 最左端地址）。
 */
function trustProxy(environment: NodeJS.ProcessEnv, name: string): false | number {
  const raw = environment[name]?.trim();
  if (raw === undefined || raw === "" || raw === "false") return false;
  if (raw === "true") return 1;
  if (/^[1-9]\d*$/u.test(raw)) {
    const hops = Number(raw);
    if (Number.isSafeInteger(hops) && hops >= 1) return hops;
  }
  throw new Error(`${name} must be false, true, or a positive integer`);
}

function durationSeconds(raw: string): number {
  const matched = /^(\d+)([smhd]?)$/.exec(raw.trim());
  if (!matched) {
    throw new Error("REQUIREMENTS_AUTH_TTL must be a number of seconds or a duration such as 30m, 8h, or 7d");
  }
  const amount = Number(matched[1]);
  const unit = matched[2] ?? "";
  const multiplier =
    unit === "m" ? 60 : unit === "h" ? 3_600 : unit === "d" ? 86_400 : 1;
  const seconds = amount * multiplier;
  if (!Number.isSafeInteger(seconds) || seconds < 60 || seconds > 2_592_000) {
    throw new Error("REQUIREMENTS_AUTH_TTL must be between 60 seconds and 30 days");
  }
  return seconds;
}
