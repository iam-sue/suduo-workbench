import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { AuthSessionDto, CurrentUserDto } from "@suduo/cloud-contracts";
import { Client, Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ArtifactVersionService } from "../src/application/artifact-version-service.js";
import type { AttachmentService } from "../src/application/attachment-service.js";
import { AuthService } from "../src/application/auth-service.js";
import type { CollaborationService } from "../src/application/collaboration-service.js";
import { RequirementsEventHub } from "../src/application/event-hub.js";
import {
  AuthRateLimiter,
  DEFAULT_AUTH_RATE_LIMITS,
  type AuthRateLimitRules,
} from "../src/application/rate-limiter.js";
import type { RequirementsServiceConfig } from "../src/config.js";
import { buildHttpServer } from "../src/http/server.js";
import type { AttachmentStorage } from "../src/infrastructure/attachment-storage.js";
import { Database } from "../src/infrastructure/database.js";
import { runMigrations } from "../src/infrastructure/migration-runner.js";
import { UserRepository } from "../src/infrastructure/user-repository.js";
import { ignoreTerminatedConnections } from "./pg-test-support.js";

/**
 * 账号安全与公网基本防护（需求 4.5 / R9 / R10，技术设计 T5 / T6 / 第四、五节）：
 * - 进程内固定窗口限频（登录失败按账号+地址与按地址、注册按地址、改密码当前密码错计入登录限频）
 * - 超限在校验密码前 429 AUTH_RATE_LIMITED，带 details.retryAfterSeconds 与 Retry-After 响应头
 * - 窗口过期恢复、登录成功清零、TRUST_PROXY 来源地址解析
 * - 改密码（400 PASSWORD_INCORRECT / 成功回新会话）、令牌版本 tv 校验与缓存未命中回源、不带 tv 的旧令牌兼容
 */

const PG_CONFIG = { host: "127.0.0.1", port: 15_432, user: "suduo" };

let databaseName: string;
let pool: Pool;
let database: Database;
const openServers: Array<Awaited<ReturnType<typeof buildHttpServer>>> = [];

beforeAll(async () => {
  databaseName = `suduo_account_security_${randomUUID().replaceAll("-", "")}`;
  const admin = new Client({ ...PG_CONFIG, database: "postgres" });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${quotedIdentifier(databaseName)}`);
  } finally {
    await admin.end();
  }
  pool = ignoreTerminatedConnections(new Pool({ ...PG_CONFIG, database: databaseName }));
  await runMigrations(pool);
  database = new Database(pool);
});

afterEach(async () => {
  await Promise.all(
    openServers.splice(0).map(async (server) => {
      await server.close().catch(() => undefined);
    }),
  );
});

afterAll(async () => {
  if (pool !== undefined) await pool.end();
  if (databaseName !== undefined) {
    const cleanup = new Client({ ...PG_CONFIG, database: "postgres" });
    await cleanup.connect();
    try {
      await cleanup.query(`DROP DATABASE ${quotedIdentifier(databaseName)} WITH (FORCE)`);
    } finally {
      await cleanup.end();
    }
  }
});

async function createTestServer(options: {
  trustProxy?: boolean | number;
  now?: () => number;
  limits?: Partial<AuthRateLimitRules>;
  users?: UserRepository;
} = {}) {
  const users = options.users ?? new UserRepository(database);
  const rateLimiter = new AuthRateLimiter({
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.limits === undefined ? {} : { limits: options.limits }),
    cleanupIntervalMs: 0,
  });
  const auth = new AuthService(users, { rateLimiter });
  const events = new RequirementsEventHub();
  const server = await buildHttpServer({
    config: testConfig(options.trustProxy ?? false),
    database,
    auth,
    collaboration: {} as CollaborationService,
    attachments: { close: async () => undefined } as unknown as AttachmentService,
    artifactVersions: {} as ArtifactVersionService,
    attachmentStorage: {} as AttachmentStorage,
    events,
  });
  openServers.push(server);
  return { server, users, rateLimiter, auth, events };
}

describe("AuthRateLimiter 单元行为", () => {
  it("默认阈值与技术设计一致，并可清理已过期键", () => {
    expect(DEFAULT_AUTH_RATE_LIMITS).toEqual({
      login: { maxAttempts: 10, windowMs: 15 * 60 * 1_000 },
      loginIp: { maxAttempts: 50, windowMs: 15 * 60 * 1_000 },
      register: { maxAttempts: 10, windowMs: 60 * 60 * 1_000 },
    });

    let now = 1_000_000;
    const limiter = new AuthRateLimiter({ now: () => now, cleanupIntervalMs: 0 });
    limiter.recordLoginFailure("alice", "10.0.0.1");
    limiter.consumeRegister("10.0.0.2");
    expect(limiter.size).toBe(3);

    // 过 15 分钟：login 与 login-ip 过期，register（1 小时）仍在窗口内。
    now += 15 * 60 * 1_000;
    expect(limiter.prune()).toBe(2);
    expect(limiter.size).toBe(1);

    // 再过 45 分钟：register 也过期。
    now += 45 * 60 * 1_000;
    expect(limiter.prune()).toBe(1);
    expect(limiter.size).toBe(0);
    limiter.close();
  });
});

describe("登录与注册限频（R9、技术设计第四节）", () => {
  it("第 11 次登录失败 429 AUTH_RATE_LIMITED（带 Retry-After 且不校验密码），窗口过后恢复", async () => {
    let now = 10_000_000;
    const users = new UserRepository(database);
    const findForAuthSpy = vi.spyOn(users, "findForAuthentication");
    const { server } = await createTestServer({ now: () => now, users });

    const loginName = `rl_login_${randomUUID().slice(0, 8)}`;
    const registerRes = await server.inject({
      method: "POST",
      url: "/v2/auth/register",
      payload: { loginName, displayName: "限频测试", password: "Password123!" },
    });
    expect(registerRes.statusCode).toBe(201);

    // 前 10 次错误密码都返回 401。
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      const res = await server.inject({
        method: "POST",
        url: "/v2/auth/login",
        payload: { loginName, password: "wrong-password" },
      });
      expect(res.statusCode, `第 ${String(attempt)} 次失败`).toBe(401);
      expect(res.json<{ error: { code: string } }>().error.code).toBe("LOGIN_CREDENTIALS_INVALID");
    }

    findForAuthSpy.mockClear();
    now += 30_000; // 过去 30 秒，剩余 870 秒。

    // 第 11 次即使给正确密码也直接 429，且不查库校验密码。
    const blocked = await server.inject({
      method: "POST",
      url: "/v2/auth/login",
      payload: { loginName, password: "Password123!" },
    });
    expect(blocked.statusCode).toBe(429);
    const blockedBody = blocked.json<{
      error: { code: string; details: { retryAfterSeconds: number } };
    }>();
    expect(blockedBody.error.code).toBe("AUTH_RATE_LIMITED");
    expect(blockedBody.error.details.retryAfterSeconds).toBe(870);
    expect(blocked.headers["retry-after"]).toBe("870");
    expect(findForAuthSpy).not.toHaveBeenCalled();

    // 窗口（15 分钟）过后自动恢复，正确密码可登录。
    now += 870_000;
    const recovered = await server.inject({
      method: "POST",
      url: "/v2/auth/login",
      payload: { loginName, password: "Password123!" },
    });
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json<AuthSessionDto>().user.loginName).toBe(loginName);
  });

  it("登录成功清掉该 login: 键的失败计数", async () => {
    const now = 20_000_000;
    const { server } = await createTestServer({ now: () => now });
    const loginName = `rl_clear_${randomUUID().slice(0, 8)}`;

    expect(
      (
        await server.inject({
          method: "POST",
          url: "/v2/auth/register",
          payload: { loginName, displayName: "清零测试", password: "Password123!" },
        })
      ).statusCode,
    ).toBe(201);

    // 失败 9 次后成功登录一次：计数清零。
    for (let i = 0; i < 9; i += 1) {
      expect(
        (
          await server.inject({
            method: "POST",
            url: "/v2/auth/login",
            payload: { loginName, password: "wrong-password" },
          })
        ).statusCode,
      ).toBe(401);
    }
    expect(
      (
        await server.inject({
          method: "POST",
          url: "/v2/auth/login",
          payload: { loginName, password: "Password123!" },
        })
      ).statusCode,
    ).toBe(200);

    // 清零后还可以再失败 10 次，第 11 次才 429。
    for (let i = 0; i < 10; i += 1) {
      expect(
        (
          await server.inject({
            method: "POST",
            url: "/v2/auth/login",
            payload: { loginName, password: "wrong-password" },
          })
        ).statusCode,
      ).toBe(401);
    }
    const blocked = await server.inject({
      method: "POST",
      url: "/v2/auth/login",
      payload: { loginName, password: "wrong-password" },
    });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json<{ error: { code: string } }>().error.code).toBe("AUTH_RATE_LIMITED");
  });

  it("同一地址跨多个登录名登录失败触发 login-ip 上限，另一地址不受影响", async () => {
    let now = 30_000_000;
    const { server } = await createTestServer({
      trustProxy: true,
      now: () => now,
      // 缩小同地址上限便于快速验证（默认 50 已在单元测试验证）。
      limits: {
        login: { maxAttempts: 10, windowMs: 15 * 60 * 1_000 },
        loginIp: { maxAttempts: 12, windowMs: 15 * 60 * 1_000 },
      },
    });

    // 同一来源 IP 分别对 3 个不同登录名各失败 4 次，累计 12 次（每个登录名都没到 10 次）。
    for (let accountIndex = 0; accountIndex < 3; accountIndex += 1) {
      const loginName = `rl_ip_${accountIndex}_${randomUUID().slice(0, 6)}`;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const res = await server.inject({
          method: "POST",
          url: "/v2/auth/login",
          headers: { "x-forwarded-for": "203.0.113.10" },
          payload: { loginName, password: "wrong-password" },
        });
        expect(res.statusCode).toBe(401);
      }
    }

    // 第 13 次换一个全新登录名，同地址被 login-ip 拦截 429。
    const blocked = await server.inject({
      method: "POST",
      url: "/v2/auth/login",
      headers: { "x-forwarded-for": "203.0.113.10" },
      payload: { loginName: `rl_ip_fresh_${randomUUID().slice(0, 6)}`, password: "wrong-password" },
    });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json<{ error: { code: string } }>().error.code).toBe("AUTH_RATE_LIMITED");
    expect(Number(blocked.headers["retry-after"])).toBe(900);

    // 另一个来源 IP 不受影响（正常走密码校验报 401）。
    const otherIp = await server.inject({
      method: "POST",
      url: "/v2/auth/login",
      headers: { "x-forwarded-for": "203.0.113.20" },
      payload: { loginName: `rl_ip_other_${randomUUID().slice(0, 6)}`, password: "wrong-password" },
    });
    expect(otherIp.statusCode).toBe(401);

    // 窗口过后原 IP 恢复。
    now += 15 * 60 * 1_000;
    const recovered = await server.inject({
      method: "POST",
      url: "/v2/auth/login",
      headers: { "x-forwarded-for": "203.0.113.10" },
      payload: { loginName: `rl_ip_after_${randomUUID().slice(0, 6)}`, password: "wrong-password" },
    });
    expect(recovered.statusCode).toBe(401);
  });

  it("注册按地址计数（成功与失败尝试都计），第 11 次 429，窗口过后恢复；trustProxy=false 时忽略 X-Forwarded-For", async () => {
    let now = 40_000_000;
    const { server } = await createTestServer({ trustProxy: true, now: () => now });
    const prefix = `rl_reg_${randomUUID().slice(0, 6)}`;

    // 10 次注册尝试：含成功 201 与重名 409，每次都计入同一地址。
    const first = await server.inject({
      method: "POST",
      url: "/v2/auth/register",
      headers: { "x-forwarded-for": "198.51.100.1" },
      payload: { loginName: `${prefix}_0`, displayName: "用户0", password: "Password123!" },
    });
    expect(first.statusCode).toBe(201);

    const duplicate = await server.inject({
      method: "POST",
      url: "/v2/auth/register",
      headers: { "x-forwarded-for": "198.51.100.1" },
      payload: { loginName: `${prefix}_0`, displayName: "重名", password: "Password123!" },
    });
    expect(duplicate.statusCode).toBe(409);

    for (let i = 2; i < 10; i += 1) {
      const res = await server.inject({
        method: "POST",
        url: "/v2/auth/register",
        headers: { "x-forwarded-for": "198.51.100.1" },
        payload: { loginName: `${prefix}_${String(i)}`, displayName: `用户${String(i)}`, password: "Password123!" },
      });
      expect(res.statusCode).toBe(201);
    }

    // 第 11 次被限频 429。
    const blocked = await server.inject({
      method: "POST",
      url: "/v2/auth/register",
      headers: { "x-forwarded-for": "198.51.100.1" },
      payload: { loginName: `${prefix}_10`, displayName: "用户10", password: "Password123!" },
    });
    expect(blocked.statusCode).toBe(429);
    const blockedBody = blocked.json<{
      error: { code: string; details: { retryAfterSeconds: number } };
    }>();
    expect(blockedBody.error.code).toBe("AUTH_RATE_LIMITED");
    expect(blockedBody.error.details.retryAfterSeconds).toBe(3_600);
    expect(blocked.headers["retry-after"]).toBe("3600");

    // 另一地址仍可注册。
    const otherIp = await server.inject({
      method: "POST",
      url: "/v2/auth/register",
      headers: { "x-forwarded-for": "198.51.100.2" },
      payload: { loginName: `${prefix}_other`, displayName: "另一地址", password: "Password123!" },
    });
    expect(otherIp.statusCode).toBe(201);

    // 1 小时窗口过后恢复。
    now += 60 * 60 * 1_000;
    const recovered = await server.inject({
      method: "POST",
      url: "/v2/auth/register",
      headers: { "x-forwarded-for": "198.51.100.1" },
      payload: { loginName: `${prefix}_recovered`, displayName: "恢复后", password: "Password123!" },
    });
    expect(recovered.statusCode).toBe(201);

    // 默认 trustProxy=false 时伪造 X-Forwarded-For 无法绕过同地址计数。
    const { server: noProxyServer } = await createTestServer({
      trustProxy: false,
      limits: { register: { maxAttempts: 2, windowMs: 60_000 } },
    });
    const npPrefix = `rl_np_${randomUUID().slice(0, 6)}`;
    expect(
      (
        await noProxyServer.inject({
          method: "POST",
          url: "/v2/auth/register",
          headers: { "x-forwarded-for": "198.51.100.11" },
          payload: { loginName: `${npPrefix}_1`, displayName: "一", password: "Password123!" },
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await noProxyServer.inject({
          method: "POST",
          url: "/v2/auth/register",
          headers: { "x-forwarded-for": "198.51.100.12" },
          payload: { loginName: `${npPrefix}_2`, displayName: "二", password: "Password123!" },
        })
      ).statusCode,
    ).toBe(201);
    const spoofed = await noProxyServer.inject({
      method: "POST",
      url: "/v2/auth/register",
      headers: { "x-forwarded-for": "198.51.100.13" },
      payload: { loginName: `${npPrefix}_3`, displayName: "三", password: "Password123!" },
    });
    expect(spoofed.statusCode).toBe(429);
  });

  it("信任 1 跳（含 trustProxy=true）时伪造的最左端地址不改变计数用的地址；多层代理按配置的跳数取值", async () => {
    for (const trustProxy of [1, true] as const) {
      const { server } = await createTestServer({
        trustProxy,
        limits: { register: { maxAttempts: 2, windowMs: 60_000 } },
      });
      const prefix = `rl_hop1_${randomUUID().slice(0, 6)}`;

      // 客户端每次伪造不同的最左端地址，但最近 1 跳代理追加的真实来源地址都是 203.0.113.50。
      expect(
        (
          await server.inject({
            method: "POST",
            url: "/v2/auth/register",
            headers: { "x-forwarded-for": "198.51.100.1, 203.0.113.50" },
            payload: { loginName: `${prefix}_1`, displayName: "一", password: "Password123!" },
          })
        ).statusCode,
      ).toBe(201);
      expect(
        (
          await server.inject({
            method: "POST",
            url: "/v2/auth/register",
            headers: { "x-forwarded-for": "198.51.100.2, 203.0.113.50" },
            payload: { loginName: `${prefix}_2`, displayName: "二", password: "Password123!" },
          })
        ).statusCode,
      ).toBe(201);

      // 第 3 次继续换伪造地址仍计入 203.0.113.50，触发 429。
      const blocked = await server.inject({
        method: "POST",
        url: "/v2/auth/register",
        headers: { "x-forwarded-for": "198.51.100.3, 203.0.113.50" },
        payload: { loginName: `${prefix}_3`, displayName: "三", password: "Password123!" },
      });
      expect(blocked.statusCode).toBe(429);
      expect(blocked.json<{ error: { code: string } }>().error.code).toBe("AUTH_RATE_LIMITED");

      // 真实来源地址换为 203.0.113.51 不受影响。
      expect(
        (
          await server.inject({
            method: "POST",
            url: "/v2/auth/register",
            headers: { "x-forwarded-for": "198.51.100.3, 203.0.113.51" },
            payload: { loginName: `${prefix}_other`, displayName: "他", password: "Password123!" },
          })
        ).statusCode,
      ).toBe(201);
    }

    // 两层代理（trustProxy=2）：从右数第 2 跳作为客户端地址，伪造最左端同样无法绕过。
    const { server: twoHopServer } = await createTestServer({
      trustProxy: 2,
      limits: { register: { maxAttempts: 2, windowMs: 60_000 } },
    });
    const hop2Prefix = `rl_hop2_${randomUUID().slice(0, 6)}`;
    expect(
      (
        await twoHopServer.inject({
          method: "POST",
          url: "/v2/auth/register",
          headers: { "x-forwarded-for": "198.51.100.1, 203.0.113.60, 10.0.0.1" },
          payload: { loginName: `${hop2Prefix}_1`, displayName: "一", password: "Password123!" },
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await twoHopServer.inject({
          method: "POST",
          url: "/v2/auth/register",
          headers: { "x-forwarded-for": "198.51.100.2, 203.0.113.60, 10.0.0.2" },
          payload: { loginName: `${hop2Prefix}_2`, displayName: "二", password: "Password123!" },
        })
      ).statusCode,
    ).toBe(201);
    const hop2Blocked = await twoHopServer.inject({
      method: "POST",
      url: "/v2/auth/register",
      headers: { "x-forwarded-for": "198.51.100.3, 203.0.113.60, 10.0.0.3" },
      payload: { loginName: `${hop2Prefix}_3`, displayName: "三", password: "Password123!" },
    });
    expect(hop2Blocked.statusCode).toBe(429);
  });
});

describe("改密码与令牌版本（R10、技术设计 T6 / 第五节）", () => {
  it("错当前密码返回 400 PASSWORD_INCORRECT 并计入 login:{loginName}:{ip} 限频", async () => {
    let now = 50_000_000;
    const { server } = await createTestServer({ now: () => now });
    const loginName = `pwd_rl_${randomUUID().slice(0, 8)}`;

    const registered = await server.inject({
      method: "POST",
      url: "/v2/auth/register",
      payload: { loginName, displayName: "改密限频", password: "OldPassword1!" },
    });
    expect(registered.statusCode).toBe(201);
    const session = registered.json<AuthSessionDto>();
    const headers = { authorization: `Bearer ${session.accessToken}` };

    // 改密码错 6 次 + 登录错 4 次 = 10 次，共用 login:{loginName}:{ip} 桶。
    for (let i = 0; i < 6; i += 1) {
      const res = await server.inject({
        method: "POST",
        url: "/v2/auth/password",
        headers,
        payload: { currentPassword: "wrong-current", newPassword: "NewPassword1!" },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json<{ error: { code: string } }>().error.code).toBe("PASSWORD_INCORRECT");
    }
    for (let i = 0; i < 4; i += 1) {
      const res = await server.inject({
        method: "POST",
        url: "/v2/auth/login",
        payload: { loginName, password: "wrong-password" },
      });
      expect(res.statusCode).toBe(401);
    }

    // 第 11 次改密码（即使当前密码正确）与登录都被 429 拒绝。
    const blockedPwd = await server.inject({
      method: "POST",
      url: "/v2/auth/password",
      headers,
      payload: { currentPassword: "OldPassword1!", newPassword: "NewPassword1!" },
    });
    expect(blockedPwd.statusCode).toBe(429);
    expect(blockedPwd.json<{ error: { code: string } }>().error.code).toBe("AUTH_RATE_LIMITED");
    expect(Number(blockedPwd.headers["retry-after"])).toBeGreaterThan(0);

    const blockedLogin = await server.inject({
      method: "POST",
      url: "/v2/auth/login",
      payload: { loginName, password: "OldPassword1!" },
    });
    expect(blockedLogin.statusCode).toBe(429);

    // 窗口过后恢复。
    now += 15 * 60 * 1_000;
    const recoveredPwd = await server.inject({
      method: "POST",
      url: "/v2/auth/password",
      headers,
      payload: { currentPassword: "OldPassword1!", newPassword: "NewPassword1!" },
    });
    expect(recoveredPwd.statusCode).toBe(200);
  });

  it("改密码成功回新会话：旧令牌（含 refresh）401，新令牌及续期可用，重启冷缓存查库同样生效", async () => {
    const { server } = await createTestServer();
    const loginName = `pwd_ok_${randomUUID().slice(0, 8)}`;

    const registered = await server.inject({
      method: "POST",
      url: "/v2/auth/register",
      payload: { loginName, displayName: "改密用户", password: "OldPassword1!" },
    });
    expect(registered.statusCode).toBe(201);
    const oldSession = registered.json<AuthSessionDto>();
    // CurrentUserDto 不暴露 tokenVersion 字段。
    expect("tokenVersion" in oldSession.user).toBe(false);

    // 另一台设备也登录拿到第二个旧令牌。
    const secondDevice = await server.inject({
      method: "POST",
      url: "/v2/auth/login",
      payload: { loginName, password: "OldPassword1!" },
    });
    expect(secondDevice.statusCode).toBe(200);
    const otherOldToken = secondDevice.json<AuthSessionDto>().accessToken;

    // 改密码。
    const changed = await server.inject({
      method: "POST",
      url: "/v2/auth/password",
      headers: { authorization: `Bearer ${oldSession.accessToken}` },
      payload: { currentPassword: "OldPassword1!", newPassword: "BrandNewPassword1!" },
    });
    expect(changed.statusCode).toBe(200);
    const newSession = changed.json<AuthSessionDto>();
    expect(newSession.user).toEqual(oldSession.user);
    expect("tokenVersion" in newSession.user).toBe(false);

    // 旧令牌（本机旧的与其它设备的）调普通接口与 /v2/auth/refresh 都返回 401 AUTH_INVALID。
    for (const staleToken of [oldSession.accessToken, otherOldToken]) {
      const staleMe = await server.inject({
        method: "GET",
        url: "/v2/auth/me",
        headers: { authorization: `Bearer ${staleToken}` },
      });
      expect(staleMe.statusCode).toBe(401);
      expect(staleMe.json<{ error: { code: string; message: string } }>().error).toMatchObject({
        code: "AUTH_INVALID",
        message: "Your sign-in is invalid or has expired",
      });

      const staleRefresh = await server.inject({
        method: "POST",
        url: "/v2/auth/refresh",
        headers: { authorization: `Bearer ${staleToken}` },
      });
      expect(staleRefresh.statusCode).toBe(401);
      expect(staleRefresh.json<{ error: { code: string } }>().error.code).toBe("AUTH_INVALID");
    }

    // 新令牌可用，且经 /v2/auth/refresh 换出的续期令牌同样带上新版本、可继续使用。
    const meWithNew = await server.inject({
      method: "GET",
      url: "/v2/auth/me",
      headers: { authorization: `Bearer ${newSession.accessToken}` },
    });
    expect(meWithNew.statusCode).toBe(200);
    expect(meWithNew.json<CurrentUserDto>().id).toBe(oldSession.user.id);

    const refreshed = await server.inject({
      method: "POST",
      url: "/v2/auth/refresh",
      headers: { authorization: `Bearer ${newSession.accessToken}` },
    });
    expect(refreshed.statusCode).toBe(200);
    const refreshedSession = refreshed.json<AuthSessionDto>();
    const meWithRefreshed = await server.inject({
      method: "GET",
      url: "/v2/auth/me",
      headers: { authorization: `Bearer ${refreshedSession.accessToken}` },
    });
    expect(meWithRefreshed.statusCode).toBe(200);

    // 旧密码已不能登录，新密码可以登录。
    expect(
      (
        await server.inject({
          method: "POST",
          url: "/v2/auth/login",
          payload: { loginName, password: "OldPassword1!" },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await server.inject({
          method: "POST",
          url: "/v2/auth/login",
          payload: { loginName, password: "BrandNewPassword1!" },
        })
      ).statusCode,
    ).toBe(200);

    // 模拟重启（全新 server + 空内存缓存）：缓存未命中时按主键查 users 表，旧令牌仍 401，新令牌仍 200。
    const { server: freshServer } = await createTestServer();
    expect(
      (
        await freshServer.inject({
          method: "GET",
          url: "/v2/auth/me",
          headers: { authorization: `Bearer ${oldSession.accessToken}` },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await freshServer.inject({
          method: "GET",
          url: "/v2/auth/me",
          headers: { authorization: `Bearer ${newSession.accessToken}` },
        })
      ).statusCode,
    ).toBe(200);
  });

  it("不带 tv 的旧令牌在 token_version 为 0 时仍可用，改密码后失效；健康检查声明 account_security_v1", async () => {
    const { server } = await createTestServer();
    const loginName = `pwd_legacy_${randomUUID().slice(0, 8)}`;

    const registered = await server.inject({
      method: "POST",
      url: "/v2/auth/register",
      payload: { loginName, displayName: "旧令牌用户", password: "OldPassword1!" },
    });
    expect(registered.statusCode).toBe(201);
    const { user } = registered.json<AuthSessionDto>();

    // 手工签发一张不带 tv 字段的旧版 JWT。
    const legacyToken = server.jwt.sign({ sub: user.id, loginName: user.loginName });

    const meRes = await server.inject({
      method: "GET",
      url: "/v2/auth/me",
      headers: { authorization: `Bearer ${legacyToken}` },
    });
    expect(meRes.statusCode).toBe(200);

    const refreshRes = await server.inject({
      method: "POST",
      url: "/v2/auth/refresh",
      headers: { authorization: `Bearer ${legacyToken}` },
    });
    expect(refreshRes.statusCode).toBe(200);

    // 改密码后版本升为 1，不带 tv 的旧令牌随之 401。
    const changed = await server.inject({
      method: "POST",
      url: "/v2/auth/password",
      headers: { authorization: `Bearer ${legacyToken}` },
      payload: { currentPassword: "OldPassword1!", newPassword: "NewPassword1!" },
    });
    expect(changed.statusCode).toBe(200);

    const staleLegacy = await server.inject({
      method: "GET",
      url: "/v2/auth/me",
      headers: { authorization: `Bearer ${legacyToken}` },
    });
    expect(staleLegacy.statusCode).toBe(401);
    expect(staleLegacy.json<{ error: { code: string } }>().error.code).toBe("AUTH_INVALID");

    // 健康检查包含 account_security_v1。
    const health = await server.inject({ method: "GET", url: "/v2/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json<{ features?: string[] }>().features).toContain("account_security_v1");
  });

  it("改密码后旧令牌建立的 /v2/events 长连接立刻关闭，新令牌及其他用户的连接不受影响", async () => {
    const { server, events } = await createTestServer();
    await server.listen({ host: "127.0.0.1", port: 0 });
    const baseUrl = `http://127.0.0.1:${String((server.server.address() as AddressInfo).port)}`;

    const userARes = await server.inject({
      method: "POST",
      url: "/v2/auth/register",
      payload: { loginName: `sse_a_${randomUUID().slice(0, 8)}`, displayName: "事件用户A", password: "OldPassword1!" },
    });
    expect(userARes.statusCode).toBe(201);
    const sessionA0 = userARes.json<AuthSessionDto>();

    const userBRes = await server.inject({
      method: "POST",
      url: "/v2/auth/register",
      payload: { loginName: `sse_b_${randomUUID().slice(0, 8)}`, displayName: "事件用户B", password: "OldPassword1!" },
    });
    expect(userBRes.statusCode).toBe(201);
    const sessionB = userBRes.json<AuthSessionDto>();

    const decoder = new TextDecoder();
    const openStream = async (token: string) => {
      const controller = new AbortController();
      const response = await fetch(`${baseUrl}/v2/events`, {
        headers: { authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const ready = await reader.read();
      expect(ready.done).toBe(false);
      expect(decoder.decode(ready.value)).toContain("event: ready");
      return { reader, close: () => controller.abort() };
    };

    const oldStreamA = await openStream(sessionA0.accessToken);
    const streamB = await openStream(sessionB.accessToken);
    let newStreamA: Awaited<ReturnType<typeof openStream>> | null = null;
    try {
      // 用户 A 改密码：版本从 0 升至 1，旧令牌打开的 SSE 连接立刻结束。
      const changed = await server.inject({
        method: "POST",
        url: "/v2/auth/password",
        headers: { authorization: `Bearer ${sessionA0.accessToken}` },
        payload: { currentPassword: "OldPassword1!", newPassword: "NewPassword1!" },
      });
      expect(changed.statusCode).toBe(200);
      const sessionA1 = changed.json<AuthSessionDto>();

      await expect(oldStreamA.reader.read()).resolves.toMatchObject({ done: true });

      // 新令牌建立的事件流与用户 B 原有事件流均正常接收后续事件。
      newStreamA = await openStream(sessionA1.accessToken);
      const projectId = randomUUID();
      events.publish({ type: "project.invitations_changed", projectId, userId: sessionA1.user.id });
      events.publish({ type: "project.invitations_changed", projectId, userId: sessionB.user.id });

      const nextA = await newStreamA.reader.read();
      expect(nextA.done).toBe(false);
      expect(decoder.decode(nextA.value)).toContain(projectId);

      const nextB = await streamB.reader.read();
      expect(nextB.done).toBe(false);
      expect(decoder.decode(nextB.value)).toContain(projectId);
    } finally {
      oldStreamA.close();
      newStreamA?.close();
      streamB.close();
    }
  });

  it("/v2/auth/refresh 与改密码并发时，查库拿到的 tokenVersion 与令牌不一致返回 401 AUTH_INVALID", async () => {
    const users = new UserRepository(database);
    const { server } = await createTestServer({ users });
    const loginName = `refresh_race_${randomUUID().slice(0, 8)}`;

    const registered = await server.inject({
      method: "POST",
      url: "/v2/auth/register",
      payload: { loginName, displayName: "续期并发测试", password: "OldPassword1!" },
    });
    expect(registered.statusCode).toBe(201);
    const session = registered.json<AuthSessionDto>();

    // 模拟 onRequest 校验通过（当时 tv=0）之后、refresh 查库之前并发完成了改密码（库里版本已升为 1）。
    const originalFind = users.findWithTokenVersionById.bind(users);
    vi.spyOn(users, "findWithTokenVersionById").mockImplementationOnce(async (userId) => {
      await database.query("UPDATE users SET token_version = token_version + 1 WHERE id = $1", [userId]);
      return originalFind(userId);
    });

    const raced = await server.inject({
      method: "POST",
      url: "/v2/auth/refresh",
      headers: { authorization: `Bearer ${session.accessToken}` },
    });
    expect(raced.statusCode).toBe(401);
    expect(raced.json<{ error: { code: string } }>().error.code).toBe("AUTH_INVALID");

    // 不带 tv 的旧令牌（按 0 处理）同样在版本不一致时被 401 拒绝。
    const legacyToken = server.jwt.sign({ sub: session.user.id, loginName: session.user.loginName });
    const racedLegacy = await server.inject({
      method: "POST",
      url: "/v2/auth/refresh",
      headers: { authorization: `Bearer ${legacyToken}` },
    });
    expect(racedLegacy.statusCode).toBe(401);
    expect(racedLegacy.json<{ error: { code: string } }>().error.code).toBe("AUTH_INVALID");
  });
});

function testConfig(trustProxy: boolean | number): RequirementsServiceConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    databaseUrl: "postgresql://unused",
    databasePoolMax: 4,
    databaseConnectionTimeoutMs: 1_000,
    authSecret: "account-security-test-secret-at-least-thirty-two-characters",
    authTtlSeconds: 3_600,
    authIssuer: "suduo-requirements-service",
    authAudience: "suduo-local-bff",
    attachmentRoot: "/tmp/suduo-account-security-test-unused",
    maxAttachmentBytes: 1_024,
    maxAttachmentsPerRequirement: 100,
    allowedAttachmentExtensions: new Set([".txt"]),
    runMigrations: false,
    logger: false,
    trustProxy,
  };
}

function quotedIdentifier(value: string): string {
  if (!/^[a-z][a-z0-9_]{0,62}$/u.test(value)) throw new Error("临时 PostgreSQL 数据库名无效");
  return `"${value}"`;
}
