import { createPublicKey, verify, type KeyObject } from "node:crypto";
import { DESKTOP_UPDATE_CHANNELS, type DesktopUpdateChannel } from "@suduo/client-contracts";

/** 业务包里 payload.json 的结构（桌面应用热更新 技术设计 §3.3）。 */
export interface PayloadMeta {
  schema: 1;
  version: string;
  build: string;
  commit: string;
  base: string;
  minShell: number;
}

/** 验签后的更新清单（桌面应用热更新 技术设计 §4.1）。 */
export interface UpdateManifest extends PayloadMeta {
  channel: DesktopUpdateChannel;
  payload: { url: string; size: number; sha256: string };
  notesUrl: string;
}

export interface VerifyManifestOptions {
  /** 允许 http://127.0.0.1 或 http://localhost 的业务包地址（测试更新源用）。 */
  allowInsecureUrl?: boolean;
}

export type VerifyManifestResult =
  | { ok: true; manifest: UpdateManifest }
  | { ok: false; reason: "malformed" | "signature" | "schema" | "channel" };

export interface DecideUpdateInput {
  manifest: UpdateManifest;
  currentBuild: string | null;
  installedBase: string;
  shellLevel: number;
  failedBuilds: readonly string[];
}

export type UpdateDecision = "none" | "hot" | "full";

const BUILD_PATTERN = /^\d{14}$/;
const SHA256_PATTERN = /^[0-9a-fA-F]{64}$/;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** 判断字符串是否为合法的 14 位数字构建号。 */
export function isBuildNumber(value: unknown): value is string {
  return typeof value === "string" && BUILD_PATTERN.test(value);
}

/** 解析业务包里的 payload.json；逐项校验类型，不合格返回 null。 */
export function parsePayloadMeta(text: string): PayloadMeta | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  return parsePayloadMetaObject(raw);
}

/**
 * 校验并解析 suduo-update.json（{"signed": "<原文>", "signature": "<base64>"}）。
 * 先对 signed 原文做 Ed25519 验签，验过了才解析 signed 的 JSON 并逐项校验字段与通道。
 */
export function verifyManifest(
  text: string,
  publicKeys: readonly string[],
  expectedChannel: DesktopUpdateChannel | null,
  options?: VerifyManifestOptions,
): VerifyManifestResult {
  let outer: unknown;
  try {
    outer = JSON.parse(text);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (!isRecord(outer)) return { ok: false, reason: "malformed" };
  const signed = outer["signed"];
  const signature = outer["signature"];
  if (typeof signed !== "string" || typeof signature !== "string") {
    return { ok: false, reason: "malformed" };
  }

  // 先验签：公钥列表为空、签名不是合法 base64、或没有任何一把公钥验过，都直接拒绝，不解析 signed。
  if (!verifyEd25519(signed, signature, publicKeys)) {
    return { ok: false, reason: "signature" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(signed);
  } catch {
    return { ok: false, reason: "schema" };
  }
  const manifest = parseManifestObject(parsed, options?.allowInsecureUrl === true);
  if (manifest === null) return { ok: false, reason: "schema" };

  if (expectedChannel !== null && manifest.channel !== expectedChannel) {
    return { ok: false, reason: "channel" };
  }
  return { ok: true, manifest };
}

/** 14 位数字构建号按数值比较。 */
export function compareBuild(a: string, b: string): number {
  const left = Number(a);
  const right = Number(b);
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * 根据清单、当前构建、底座指纹、外壳级别与失败名单判断更新方式：
 * - 不比当前构建新（currentBuild 为 null 时任何构建都算新）或在 failedBuilds 里 → none
 * - 底座指纹相同且 minShell ≤ shellLevel → hot
 * - 其余 → full
 */
export function decideUpdate(input: DecideUpdateInput): UpdateDecision {
  if (input.failedBuilds.includes(input.manifest.build)) return "none";
  if (input.currentBuild !== null && compareBuild(input.manifest.build, input.currentBuild) <= 0) {
    return "none";
  }
  if (input.manifest.base === input.installedBase && input.manifest.minShell <= input.shellLevel) {
    return "hot";
  }
  return "full";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isBase64(value: string): boolean {
  return value.length > 0 && value.length % 4 === 0 && BASE64_PATTERN.test(value);
}

function parsePublicKey(spkiBase64: string): KeyObject | null {
  if (!isBase64(spkiBase64)) return null;
  try {
    const key = createPublicKey({
      key: Buffer.from(spkiBase64, "base64"),
      format: "der",
      type: "spki",
    });
    return key.asymmetricKeyType === "ed25519" ? key : null;
  } catch {
    return null;
  }
}

function verifyEd25519(signed: string, signature: string, publicKeys: readonly string[]): boolean {
  if (publicKeys.length === 0 || !isBase64(signature)) return false;
  const data = Buffer.from(signed, "utf8");
  const signatureBytes = Buffer.from(signature, "base64");
  for (const rawKey of publicKeys) {
    const key = parsePublicKey(rawKey);
    if (key === null) continue;
    try {
      if (verify(null, data, key, signatureBytes)) return true;
    } catch {
      // 这把公钥验不过或格式异常时继续试下一把。
    }
  }
  return false;
}

function parsePayloadMetaObject(raw: unknown): PayloadMeta | null {
  if (!isRecord(raw)) return null;
  if (raw["schema"] !== 1) return null;
  const version = raw["version"];
  const build = raw["build"];
  const commit = raw["commit"];
  const base = raw["base"];
  const minShell = raw["minShell"];
  if (!isNonEmptyString(version)) return null;
  if (!isBuildNumber(build)) return null;
  if (!isNonEmptyString(commit)) return null;
  if (!isNonEmptyString(base)) return null;
  if (typeof minShell !== "number" || !Number.isInteger(minShell) || minShell < 1) return null;
  return { schema: 1, version, build, commit, base, minShell };
}

function parseManifestObject(raw: unknown, allowInsecureUrl: boolean): UpdateManifest | null {
  const meta = parsePayloadMetaObject(raw);
  if (meta === null || !isRecord(raw)) return null;
  const channel = raw["channel"];
  if (!isUpdateChannel(channel)) return null;
  const payload = raw["payload"];
  if (!isRecord(payload)) return null;
  const url = payload["url"];
  const size = payload["size"];
  const sha256 = payload["sha256"];
  if (typeof url !== "string" || !isAllowedPayloadUrl(url, allowInsecureUrl)) return null;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) return null;
  if (typeof sha256 !== "string" || !SHA256_PATTERN.test(sha256)) return null;
  const notesUrl = raw["notesUrl"];
  if (typeof notesUrl !== "string" || !isAllowedNotesUrl(notesUrl, allowInsecureUrl)) return null;
  return {
    ...meta,
    channel,
    payload: { url, size, sha256 },
    notesUrl,
  };
}

function isUpdateChannel(value: unknown): value is DesktopUpdateChannel {
  return typeof value === "string" && (DESKTOP_UPDATE_CHANNELS as readonly string[]).includes(value);
}

function isAllowedPayloadUrl(raw: string, allowInsecureUrl: boolean): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol === "https:") return true;
  if (allowInsecureUrl && parsed.protocol === "http:") {
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  }
  return false;
}

function isAllowedNotesUrl(raw: string, allowInsecureUrl: boolean): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol === "https:") return true;
  return allowInsecureUrl && parsed.protocol === "http:";
}
