import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRuntime, ApproveResult, RuntimeEventDraft, StartThreadResult, StartTurnResult } from "@suduo/client-contracts";
import { RemoteEventsHub } from "../src/application/remote-events-hub.js";
import { RequirementsV2Service } from "../src/application/requirements-v2-service.js";
import { RequirementsCredentialStore } from "../src/infrastructure/requirements-v2/credential-store.js";
import { RequirementsRemoteClient } from "../src/infrastructure/requirements-v2/remote-client.js";
import { RequirementsSettingsStore } from "../src/infrastructure/requirements-v2/settings-store.js";
import { createMinimalHttpContext } from "./helpers/minimal-http-context.js";

/**
 * 项目邀请与公网开放基本防护（P4 本机服务）：
 * - 站内邀请与邀请链接 11 个转发端点的路径、方法、状态码（200 / 201 / 204）与正文原样交回；
 * - `/api/v2/users` 查询串 `q` / `cursor` / `limit` 透传，无参数时行为不变；
 * - `/api/v2/auth/password` 校验失败 400、成功保存新凭据并走登录同款重连路径、远端错误与 429 details 透传；
 * - 四个新错误码中英文案与 `project.invitations_changed` 上游事件转发。
 */

const BASE_URL = "https://requirements.test";
const PROJECT = "11111111-1111-4111-8111-111111111111";
const INVITATION = "22222222-2222-4222-8222-222222222222";
const ME = "33333333-3333-4333-8333-333333333333";
const LIN = "44444444-4444-4444-8444-444444444444";
const INVITE_CODE = "k3Jx8aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789ab";
const WRITE_HEADERS = { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787" };

const temporaryPaths: string[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const path of temporaryPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

class IdleRuntime implements AgentRuntime {
  readonly runtimeId = "codex-local";
  readonly runtimeKind = "codex";
  async startThread(): Promise<StartThreadResult> {
    throw new Error("unused");
  }
  async startTurn(): Promise<StartTurnResult> {
    throw new Error("unused");
  }
  async approve(): Promise<ApproveResult> {
    return { acknowledged: true };
  }
  async interrupt(): Promise<void> {}
  async *subscribe(): AsyncIterable<RuntimeEventDraft> {
    yield* [];
  }
}

interface RecordedRequest {
  method: string;
  pathname: string;
  search: string;
  body: unknown;
  contentType: string | null;
  authorization: string | null;
}

const json = (status: number, payload: unknown) =>
  new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });

function setup(
  handler?: (request: RecordedRequest) => Response | Promise<Response>,
) {
  const directory = mkdtempSync(join(tmpdir(), "suduo-invitations-routes-"));
  temporaryPaths.push(directory);
  const settings = new RequirementsSettingsStore(directory, BASE_URL);
  const credentials = new RequirementsCredentialStore(directory);
  credentials.save({
    baseUrl: BASE_URL,
    accessToken: "token-old",
    expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
    user: { id: ME, displayName: "阿明", loginName: "aming", createdAt: "2026-09-01T00:00:00.000Z" },
  });
  const requests: RecordedRequest[] = [];
  const onRemoteConnectionChanged = vi.fn();
  const remote = new RequirementsRemoteClient(settings, credentials, async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const headers = new Headers(init?.headers);
    const recorded: RecordedRequest = {
      method: init?.method ?? "GET",
      pathname: url.pathname,
      search: url.search,
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
      contentType: headers.get("content-type"),
      authorization: headers.get("authorization"),
    };
    requests.push(recorded);
    if (handler !== undefined) return handler(recorded);
    return json(404, { error: { code: "NOT_FOUND", message: "unhandled", requestId: "r" } });
  });
  const service = new RequirementsV2Service(
    settings,
    credentials,
    remote,
    null as never,
    null as never,
    null as never,
    null as never,
    null as never,
    null,
    onRemoteConnectionChanged,
  );
  const context = createMinimalHttpContext(new IdleRuntime(), {
    requirementsV2: service,
    invitationsRemote: remote,
  });
  closers.push(() => context.close());
  return { context, requests, credentials, onRemoteConnectionChanged, remote };
}

describe("项目邀请与邀请链接转发（/api/v2）", () => {
  it("站内邀请 6 个端点一比一转发：路径、方法、状态码（200 / 201 / 204）与正文原样交回", async () => {
    const sampleInvitation = {
      id: INVITATION,
      projectId: PROJECT,
      invitee: { id: LIN, displayName: "小林", loginName: "lin" },
      role: "member",
      invitedBy: { id: ME, displayName: "阿明" },
      status: "pending",
      createdAt: "2026-12-14T00:00:00.000Z",
      updatedAt: "2026-12-14T00:00:00.000Z",
    };
    const sampleMember = {
      userId: LIN,
      loginName: "lin",
      displayName: "小林",
      role: "member",
      addedBy: { id: ME, displayName: "阿明" },
      addedAt: "2026-12-14T00:00:00.000Z",
      updatedAt: "2026-12-14T00:00:00.000Z",
    };
    const { context, requests } = setup((req) => {
      if (req.method === "GET" && req.pathname === `/v2/projects/${PROJECT}/invitations`) {
        return json(200, { items: [sampleInvitation] });
      }
      if (req.method === "POST" && req.pathname === `/v2/projects/${PROJECT}/invitations`) {
        const body = req.body as { userId: string; role: string };
        if (body.userId === ME) return json(200, { alreadyMember: true, member: sampleMember });
        return json(201, { alreadyMember: false, invitation: { ...sampleInvitation, role: body.role } });
      }
      if (req.method === "DELETE" && req.pathname === `/v2/projects/${PROJECT}/invitations/${INVITATION}`) {
        return new Response(null, { status: 204 });
      }
      if (req.method === "GET" && req.pathname === "/v2/me/invitations") {
        return json(200, {
          items: [{ id: INVITATION, project: { id: PROJECT, name: "商城" }, role: "member", invitedBy: { id: ME, displayName: "阿明" }, createdAt: "2026-12-14T00:00:00.000Z" }],
        });
      }
      if (req.method === "POST" && req.pathname === `/v2/me/invitations/${INVITATION}/accept`) {
        return json(200, { member: sampleMember });
      }
      if (req.method === "POST" && req.pathname === `/v2/me/invitations/${INVITATION}/decline`) {
        return new Response(null, { status: 204 });
      }
      return json(404, { error: { code: "NOT_FOUND", message: "nope", requestId: "r" } });
    });

    const listed = await context.server.inject({ method: "GET", url: `/api/v2/projects/${PROJECT}/invitations` });
    expect(listed.statusCode).toBe(200);
    expect(listed.headers["cache-control"]).toBe("no-store");
    expect(listed.json()).toEqual({ items: [sampleInvitation] });

    const created = await context.server.inject({
      method: "POST",
      url: `/api/v2/projects/${PROJECT}/invitations`,
      headers: WRITE_HEADERS,
      payload: { userId: LIN, role: "admin" },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ alreadyMember: false, invitation: { role: "admin" } });

    const already = await context.server.inject({
      method: "POST",
      url: `/api/v2/projects/${PROJECT}/invitations`,
      headers: WRITE_HEADERS,
      payload: { userId: ME, role: "member" },
    });
    expect(already.statusCode).toBe(200);
    expect(already.json()).toEqual({ alreadyMember: true, member: sampleMember });

    const revoked = await context.server.inject({
      method: "DELETE",
      url: `/api/v2/projects/${PROJECT}/invitations/${INVITATION}`,
      headers: WRITE_HEADERS,
    });
    expect(revoked.statusCode).toBe(204);
    expect(revoked.body).toBe("");

    const mine = await context.server.inject({ method: "GET", url: "/api/v2/me/invitations" });
    expect(mine.statusCode).toBe(200);
    expect(mine.json<{ items: Array<{ id: string }> }>().items[0]?.id).toBe(INVITATION);

    const accepted = await context.server.inject({
      method: "POST",
      url: `/api/v2/me/invitations/${INVITATION}/accept`,
      headers: WRITE_HEADERS,
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toEqual({ member: sampleMember });

    const declined = await context.server.inject({
      method: "POST",
      url: `/api/v2/me/invitations/${INVITATION}/decline`,
      headers: WRITE_HEADERS,
    });
    expect(declined.statusCode).toBe(204);
    expect(declined.body).toBe("");

    expect(requests.map((r) => [r.method, r.pathname, r.authorization])).toEqual([
      ["GET", `/v2/projects/${PROJECT}/invitations`, "Bearer token-old"],
      ["POST", `/v2/projects/${PROJECT}/invitations`, "Bearer token-old"],
      ["POST", `/v2/projects/${PROJECT}/invitations`, "Bearer token-old"],
      ["DELETE", `/v2/projects/${PROJECT}/invitations/${INVITATION}`, "Bearer token-old"],
      ["GET", "/v2/me/invitations", "Bearer token-old"],
      ["POST", `/v2/me/invitations/${INVITATION}/accept`, "Bearer token-old"],
      ["POST", `/v2/me/invitations/${INVITATION}/decline`, "Bearer token-old"],
    ]);
    // accept / decline 是无请求体 POST：不发 body 与 Content-Type。
    expect(requests[5]?.body).toBeUndefined();
    expect(requests[5]?.contentType).toBeNull();
    expect(requests[6]?.body).toBeUndefined();
    expect(requests[6]?.contentType).toBeNull();
  });

  it("邀请链接 5 个端点一比一转发：查看（含 null）、生成 201、作废 204、预览 200、加入 200", async () => {
    const linkDto = {
      id: "55555555-5555-4555-8555-555555555555",
      projectId: PROJECT,
      code: INVITE_CODE,
      createdBy: { id: ME, displayName: "阿明" },
      createdAt: "2026-12-14T00:00:00.000Z",
      joinedCount: 2,
    };
    const previewDto = {
      project: { id: PROJECT, name: "商城" },
      invitedBy: { id: ME, displayName: "阿明" },
      alreadyMember: false,
    };
    const joinResponse = {
      joined: true,
      member: {
        userId: LIN,
        loginName: "lin",
        displayName: "小林",
        role: "member",
        addedBy: { id: ME, displayName: "阿明" },
        addedAt: "2026-12-14T00:00:00.000Z",
        updatedAt: "2026-12-14T00:00:00.000Z",
      },
    };
    let hasLink = false;
    const { context, requests } = setup((req) => {
      if (req.method === "GET" && req.pathname === `/v2/projects/${PROJECT}/invite-link`) {
        return json(200, { link: hasLink ? linkDto : null });
      }
      if (req.method === "POST" && req.pathname === `/v2/projects/${PROJECT}/invite-link`) {
        hasLink = true;
        return json(201, linkDto);
      }
      if (req.method === "DELETE" && req.pathname === `/v2/projects/${PROJECT}/invite-link`) {
        hasLink = false;
        return new Response(null, { status: 204 });
      }
      if (req.method === "GET" && req.pathname === `/v2/invite-links/${INVITE_CODE}`) {
        return json(200, previewDto);
      }
      if (req.method === "POST" && req.pathname === `/v2/invite-links/${INVITE_CODE}/join`) {
        return json(200, joinResponse);
      }
      return json(404, { error: { code: "NOT_FOUND", message: "nope", requestId: "r" } });
    });

    const empty = await context.server.inject({ method: "GET", url: `/api/v2/projects/${PROJECT}/invite-link` });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ link: null });

    const created = await context.server.inject({
      method: "POST",
      url: `/api/v2/projects/${PROJECT}/invite-link`,
      headers: WRITE_HEADERS,
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toEqual(linkDto);

    const active = await context.server.inject({ method: "GET", url: `/api/v2/projects/${PROJECT}/invite-link` });
    expect(active.statusCode).toBe(200);
    expect(active.json()).toEqual({ link: linkDto });

    const preview = await context.server.inject({ method: "GET", url: `/api/v2/invite-links/${INVITE_CODE}` });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toEqual(previewDto);

    const joined = await context.server.inject({
      method: "POST",
      url: `/api/v2/invite-links/${INVITE_CODE}/join`,
      headers: WRITE_HEADERS,
    });
    expect(joined.statusCode).toBe(200);
    expect(joined.json()).toEqual(joinResponse);

    const revoked = await context.server.inject({
      method: "DELETE",
      url: `/api/v2/projects/${PROJECT}/invite-link`,
      headers: WRITE_HEADERS,
    });
    expect(revoked.statusCode).toBe(204);
    expect(revoked.body).toBe("");

    expect(requests.map((r) => [r.method, r.pathname])).toEqual([
      ["GET", `/v2/projects/${PROJECT}/invite-link`],
      ["POST", `/v2/projects/${PROJECT}/invite-link`],
      ["GET", `/v2/projects/${PROJECT}/invite-link`],
      ["GET", `/v2/invite-links/${INVITE_CODE}`],
      ["POST", `/v2/invite-links/${INVITE_CODE}/join`],
      ["DELETE", `/v2/projects/${PROJECT}/invite-link`],
    ]);
    // 生成链接与通过链接加入无请求体：不带 body 与 Content-Type。
    expect(requests[1]?.body).toBeUndefined();
    expect(requests[1]?.contentType).toBeNull();
    expect(requests[4]?.body).toBeUndefined();
    expect(requests[4]?.contentType).toBeNull();
  });

  it("非对象请求体在转发前 400 拒绝，不发往云端", async () => {
    const { context, requests } = setup();
    const response = await context.server.inject({
      method: "POST",
      url: `/api/v2/projects/${PROJECT}/invitations`,
      headers: { ...WRITE_HEADERS, "content-type": "application/json" },
      payload: JSON.stringify(["not-an-object"]),
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
    expect(requests).toEqual([]);
  });

  it("邀请与链接失效的 404 错误码按请求语言返回本机文案", async () => {
    const { context } = setup((req) => {
      if (req.pathname.startsWith("/v2/me/invitations/")) {
        return json(404, { error: { code: "INVITATION_INVALID", message: "remote raw", requestId: "r" } });
      }
      return json(404, { error: { code: "INVITE_LINK_INVALID", message: "remote raw", requestId: "r" } });
    });

    const invZh = await context.server.inject({
      method: "POST",
      url: `/api/v2/me/invitations/${INVITATION}/accept`,
      headers: WRITE_HEADERS,
    });
    expect(invZh.statusCode).toBe(404);
    expect(invZh.json()).toMatchObject({
      error: { code: "INVITATION_INVALID", message: "邀请已失效，请向项目管理员要新的" },
    });

    const linkZh = await context.server.inject({
      method: "GET",
      url: `/api/v2/invite-links/${INVITE_CODE}`,
    });
    expect(linkZh.statusCode).toBe(404);
    expect(linkZh.json()).toMatchObject({
      error: { code: "INVITE_LINK_INVALID", message: "这个邀请链接已失效，请向项目管理员要新的" },
    });

    const invEn = await context.server.inject({
      method: "POST",
      url: `/api/v2/me/invitations/${INVITATION}/accept`,
      headers: { ...WRITE_HEADERS, "x-suduo-locale": "en" },
    });
    expect(invEn.statusCode).toBe(404);
    expect(invEn.json()).toMatchObject({
      error: { code: "INVITATION_INVALID", message: "This invitation is no longer valid. Ask a project admin for a new one" },
    });

    const linkEn = await context.server.inject({
      method: "GET",
      url: `/api/v2/invite-links/${INVITE_CODE}`,
      headers: { "x-suduo-locale": "en" },
    });
    expect(linkEn.statusCode).toBe(404);
    expect(linkEn.json()).toMatchObject({
      error: { code: "INVITE_LINK_INVALID", message: "This invite link is no longer valid. Ask a project admin for a new one" },
    });
  });
});

describe("全站用户查询透传（GET /api/v2/users）", () => {
  it("无参数时不带查询串（旧行为不变）；带 q / cursor / limit 原样透传给云端", async () => {
    const { context, requests } = setup((req) => {
      if (req.search === "") {
        return json(200, { items: [{ id: ME, displayName: "阿明", loginName: "aming" }] });
      }
      return json(200, {
        items: [{ id: LIN, displayName: "小林", loginName: "lin" }],
        nextCursor: "next-cursor-2",
      });
    });

    const all = await context.server.inject({ method: "GET", url: "/api/v2/users" });
    expect(all.statusCode).toBe(200);
    expect(all.json()).toEqual({ items: [{ id: ME, displayName: "阿明", loginName: "aming" }] });
    expect(requests[0]).toMatchObject({ method: "GET", pathname: "/v2/users", search: "" });

    const searched = await context.server.inject({
      method: "GET",
      url: "/api/v2/users?q=lin&cursor=cur-1&limit=20",
    });
    expect(searched.statusCode).toBe(200);
    expect(searched.json()).toEqual({
      items: [{ id: LIN, displayName: "小林", loginName: "lin" }],
      nextCursor: "next-cursor-2",
    });
    const forwardedParams = new URLSearchParams(requests[1]?.search ?? "");
    expect(forwardedParams.get("q")).toBe("lin");
    expect(forwardedParams.get("cursor")).toBe("cur-1");
    expect(forwardedParams.get("limit")).toBe("20");
  });

  it("非法查询参数或越界 limit 回 400，不发往云端", async () => {
    const { context, requests } = setup();
    const badLimit = await context.server.inject({ method: "GET", url: "/api/v2/users?limit=101" });
    expect(badLimit.statusCode).toBe(400);
    const badKey = await context.server.inject({ method: "GET", url: "/api/v2/users?unknown=1" });
    expect(badKey.statusCode).toBe(400);
    expect(requests).toEqual([]);
  });
});

describe("改密码与限频错误详情透传（POST /api/v2/auth/password）", () => {
  it("成功：保存新凭据、触发重连回调、返回与登录相同的形状，后续请求使用新令牌", async () => {
    const newExpiresAt = new Date(Date.now() + 48 * 60 * 60_000).toISOString();
    const updatedUser = { id: ME, displayName: "阿明", loginName: "aming", createdAt: "2026-09-01T00:00:00.000Z" };
    const { context, requests, credentials, onRemoteConnectionChanged } = setup((req) => {
      if (req.method === "POST" && req.pathname === "/v2/auth/password") {
        return json(200, {
          accessToken: "token-new-v2",
          tokenType: "Bearer",
          expiresAt: newExpiresAt,
          user: updatedUser,
        });
      }
      if (req.method === "GET" && req.pathname === "/v2/auth/me") {
        return json(200, updatedUser);
      }
      return json(404, { error: { code: "NOT_FOUND", message: "nope", requestId: "r" } });
    });

    const response = await context.server.inject({
      method: "POST",
      url: "/api/v2/auth/password",
      headers: WRITE_HEADERS,
      payload: { currentPassword: "old-password", newPassword: "new-password-123", extra: "dropped" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toEqual({ user: updatedUser, expiresAt: newExpiresAt });
    expect(requests[0]).toMatchObject({
      method: "POST",
      pathname: "/v2/auth/password",
      authorization: "Bearer token-old",
      body: { currentPassword: "old-password", newPassword: "new-password-123" },
    });
    expect(credentials.getForBaseUrl(BASE_URL)).toMatchObject({
      accessToken: "token-new-v2",
      expiresAt: newExpiresAt,
      user: updatedUser,
    });
    expect(onRemoteConnectionChanged).toHaveBeenCalledTimes(1);

    const me = await context.server.inject({ method: "GET", url: "/api/v2/auth/me" });
    expect(me.statusCode).toBe(200);
    expect(requests[1]?.authorization).toBe("Bearer token-new-v2");
  });

  it("请求体校验失败回 400（含中英文案），不发往云端也不改现有凭据", async () => {
    const { context, requests, credentials, onRemoteConnectionChanged } = setup();
    for (const payload of [
      { currentPassword: "", newPassword: "valid-password" },
      { currentPassword: 123, newPassword: "valid-password" },
      { currentPassword: "old-password", newPassword: "short77" },
      { currentPassword: "old-password", newPassword: "a".repeat(129) },
      { currentPassword: "old-password" },
    ]) {
      const response = await context.server.inject({
        method: "POST",
        url: "/api/v2/auth/password",
        headers: WRITE_HEADERS,
        payload,
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
    }
    const shortEn = await context.server.inject({
      method: "POST",
      url: "/api/v2/auth/password",
      headers: { ...WRITE_HEADERS, "x-suduo-locale": "en" },
      payload: { currentPassword: "old-password", newPassword: "short77" },
    });
    expect(shortEn.statusCode).toBe(400);
    expect(shortEn.json()).toMatchObject({
      error: { code: "VALIDATION_ERROR", message: "New password must be 8 to 128 characters" },
    });
    expect(requests).toEqual([]);
    expect(credentials.getForBaseUrl(BASE_URL)?.accessToken).toBe("token-old");
    expect(onRemoteConnectionChanged).not.toHaveBeenCalled();
  });

  it("当前密码不对（400 PASSWORD_INCORRECT）透传并按请求语言返回文案，不清空现有凭据", async () => {
    const { context, credentials, onRemoteConnectionChanged } = setup(() =>
      json(400, { error: { code: "PASSWORD_INCORRECT", message: "remote text", requestId: "r" } }),
    );
    const zh = await context.server.inject({
      method: "POST",
      url: "/api/v2/auth/password",
      headers: WRITE_HEADERS,
      payload: { currentPassword: "wrong-password", newPassword: "new-password-123" },
    });
    expect(zh.statusCode).toBe(400);
    expect(zh.json()).toMatchObject({ error: { code: "PASSWORD_INCORRECT", message: "当前密码不对" } });

    const en = await context.server.inject({
      method: "POST",
      url: "/api/v2/auth/password",
      headers: { ...WRITE_HEADERS, "x-suduo-locale": "en" },
      payload: { currentPassword: "wrong-password", newPassword: "new-password-123" },
    });
    expect(en.statusCode).toBe(400);
    expect(en.json()).toMatchObject({
      error: { code: "PASSWORD_INCORRECT", message: "Current password is incorrect" },
    });
    expect(credentials.getForBaseUrl(BASE_URL)?.accessToken).toBe("token-old");
    expect(onRemoteConnectionChanged).not.toHaveBeenCalled();
  });

  it("429 AUTH_RATE_LIMITED 的 details.retryAfterSeconds 原样透传（改密码与登录均生效）", async () => {
    const { context, credentials } = setup(() =>
      json(429, {
        error: {
          code: "AUTH_RATE_LIMITED",
          message: "Too many attempts",
          requestId: "r",
          details: { retryAfterSeconds: 420 },
        },
      }),
    );

    const passwordZh = await context.server.inject({
      method: "POST",
      url: "/api/v2/auth/password",
      headers: WRITE_HEADERS,
      payload: { currentPassword: "old-password", newPassword: "new-password-123" },
    });
    expect(passwordZh.statusCode).toBe(429);
    expect(passwordZh.json()).toMatchObject({
      error: {
        code: "AUTH_RATE_LIMITED",
        message: "尝试太频繁，请稍后再试",
        details: { retryAfterSeconds: 420 },
      },
    });
    // 429 不是登录态失效，不清空已有凭据。
    expect(credentials.getForBaseUrl(BASE_URL)?.accessToken).toBe("token-old");

    const loginEn = await context.server.inject({
      method: "POST",
      url: "/api/v2/auth/login",
      headers: { ...WRITE_HEADERS, "x-suduo-locale": "en" },
      payload: { loginName: "aming", password: "secret" },
    });
    expect(loginEn.statusCode).toBe(429);
    expect(loginEn.json()).toMatchObject({
      error: {
        code: "AUTH_RATE_LIMITED",
        message: "Too many attempts. Try again later",
        details: { retryAfterSeconds: 420 },
      },
    });
  });
});

describe("云端新事件 project.invitations_changed 经本机 SSE 转发到浏览器", () => {
  it("RemoteEventsHub 原样转发 project.invitations_changed 事件帧", async () => {
    const payload = JSON.stringify({
      id: "66666666-6666-4666-8666-666666666666",
      type: "project.invitations_changed",
      projectId: PROJECT,
      userId: LIN,
      occurredAt: "2026-12-14T00:00:00.000Z",
    });
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`id: 66666666-6666-4666-8666-666666666666\ndata: ${payload}\n\n`));
      },
    });
    const hub = new RemoteEventsHub({
      openEvents: async () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
      connectionState: () => ({ state: "ready", identity: BASE_URL }),
      heartbeatMs: 60_000,
    });
    const browser = new PassThrough();
    const chunks: string[] = [];
    browser.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));
    hub.attachBrowser(browser as unknown as ServerResponse);
    closers.push(async () => {
      hub.stop();
      browser.end();
    });

    await vi.waitFor(() => {
      expect(chunks.join("")).toContain('"type":"project.invitations_changed"');
    });
    expect(chunks.join("")).toContain(`data: ${payload}\n\n`);
  });
});
