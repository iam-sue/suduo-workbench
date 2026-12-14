import {
  REQUIREMENTS_V2_SCHEMAS,
  type CreateProjectInvitationRequest,
} from "@suduo/cloud-contracts";
import type { FastifyInstance } from "fastify";
import type { MembershipChange } from "../../application/access/membership-directory.js";
import { PUBLIC_ACCESS, USER_ACCESS, admin } from "../../application/access/route-access.js";
import type { RequirementsEventHub } from "../../application/event-hub.js";
import type { ProjectInvitationService } from "../../application/project-invitation-service.js";
import { projectAccess } from "../access-guard.js";
import { actorId, idSchema } from "../http-helpers.js";

const SUDUO_RELEASES_URL = "https://github.com/wukong988/suduo-workbench/releases";
const JOIN_PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export interface ProjectInvitationRouteDependencies {
  invitations: ProjectInvitationService;
  events: RequirementsEventHub;
  /** 接受邀请或通过链接成为新成员后：更新实时事件的成员集合并推 `project.members_changed`。 */
  membersChanged(projectId: string, userId: string, change: MembershipChange | null): void;
}

/**
 * 项目邀请与邀请链接（需求 suduo-project-invitations-001，技术设计第三节）：
 * - 项目侧（管理类，`admin("project")`）：待接受 / 已拒绝列表、发站内邀请、撤回、查看 / 生成 / 作废邀请链接。
 * - 个人侧（`USER_ACCESS`）：我收到的待接受邀请、接受 / 拒绝、预览链接、通过链接加入。
 * - 公开说明页（`PUBLIC_ACCESS`）：`GET /join/:code`，不引外部资源、严格 CSP、文本转义。
 */
export function registerProjectInvitationRoutes(
  server: FastifyInstance,
  dependencies: ProjectInvitationRouteDependencies,
): void {
  const { invitations, events, membersChanged } = dependencies;

  server.get<{ Params: { projectId: string } }>(
    "/v2/projects/:projectId/invitations",
    { config: admin("project"), schema: { params: idSchema("projectId") } },
    async (request) => invitations.listByProject(projectAccess(request).projectId),
  );

  server.post<{ Params: { projectId: string }; Body: CreateProjectInvitationRequest }>(
    "/v2/projects/:projectId/invitations",
    {
      config: admin("project"),
      schema: { params: idSchema("projectId"), body: REQUIREMENTS_V2_SCHEMAS.createProjectInvitation },
    },
    async (request, reply) => {
      const { projectId } = projectAccess(request);
      const outcome = await invitations.send(actorId(request), projectId, request.body);
      if (outcome.eventUserId !== null) {
        events.publish({ type: "project.invitations_changed", projectId, userId: outcome.eventUserId });
      }
      return reply.code(outcome.created ? 201 : 200).send(outcome.response);
    },
  );

  server.delete<{ Params: { projectId: string; invitationId: string } }>(
    "/v2/projects/:projectId/invitations/:invitationId",
    { config: admin("project"), schema: { params: REQUIREMENTS_V2_SCHEMAS.projectInvitationParams } },
    async (request, reply) => {
      const { projectId } = projectAccess(request);
      const { inviteeId } = await invitations.revoke(actorId(request), projectId, request.params.invitationId);
      if (inviteeId !== null) {
        events.publish({ type: "project.invitations_changed", projectId, userId: inviteeId });
      }
      return reply.code(204).send();
    },
  );

  server.get(
    "/v2/me/invitations",
    { config: USER_ACCESS },
    async (request) => invitations.listMyInvitations(actorId(request)),
  );

  server.post<{ Params: { invitationId: string } }>(
    "/v2/me/invitations/:invitationId/accept",
    { config: USER_ACCESS, schema: { params: REQUIREMENTS_V2_SCHEMAS.myInvitationParams } },
    async (request) => {
      const outcome = await invitations.accept(actorId(request), request.params.invitationId);
      if (outcome.memberOutcome.changed) {
        membersChanged(
          outcome.projectId,
          outcome.memberOutcome.value.member.userId,
          outcome.memberOutcome.membership,
        );
      }
      events.publish({
        type: "project.invitations_changed",
        projectId: outcome.projectId,
        userId: outcome.inviteeId,
      });
      return outcome.memberOutcome.value;
    },
  );

  server.post<{ Params: { invitationId: string } }>(
    "/v2/me/invitations/:invitationId/decline",
    { config: USER_ACCESS, schema: { params: REQUIREMENTS_V2_SCHEMAS.myInvitationParams } },
    async (request, reply) => {
      const { projectId, inviteeId } = await invitations.decline(actorId(request), request.params.invitationId);
      events.publish({ type: "project.invitations_changed", projectId, userId: inviteeId });
      return reply.code(204).send();
    },
  );

  server.get<{ Params: { projectId: string } }>(
    "/v2/projects/:projectId/invite-link",
    { config: admin("project"), schema: { params: idSchema("projectId") } },
    async (request) => invitations.getInviteLink(projectAccess(request).projectId),
  );

  server.post<{ Params: { projectId: string } }>(
    "/v2/projects/:projectId/invite-link",
    { config: admin("project"), schema: { params: idSchema("projectId") } },
    async (request, reply) => {
      const { projectId } = projectAccess(request);
      const link = await invitations.createInviteLink(actorId(request), projectId);
      events.publish({ type: "project.invitations_changed", projectId });
      return reply.code(201).send(link);
    },
  );

  server.delete<{ Params: { projectId: string } }>(
    "/v2/projects/:projectId/invite-link",
    { config: admin("project"), schema: { params: idSchema("projectId") } },
    async (request, reply) => {
      const { projectId } = projectAccess(request);
      const { revoked } = await invitations.revokeInviteLink(actorId(request), projectId);
      if (revoked) events.publish({ type: "project.invitations_changed", projectId });
      return reply.code(204).send();
    },
  );

  server.get<{ Params: { code: string } }>(
    "/v2/invite-links/:code",
    { config: USER_ACCESS, schema: { params: REQUIREMENTS_V2_SCHEMAS.inviteLinkParams } },
    async (request) => invitations.previewInviteLink(actorId(request), request.params.code),
  );

  server.post<{ Params: { code: string } }>(
    "/v2/invite-links/:code/join",
    { config: USER_ACCESS, schema: { params: REQUIREMENTS_V2_SCHEMAS.inviteLinkParams } },
    async (request) => {
      const outcome = await invitations.joinByInviteLink(actorId(request), request.params.code);
      if (outcome.memberOutcome.changed) {
        membersChanged(
          outcome.projectId,
          outcome.memberOutcome.value.member.userId,
          outcome.memberOutcome.membership,
        );
      }
      if (outcome.revokedInvitationUserId !== null) {
        events.publish({
          type: "project.invitations_changed",
          projectId: outcome.projectId,
          userId: outcome.revokedInvitationUserId,
        });
      }
      return outcome.memberOutcome.value;
    },
  );

  // 浏览器打开邀请链接时的说明页：不在 /v2 下，但 onRequest 钩子只放行 config.access === "public" 的路由，因此显式声明 PUBLIC_ACCESS。
  // 不挂 params schema：任意非法 / 截断的码同样回 200 HTML 显示「已失效」，不暴露 JSON 校验错。
  server.get<{ Params: { code: string } }>(
    "/join/:code",
    { config: PUBLIC_ACCESS },
    async (request, reply) => {
      const landing = await invitations.getPublicLanding(request.params.code);
      reply.headers({
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": JOIN_PAGE_CSP,
      });
      return reply.code(200).send(renderJoinLandingHtml(landing));
    },
  );
}

/* eslint-disable no-restricted-syntax -- /join/:code 是面向浏览器的中英双语说明页，按需求直接在 HTML 里同时输出中英文案。 */
function renderJoinLandingHtml(landing: { projectName: string; invitedByName: string } | null): string {
  const title = landing === null ? "邀请链接已失效 · SuDuo" : `加入 ${escapeHtml(landing.projectName)} · SuDuo`;
  const bodyContent =
    landing === null
      ? `
      <div class="badge badge-invalid">已失效 / Invalid</div>
      <h1>这个邀请链接已失效</h1>
      <p class="en">This invite link is no longer valid.</p>
      <p class="desc">请向项目管理员要一个新的邀请链接。</p>
      <p class="desc en">Please ask a project admin for a new invite link.</p>
    `
      : `
      <div class="badge">项目邀请 / Project Invite</div>
      <h1>${escapeHtml(landing.invitedByName)} 邀请你加入「${escapeHtml(landing.projectName)}」</h1>
      <p class="en">${escapeHtml(landing.invitedByName)} invited you to join ${escapeHtml(landing.projectName)}</p>
      <div class="steps">
        <p><strong>如何加入：</strong>打开 SuDuo，在登录页或项目切换器里粘贴这个链接。</p>
        <p class="en"><strong>How to join:</strong> Open SuDuo and paste this link on the sign-in page or in the project switcher.</p>
      </div>
    `;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      background: #fafafa;
      color: #18181b;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      line-height: 1.6;
    }
    main {
      width: 100%;
      max-width: 480px;
      background: #ffffff;
      border: 1px solid #e4e4e7;
      border-radius: 12px;
      padding: 28px;
    }
    .brand {
      font-size: 13px;
      font-weight: 600;
      letter-spacing: 0.04em;
      color: #52525b;
      margin-bottom: 16px;
    }
    .badge {
      display: inline-block;
      font-size: 12px;
      padding: 2px 8px;
      border-radius: 999px;
      border: 1px solid #d4d4d8;
      color: #3f3f46;
      margin-bottom: 12px;
    }
    .badge-invalid {
      border-color: #fca5a5;
      color: #b91c1c;
      background: #fef2f2;
    }
    h1 {
      margin: 0 0 6px;
      font-size: 20px;
      font-weight: 600;
      word-break: break-word;
    }
    p { margin: 0 0 10px; font-size: 14px; }
    .en { color: #71717a; font-size: 13px; }
    .steps {
      margin: 18px 0;
      padding: 14px 16px;
      background: #f4f4f5;
      border-radius: 8px;
    }
    .steps p:last-child { margin-bottom: 0; }
    .download {
      margin-top: 20px;
      padding-top: 16px;
      border-top: 1px solid #e4e4e7;
      font-size: 13px;
      color: #52525b;
    }
    a {
      color: #18181b;
      text-decoration: underline;
      word-break: break-all;
    }
  </style>
</head>
<body>
  <main>
    <div class="brand">SuDuo · 速舵</div>
    ${bodyContent}
    <div class="download">
      <p>还没有安装 SuDuo？下载客户端：<br><a href="${SUDUO_RELEASES_URL}" rel="noopener noreferrer">${SUDUO_RELEASES_URL}</a></p>
      <p class="en">Don't have SuDuo yet? Download from GitHub Releases above.</p>
    </div>
  </main>
</body>
</html>`;
}
/* eslint-enable no-restricted-syntax */

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
