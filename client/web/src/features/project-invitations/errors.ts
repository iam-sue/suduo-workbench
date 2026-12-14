import { classifyFailure } from "../../feedback/classify.js";
import type { Failure } from "../../feedback/types.js";
import type { Messages } from "../../i18n/messages/index.js";

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** 从 ApiClientError、普通错误对象或嵌套 error 字段中提取错误码。 */
export function errorCodeOf(cause: unknown): string | null {
  const record = asRecord(cause);
  if (typeof record?.["code"] === "string") return record["code"];
  const nested = asRecord(record?.["error"]);
  return typeof nested?.["code"] === "string" ? nested["code"] : null;
}

/**
 * 遇到 `AUTH_RATE_LIMITED` 时按 `details.retryAfterSeconds` 向上取整到分钟（至少 1 分钟）；
 * 不是限频错误返回 null。
 */
export function rateLimitRetryMinutes(cause: unknown): number | null {
  if (errorCodeOf(cause) !== "AUTH_RATE_LIMITED") return null;
  const record = asRecord(cause);
  const nested = asRecord(record?.["error"]);
  const details = asRecord(nested?.["details"]) ?? asRecord(record?.["details"]);
  const seconds = details?.["retryAfterSeconds"];
  if (typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0) {
    return Math.max(1, Math.ceil(seconds / 60));
  }
  return 1;
}

export function isInvitationInvalidError(cause: unknown): boolean {
  const code = errorCodeOf(cause);
  return code === "INVITATION_INVALID" || code === "INVITE_LINK_INVALID";
}

export function isPasswordIncorrectError(cause: unknown): boolean {
  return errorCodeOf(cause) === "PASSWORD_INCORRECT";
}

/** 邀请相关操作的失败：INVITATION_INVALID / INVITE_LINK_INVALID 统一换成人话提示。 */
export function classifyInvitationError(cause: unknown, t: Messages): Failure {
  const base = classifyFailure(cause);
  if (isInvitationInvalidError(cause)) {
    return { ...base, kind: "not_found", message: t.projectInvitations.errors.invalid };
  }
  return base;
}

/** 登录 / 注册 / 改密码的失败：AUTH_RATE_LIMITED 换算成「请 {n} 分钟后再试」。 */
export function classifyAuthError(cause: unknown, t: Messages): Failure {
  const base = classifyFailure(cause);
  const minutes = rateLimitRetryMinutes(cause);
  if (minutes !== null) {
    return { ...base, kind: "validation", message: t.projectInvitations.errors.rateLimited(minutes) };
  }
  return base;
}
