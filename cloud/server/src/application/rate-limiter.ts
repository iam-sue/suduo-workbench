import { ApplicationError } from "./errors.js";

/** 单条限频规则：在固定时间窗口内允许的最大次数。 */
export interface RateLimitRule {
  readonly maxAttempts: number;
  readonly windowMs: number;
}

/** 认证相关的限频规则集合（技术设计第四节）。 */
export interface AuthRateLimitRules {
  /** 登录失败（与改密码当前密码错共用）：同一登录名 + 来源地址。 */
  readonly login: RateLimitRule;
  /** 登录失败（同一来源地址，防止遍历多个登录名）。 */
  readonly loginIp: RateLimitRule;
  /** 注册尝试（同一来源地址，不论成败）。 */
  readonly register: RateLimitRule;
}

/** 缺省阈值：登录 10 次 / 15 分钟、同地址登录 50 次 / 15 分钟、注册 10 次 / 小时。 */
export const DEFAULT_AUTH_RATE_LIMITS: AuthRateLimitRules = {
  login: { maxAttempts: 10, windowMs: 15 * 60 * 1_000 },
  loginIp: { maxAttempts: 50, windowMs: 15 * 60 * 1_000 },
  register: { maxAttempts: 10, windowMs: 60 * 60 * 1_000 },
};

/** 定期清理过期键的默认间隔（5 分钟）。 */
const DEFAULT_CLEANUP_INTERVAL_MS = 5 * 60 * 1_000;

export interface AuthRateLimiterOptions {
  /** 覆盖默认阈值（测试用）。 */
  limits?: Partial<AuthRateLimitRules>;
  /** 时钟来源（测试用，缺省为 `Date.now`）。 */
  now?: () => number;
  /** 定期清理过期键的间隔（毫秒；传 0 关闭后台定时器）。 */
  cleanupIntervalMs?: number;
}

interface WindowBucket {
  count: number;
  resetAt: number;
}

/**
 * 进程内固定窗口限频器（技术设计 T5 / 第四节）。
 * 云端单进程运行，内存记录 `key -> { count, resetAt }`，定期清理过期键；服务重启后清零可接受。
 */
export class AuthRateLimiter {
  private readonly rules: AuthRateLimitRules;
  private readonly now: () => number;
  private readonly buckets = new Map<string, WindowBucket>();
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor(options: AuthRateLimiterOptions = {}) {
    this.rules = {
      login: options.limits?.login ?? DEFAULT_AUTH_RATE_LIMITS.login,
      loginIp: options.limits?.loginIp ?? DEFAULT_AUTH_RATE_LIMITS.loginIp,
      register: options.limits?.register ?? DEFAULT_AUTH_RATE_LIMITS.register,
    };
    this.now = options.now ?? (() => Date.now());
    const cleanupIntervalMs = options.cleanupIntervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS;
    if (cleanupIntervalMs > 0) {
      this.cleanupTimer = setInterval(() => {
        this.prune();
      }, cleanupIntervalMs);
      this.cleanupTimer.unref();
    }
  }

  /** 检查登录是否已超限（在校验密码之前调用）：超限时返回 `Retry-After` 秒数，否则返回 null。 */
  checkLogin(loginName: string, ip: string): number | null {
    const byAccount = this.remainingRetryAfter(loginAccountKey(loginName, ip), this.rules.login);
    const byIp = this.remainingRetryAfter(loginIpKey(ip), this.rules.loginIp);
    if (byAccount === null && byIp === null) return null;
    return Math.max(byAccount ?? 0, byIp ?? 0);
  }

  /** 记录一次登录失败（同时计入登录名 + 地址与同地址上限）。 */
  recordLoginFailure(loginName: string, ip: string): void {
    this.increment(loginAccountKey(loginName, ip), this.rules.login);
    this.increment(loginIpKey(ip), this.rules.loginIp);
  }

  /** 登录成功后清掉该登录名 + 地址的失败计数。 */
  clearLogin(loginName: string, ip: string): void {
    this.buckets.delete(loginAccountKey(loginName, ip));
  }

  /** 检查改密码是否已超限（与登录失败共用 `login:{loginName}:{ip}`，校验当前密码前调用）。 */
  checkPasswordChange(loginName: string, ip: string): number | null {
    return this.remainingRetryAfter(loginAccountKey(loginName, ip), this.rules.login);
  }

  /** 改密码当前密码错误时计入 `login:{loginName}:{ip}`。 */
  recordPasswordChangeFailure(loginName: string, ip: string): void {
    this.increment(loginAccountKey(loginName, ip), this.rules.login);
  }

  /** 检查并记录一次注册尝试（按地址计数，不论成败）：超限返回 `Retry-After` 秒数，未超限则计一次并返回 null。 */
  consumeRegister(ip: string): number | null {
    const key = registerKey(ip);
    const retryAfter = this.remainingRetryAfter(key, this.rules.register);
    if (retryAfter !== null) return retryAfter;
    this.increment(key, this.rules.register);
    return null;
  }

  /** 清理已过期的窗口键，返回清理条数。 */
  prune(): number {
    const currentTime = this.now();
    let removed = 0;
    for (const [key, bucket] of this.buckets) {
      if (currentTime >= bucket.resetAt) {
        this.buckets.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  /** 当前内存里跟踪的键数量（便于测试确认清理生效）。 */
  get size(): number {
    return this.buckets.size;
  }

  /** 停止定期清理定时器。 */
  close(): void {
    if (this.cleanupTimer !== null) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }

  private remainingRetryAfter(key: string, rule: RateLimitRule): number | null {
    const currentTime = this.now();
    const bucket = this.buckets.get(key);
    if (bucket === undefined) return null;
    if (currentTime >= bucket.resetAt) {
      this.buckets.delete(key);
      return null;
    }
    if (bucket.count < rule.maxAttempts) return null;
    return Math.max(1, Math.ceil((bucket.resetAt - currentTime) / 1_000));
  }

  private increment(key: string, rule: RateLimitRule): void {
    const currentTime = this.now();
    const bucket = this.buckets.get(key);
    if (bucket === undefined || currentTime >= bucket.resetAt) {
      this.buckets.set(key, { count: 1, resetAt: currentTime + rule.windowMs });
      return;
    }
    bucket.count += 1;
  }
}

/** 构造 429 AUTH_RATE_LIMITED 错误（详情带 retryAfterSeconds；HTTP 错误处理器同时写 Retry-After 响应头）。 */
export function authRateLimited(retryAfterSeconds: number): ApplicationError {
  return new ApplicationError(
    429,
    "AUTH_RATE_LIMITED",
    "Too many attempts, please try again later",
    { retryAfterSeconds },
  );
}

function loginAccountKey(loginName: string, ip: string): string {
  return `login:${loginName}:${ip}`;
}

function loginIpKey(ip: string): string {
  return `login-ip:${ip}`;
}

function registerKey(ip: string): string {
  return `register:${ip}`;
}
