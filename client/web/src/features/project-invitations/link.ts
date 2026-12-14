import { INVITE_LINK_CODE_PATTERN } from "@suduo/cloud-contracts";
import { useSyncExternalStore } from "react";

const INVITE_CODE_RE = new RegExp(INVITE_LINK_CODE_PATTERN);
const PENDING_INVITE_CODE_KEY = "suduo.pendingInviteCode";
const pendingListeners = new Set<() => void>();
// 按原始字符串缓存解析结果，保证 useSyncExternalStore 的 snapshot 引用稳定。
let cachedRaw: string | null = null;
let cachedPending: PendingInvite | null = null;

export interface ParsedInviteLink {
  baseUrl: string;
  code: string;
}

export type PendingInvite = ParsedInviteLink;

/**
 * 解析邀请链接（需求 4.2、技术设计 6.1）：
 * 形如 `https://<服务器地址>[/路径前缀]/join/<码>`，保留路径前缀、去掉末尾斜杠；
 * 码按契约 `INVITE_LINK_CODE_PATTERN` 校验；接受前后空白；非法输入返回 null。
 */
export function parseInviteLink(text: string): ParsedInviteLink | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const pathname = url.pathname.replace(/\/+$/, "");
  const match = /^(.*)\/join\/([^/]+)$/.exec(pathname);
  if (match === null) return null;
  const prefix = (match[1] ?? "").replace(/\/+$/, "");
  const code = match[2] ?? "";
  if (!INVITE_CODE_RE.test(code)) return null;
  return {
    baseUrl: `${url.origin}${prefix}`,
    code,
  };
}

/** 归一化服务地址以便比对两个地址是否指向同一服务器（小写协议与主机名、去掉末尾斜杠）。 */
export function normalizeServerBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (trimmed === "") return "";
  try {
    const url = new URL(trimmed);
    const pathname = url.pathname.replace(/\/+$/, "");
    return `${url.origin}${pathname}`;
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

function emitPendingChange(): void {
  for (const listener of pendingListeners) listener();
}

function parsePendingPayload(raw: string): PendingInvite | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record["baseUrl"] !== "string" || typeof record["code"] !== "string") return null;
    const baseUrl = normalizeServerBaseUrl(record["baseUrl"]);
    const code = record["code"];
    if (baseUrl === "" || !INVITE_CODE_RE.test(code)) return null;
    return { baseUrl, code };
  } catch {
    return null;
  }
}

/** 把未登录时从邀请链接识别出的服务器地址与码暂存到 sessionStorage，登录后同服务器才弹确认，用完即清。 */
export function savePendingInviteCode(invite: PendingInvite): void {
  const baseUrl = normalizeServerBaseUrl(invite.baseUrl);
  if (baseUrl === "" || !INVITE_CODE_RE.test(invite.code)) return;
  const normalized: PendingInvite = { baseUrl, code: invite.code };
  const serialized = JSON.stringify(normalized);
  try {
    sessionStorage.setItem(PENDING_INVITE_CODE_KEY, serialized);
  } catch {
    // 浏览器禁用 sessionStorage 时静默忽略。
  }
  cachedRaw = serialized;
  cachedPending = normalized;
  emitPendingChange();
}

export function readPendingInviteCode(): PendingInvite | null {
  try {
    const raw = sessionStorage.getItem(PENDING_INVITE_CODE_KEY);
    if (raw === null) {
      cachedRaw = null;
      cachedPending = null;
      return null;
    }
    if (raw === cachedRaw) return cachedPending;
    const parsed = parsePendingPayload(raw);
    if (parsed === null) {
      // 旧格式（纯字符串）或损坏数据：当作无效并清掉。
      try {
        sessionStorage.removeItem(PENDING_INVITE_CODE_KEY);
      } catch {
        // 忽略存储不可用。
      }
      cachedRaw = null;
      cachedPending = null;
      return null;
    }
    cachedRaw = raw;
    cachedPending = parsed;
    return cachedPending;
  } catch {
    cachedRaw = null;
    cachedPending = null;
    return null;
  }
}

export function clearPendingInviteCode(): void {
  try {
    sessionStorage.removeItem(PENDING_INVITE_CODE_KEY);
  } catch {
    // 忽略存储不可用。
  }
  cachedRaw = null;
  cachedPending = null;
  emitPendingChange();
}

export function usePendingInviteCode(): PendingInvite | null {
  return useSyncExternalStore(
    (listener) => {
      pendingListeners.add(listener);
      return () => pendingListeners.delete(listener);
    },
    readPendingInviteCode,
    () => null,
  );
}
