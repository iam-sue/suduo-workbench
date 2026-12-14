import type {
  ChangePasswordRequest,
  CurrentUserDto,
  LoginRequest,
  RegisterRequest,
} from "@suduo/cloud-contracts";
import type {
  UserRepository,
  UserWithTokenVersion,
} from "../infrastructure/user-repository.js";
import { ApplicationError, notFound } from "./errors.js";
import {
  DUMMY_PASSWORD_HASH,
  hashPassword,
  verifyPassword,
} from "./password-service.js";
import { AuthRateLimiter, authRateLimited } from "./rate-limiter.js";

interface DatabaseError extends Error {
  code?: string;
}

/**
 * 令牌版本进程内缓存（技术设计 T6）：userId → token_version。
 * 未命中时按主键查 users；改密码成功后就地更新，其它设备的旧令牌立即失效。
 */
export class TokenVersionCache {
  private readonly versions = new Map<string, number>();

  constructor(private readonly load: (userId: string) => Promise<number | null>) {}

  async get(userId: string): Promise<number | null> {
    const cached = this.versions.get(userId);
    if (cached !== undefined) return cached;
    const loaded = await this.load(userId);
    if (loaded === null) return null;
    // 令牌版本只增不减：并发改密码已写入更高版本时，不回退到旧值。
    const current = this.versions.get(userId);
    if (current === undefined || loaded > current) {
      this.versions.set(userId, loaded);
    }
    return this.versions.get(userId) ?? loaded;
  }

  set(userId: string, version: number): void {
    const current = this.versions.get(userId);
    if (current === undefined || version > current) {
      this.versions.set(userId, version);
    }
  }
}

export interface AuthServiceOptions {
  /** 登录 / 注册 / 改密码限频器（测试可注入自定义时钟与阈值）。 */
  rateLimiter?: AuthRateLimiter;
  /** 令牌版本缓存（缺省按主键回源 users 表）。 */
  tokenVersions?: TokenVersionCache;
}

export class AuthService {
  private readonly rateLimiter: AuthRateLimiter;
  private readonly tokenVersions: TokenVersionCache;

  constructor(
    private readonly users: UserRepository,
    options: AuthServiceOptions = {},
  ) {
    this.rateLimiter = options.rateLimiter ?? new AuthRateLimiter();
    this.tokenVersions =
      options.tokenVersions ??
      new TokenVersionCache((userId) => this.users.findTokenVersion(userId));
  }

  async register(request: RegisterRequest, ip = "unknown"): Promise<UserWithTokenVersion> {
    // 注册按来源地址计数（每次尝试都计，不论成败），超限在哈希密码之前即拒绝。
    const retryAfter = this.rateLimiter.consumeRegister(ip);
    if (retryAfter !== null) throw authRateLimited(retryAfter);
    const loginName = normalizeLoginName(request.loginName);
    const displayName = nonBlank(request.displayName, "Display name");
    const passwordHash = await hashPassword(request.password);
    try {
      const created = await this.users.create({ loginName, displayName, passwordHash });
      this.tokenVersions.set(created.user.id, created.tokenVersion);
      return created;
    } catch (error) {
      if (isDatabaseError(error) && error.code === "23505") {
        throw new ApplicationError(409, "LOGIN_NAME_TAKEN", "This username is already taken");
      }
      throw error;
    }
  }

  async login(request: LoginRequest, ip = "unknown"): Promise<UserWithTokenVersion> {
    const loginName = normalizeLoginName(request.loginName);
    // 超限时在查库与校验密码之前就拒绝（技术设计第四节）。
    const retryAfter = this.rateLimiter.checkLogin(loginName, ip);
    if (retryAfter !== null) throw authRateLimited(retryAfter);
    const record = await this.users.findForAuthentication(loginName);
    const passwordMatches = await verifyPassword(
      request.password,
      record?.passwordHash ?? DUMMY_PASSWORD_HASH,
    );
    if (record === null || !passwordMatches) {
      this.rateLimiter.recordLoginFailure(loginName, ip);
      throw new ApplicationError(401, "LOGIN_CREDENTIALS_INVALID", "Incorrect username or password");
    }
    this.rateLimiter.clearLogin(loginName, ip);
    const tokenVersion = record.tokenVersion ?? 0;
    this.tokenVersions.set(record.user.id, tokenVersion);
    return { user: record.user, tokenVersion };
  }

  /** 改密码（需求 R10、技术设计 T6）：当前密码错 400 PASSWORD_INCORRECT 并计入登录限频；成功则令牌版本 +1 并更新缓存。 */
  async changePassword(
    userId: string,
    loginName: string,
    request: ChangePasswordRequest,
    ip = "unknown",
  ): Promise<UserWithTokenVersion> {
    const normalizedLoginName = normalizeLoginName(loginName);
    const retryAfter = this.rateLimiter.checkPasswordChange(normalizedLoginName, ip);
    if (retryAfter !== null) throw authRateLimited(retryAfter);
    const record = await this.users.findForAuthenticationById(userId);
    if (record === null) throw notFound("User");
    const passwordMatches = await verifyPassword(request.currentPassword, record.passwordHash);
    if (!passwordMatches) {
      this.rateLimiter.recordPasswordChangeFailure(normalizedLoginName, ip);
      throw new ApplicationError(400, "PASSWORD_INCORRECT", "Current password is incorrect");
    }
    const passwordHash = await hashPassword(request.newPassword);
    const updated = await this.users.updatePassword(userId, passwordHash);
    if (updated === null) throw notFound("User");
    this.tokenVersions.set(userId, updated.tokenVersion);
    return updated;
  }

  async currentUser(userId: string): Promise<CurrentUserDto> {
    const user = await this.users.findById(userId);
    if (user === null) throw notFound("User");
    return user;
  }

  async currentUserWithTokenVersion(userId: string): Promise<UserWithTokenVersion> {
    const record = await this.users.findWithTokenVersionById(userId);
    if (record === null) throw notFound("User");
    return record;
  }

  /** 读取用户当前的令牌版本（优先命中进程内缓存，未命中按主键查 users）。 */
  tokenVersion(userId: string): Promise<number | null> {
    return this.tokenVersions.get(userId);
  }

  /** 释放内部定时器（服务关闭时调用）。 */
  close(): void {
    this.rateLimiter.close();
  }
}

function normalizeLoginName(value: string): string {
  return value.trim().toLowerCase();
}

function nonBlank(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) {
    throw new ApplicationError(400, "VALIDATION_ERROR", `${label} must not be empty`);
  }
  return normalized;
}

function isDatabaseError(error: unknown): error is DatabaseError {
  return error instanceof Error && "code" in error;
}
