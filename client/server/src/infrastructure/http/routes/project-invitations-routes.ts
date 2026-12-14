import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ApiError } from "../../../application/api-error.js";
import type { RequirementsRemoteClient } from "../../requirements-v2/remote-client.js";

export interface ProjectInvitationsRouteDependencies {
  /** 项目邀请与邀请链接的云端转发；optional 保持旧 HTTP 测试工厂兼容。 */
  invitationsRemote?: Pick<RequirementsRemoteClient, "forward">;
}

/**
 * 项目邀请与邀请链接的本机端点（需求「项目邀请与公网开放基本防护」，技术设计第三节、6.1）：
 * 全部一比一转发到云端 `/v2/*`（带本机保存的登录凭证），状态码（200 / 201 / 204）与正文原样交回。
 * 不做幂等表、不加锁（ADR-0004）：重复邀请合并、作废与撤回的语义由云端决定。
 */
export function registerProjectInvitationsRoutes(
  server: FastifyInstance,
  dependencies: ProjectInvitationsRouteDependencies,
): void {
  const remote = dependencies.invitationsRemote;
  if (remote === undefined) return;

  type Method = "GET" | "POST" | "DELETE";
  const forward =
    (
      method: Method,
      remotePath: (params: Record<string, string>) => string,
      /** bodyless = 远程端点没有请求体：不带请求体与 Content-Type，免得云端 Fastify 拒掉空 JSON 体。 */
      options: { bodyless?: boolean } = {},
    ) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = request.params as Record<string, string>;
      const body = method === "GET" || method === "DELETE" || options.bodyless ? undefined : requestBody(request.body);
      const result = await remote.forward({
        method,
        path: remotePath(params),
        ...(body === undefined ? {} : { body }),
      });
      void reply.header("Cache-Control", "no-store");
      if (result.status === 204 || result.body === null) return reply.code(result.status).send();
      return reply.code(result.status).send(result.body);
    };
  const id = (params: Record<string, string>, key: string) => encodeURIComponent(params[key] ?? "");

  // 站内邀请（项目管理员：列表、发出、撤回；被邀请人：收到的列表、接受、拒绝）。
  server.get(
    "/api/v2/projects/:projectId/invitations",
    forward("GET", (p) => `/v2/projects/${id(p, "projectId")}/invitations`),
  );
  server.post(
    "/api/v2/projects/:projectId/invitations",
    forward("POST", (p) => `/v2/projects/${id(p, "projectId")}/invitations`),
  );
  server.delete(
    "/api/v2/projects/:projectId/invitations/:invitationId",
    forward("DELETE", (p) => `/v2/projects/${id(p, "projectId")}/invitations/${id(p, "invitationId")}`),
  );
  server.get("/api/v2/me/invitations", forward("GET", () => "/v2/me/invitations"));
  server.post(
    "/api/v2/me/invitations/:invitationId/accept",
    forward("POST", (p) => `/v2/me/invitations/${id(p, "invitationId")}/accept`, { bodyless: true }),
  );
  server.post(
    "/api/v2/me/invitations/:invitationId/decline",
    forward("POST", (p) => `/v2/me/invitations/${id(p, "invitationId")}/decline`, { bodyless: true }),
  );

  // 邀请链接（项目管理员：查看、生成或重新生成、作废；登录用户：预览、加入）。
  server.get(
    "/api/v2/projects/:projectId/invite-link",
    forward("GET", (p) => `/v2/projects/${id(p, "projectId")}/invite-link`),
  );
  server.post(
    "/api/v2/projects/:projectId/invite-link",
    forward("POST", (p) => `/v2/projects/${id(p, "projectId")}/invite-link`, { bodyless: true }),
  );
  server.delete(
    "/api/v2/projects/:projectId/invite-link",
    forward("DELETE", (p) => `/v2/projects/${id(p, "projectId")}/invite-link`),
  );
  server.get(
    "/api/v2/invite-links/:code",
    forward("GET", (p) => `/v2/invite-links/${id(p, "code")}`),
  );
  server.post(
    "/api/v2/invite-links/:code/join",
    forward("POST", (p) => `/v2/invite-links/${id(p, "code")}/join`, { bodyless: true }),
  );
}

function requestBody(value: unknown): unknown {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.bodyMustBeObject);
  }
  return value;
}
