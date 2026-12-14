import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  AgentRunSummaryDto,
  AgentShareDto,
  AgentShareRequestDto,
  ChangeProposalDto,
  ExternalItemDto,
  ListAgentRunsResponse,
  ListAuditResponse,
  ListProjectMembersResponse,
  ListProjectsResponse,
  ListRoomMessagesResponse,
  ListUsersResponse,
  ProjectDto,
  ProjectMemberDto,
  RequirementDto,
  RoomDto,
  RoomEventDto,
  SharedItemDetailDto,
} from "@suduo/cloud-contracts";
import {
  PROJECT_LOCATORS,
  locatorNotFoundCode,
  member,
  type ProjectLocator,
  type RouteAccess,
} from "../src/application/access/route-access.js";
import type { ArtifactVersionService } from "../src/application/artifact-version-service.js";
import type { AttachmentService } from "../src/application/attachment-service.js";
import type { AuthService } from "../src/application/auth-service.js";
import type { CollaborationService } from "../src/application/collaboration-service.js";
import { RequirementsEventHub } from "../src/application/event-hub.js";
import type { RequirementsServiceConfig } from "../src/config.js";
import { buildHttpServer } from "../src/http/server.js";
import type { AttachmentStorage } from "../src/infrastructure/attachment-storage.js";
import type { Database } from "../src/infrastructure/database.js";
import {
  addMember,
  createProject,
  createRequirement,
  createUser,
  defaultRoom,
  openShare,
  registerAgent,
  sendMessage,
  setupRoomsTest,
  type RoomsTestContext,
  type TestUser,
} from "./rooms-test-support.js";

/**
 * 项目成员与角色（需求 suduo-project-members-roles-001，技术设计 K1–K9 与第五节云端 ①–④、⑦，ADR-0024）：
 * 路由声明完整性、逐路由非成员 404、管理类对成员 403、最后一位管理员 409、跨项目收口、移除级联。
 * 实时事件过滤见 project-members-realtime.test.ts，迁移回填见 migration-runner.test.ts。
 */

let context: RoomsTestContext;

beforeAll(async () => {
  context = await setupRoomsTest({ name: "project_members", commentFiles: true });
});

afterAll(async () => {
  await context?.close();
});

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

function inject(user: TestUser, method: Method, url: string, payload?: unknown) {
  return context.server.inject({
    method,
    url,
    headers: user.headers,
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
}

async function json<T>(user: TestUser, method: Method, url: string, payload?: unknown, status = 200): Promise<T> {
  const response = await inject(user, method, url, payload);
  expect(response.statusCode, `${method} ${url} ${response.body}`).toBe(status);
  return response.json<T>();
}

function errorOf(response: { json<T>(): T }): { code: string; message: string } {
  const { code, message } = response.json<{ error: { code: string; message: string } }>().error;
  return { code, message };
}

const EXTERNAL_ITEM = {
  source: "lark",
  site: "lark",
  baseToken: "bascnMembers01",
  tableId: "tblMembers01",
  recordId: "recA",
  url: "https://example.larksuite.com/base/bascnMembers01?table=tblMembers01&record=recA",
  title: "注册流程简化",
};

const PROPOSAL = {
  operation: "update",
  recordId: "recA",
  title: "注册流程简化",
  validated: true,
  fields: [{ fieldId: "fldProgress", name: "进展", mode: "append", value: "已接入", text: "已接入" }],
};

const HANDOFF = { summary: "做完一半", decisions: [], todo: ["补测试"], risks: [], branch: "suduo/REQ-1", files: [] };

/** 声明的简写（与 dump 出来的清单同形）：public / user / cross / member:<定位> / admin:<定位>，+owner 表示 Agent 所有者也放行。 */
function describeAccess(access: RouteAccess): string {
  if (typeof access === "string") return access;
  return `${access.role}:${access.project}${access.agentOwner === true ? "+owner" : ""}${access.notFound === undefined ? "" : `(${access.notFound})`}`;
}

/**
 * 全部 /v2 路由的访问声明（技术设计 12.2 路由清单，以代码为准）：新增路由必须在这里登记，审查时看一眼它该不该属于项目、
 * 该不该要管理员。管理类（需求 4.3）只有项目改名 / 归档 / 恢复、外部看板接入 / 修改 / 断开、成员与角色；日常协作都是 member。
 */
const EXPECTED_ROUTE_ACCESS: Record<string, string> = {
  "GET /v2/health": "public",
  "POST /v2/auth/register": "public",
  "POST /v2/auth/login": "public",
  "GET /v2/auth/me": "user",
  "POST /v2/auth/refresh": "user",
  "POST /v2/auth/password": "user",
  "POST /v2/projects": "user",
  "GET /v2/projects": "cross",
  "GET /v2/projects/:projectId": "member:project",
  "GET /v2/projects/:projectId/stats": "member:project",
  "PATCH /v2/projects/:projectId": "admin:project",
  "POST /v2/projects/:projectId/requirements": "member:project",
  "GET /v2/projects/:projectId/requirements": "member:project",
  "GET /v2/projects/:projectId/requirements/by-number/:number": "member:project(Requirement)",
  "GET /v2/users": "user",
  "GET /v2/requirements": "cross",
  "GET /v2/requirements/:requirementId": "member:requirement",
  "PUT /v2/requirements/:requirementId/read": "member:requirement",
  "GET /v2/requirements/:requirementId/artifact-versions": "member:requirement",
  "POST /v2/requirements/:requirementId/artifact-versions": "member:requirement",
  "GET /v2/artifact-versions/:versionId": "member:artifactVersion",
  "GET /v2/artifact-versions/:versionId/files/:fileId/content": "member:artifactVersion(Confirmed version file)",
  "PATCH /v2/requirements/:requirementId": "member:requirement",
  "POST /v2/requirements/:requirementId/comments": "member:requirement",
  "GET /v2/requirements/:requirementId/comments": "member:requirement",
  "GET /v2/requirements/:requirementId/activity": "member:requirement",
  "GET /v2/audit": "cross",
  "GET /v2/requirements/:requirementId/attachments": "member:requirement",
  "POST /v2/requirements/:requirementId/attachments": "member:requirement",
  "GET /v2/attachments/:attachmentId/content": "member:attachment",
  "DELETE /v2/attachments/:attachmentId/content": "member:attachment",
  "POST /v2/requirements/:requirementId/comment-files": "member:requirement",
  "GET /v2/comment-files/:fileId": "member:commentFile",
  "GET /v2/comment-files/:fileId/content": "member:commentFile",
  "POST /v2/comment-files/:fileId/save-as-attachment": "member:commentFile",
  "POST /v2/requirements/:requirementId/shared-items": "member:requirement",
  "POST /v2/external-items/:externalItemId/shared-items": "member:externalItem",
  "GET /v2/external-items/:externalItemId/shared-items": "member:externalItem",
  "GET /v2/requirements/:requirementId/shared-items": "member:requirement",
  "GET /v2/shared-items/:itemId": "member:sharedItem",
  "POST /v2/shared-items/:itemId/retract": "member:sharedItem",
  "GET /v2/projects/:projectId/ai-rules": "member:project",
  "GET /v2/projects/:projectId/ai-rules/versions": "member:project",
  "GET /v2/projects/:projectId/ai-rules/versions/:version": "member:project",
  "PUT /v2/projects/:projectId/ai-rules": "member:project",
  "POST /v2/requirements/:requirementId/ai-activity": "member:requirement",
  "POST /v2/external-items/:externalItemId/ai-activity": "member:externalItem",
  "GET /v2/external-items/:externalItemId/ai-activity": "member:externalItem",
  "GET /v2/requirements/:requirementId/ai-activity": "member:requirement",
  "GET /v2/projects/:projectId/external-board": "member:project",
  "PUT /v2/projects/:projectId/external-board": "admin:project",
  "DELETE /v2/projects/:projectId/external-board": "admin:project",
  "GET /v2/projects/:projectId/external-items": "member:project",
  "POST /v2/projects/:projectId/external-items": "member:project",
  "GET /v2/external-items/:externalItemId": "member:externalItem",
  "PATCH /v2/external-items/:externalItemId": "member:externalItem",
  "GET /v2/external-items/:externalItemId/activity": "member:externalItem",
  "POST /v2/external-items/:externalItemId/writes": "member:externalItem",
  "GET /v2/projects/:projectId/members": "member:project",
  "POST /v2/projects/:projectId/members": "admin:project",
  "PATCH /v2/projects/:projectId/members/:userId": "admin:project",
  // 移除别人要管理员（服务层 403）；自己退出成员即可。
  "DELETE /v2/projects/:projectId/members/:userId": "member:project",
  // 项目邀请与邀请链接（项目邀请 4.1 / 4.2）：项目侧管理类走 admin:project，个人侧与链接预览 / 加入走 user。
  "GET /v2/projects/:projectId/invitations": "admin:project",
  "POST /v2/projects/:projectId/invitations": "admin:project",
  "DELETE /v2/projects/:projectId/invitations/:invitationId": "admin:project",
  "GET /v2/me/invitations": "user",
  "POST /v2/me/invitations/:invitationId/accept": "user",
  "POST /v2/me/invitations/:invitationId/decline": "user",
  "GET /v2/projects/:projectId/invite-link": "admin:project",
  "POST /v2/projects/:projectId/invite-link": "admin:project",
  "DELETE /v2/projects/:projectId/invite-link": "admin:project",
  "GET /v2/invite-links/:code": "user",
  "POST /v2/invite-links/:code/join": "user",
  // 运维账号（团队运维账号 4.5）：登记、修改、删除、分配是管理类；取凭据要被分配或是管理员、使用记录只看 / 只补自己的（服务层收窄）。
  "GET /v2/ops/transport": "user",
  "GET /v2/projects/:projectId/ops-accounts": "member:project",
  "POST /v2/projects/:projectId/ops-accounts": "admin:project",
  "PATCH /v2/ops-accounts/:accountId": "admin:opsAccount",
  "DELETE /v2/ops-accounts/:accountId": "admin:opsAccount",
  "PUT /v2/ops-accounts/:accountId/assignments": "admin:opsAccount",
  "POST /v2/ops-accounts/:accountId/credential": "member:opsAccount",
  "GET /v2/projects/:projectId/ops-usage": "member:project",
  "POST /v2/projects/:projectId/ops-usage": "member:project",
  // 补结果只认记录的主人、不要求仍是成员（取了凭据之后被移出的人也能补上结果）：服务层判断，非主人 404。
  "PATCH /v2/ops-usage/:usageId": "user",
  "GET /v2/projects/:projectId/rooms": "member:project",
  "GET /v2/external-items/:externalItemId/rooms": "member:externalItem",
  "POST /v2/external-items/:externalItemId/rooms": "member:externalItem",
  "GET /v2/requirements/:requirementId/rooms": "member:requirement",
  "POST /v2/requirements/:requirementId/rooms": "member:requirement",
  "GET /v2/rooms/:roomId": "member:room",
  "PATCH /v2/rooms/:roomId": "member:room",
  "GET /v2/rooms/:roomId/members": "member:room",
  "POST /v2/rooms/:roomId/members": "member:room",
  "POST /v2/rooms/:roomId/read": "member:room",
  "GET /v2/rooms/:roomId/messages": "member:room",
  "POST /v2/rooms/:roomId/messages": "member:room",
  "GET /v2/rooms/:roomId/messages/search": "member:room",
  "GET /v2/rooms/:roomId/messages/:messageId": "member:room",
  "POST /v2/rooms/:roomId/files": "member:room",
  "GET /v2/room-files/:fileId/content": "member:roomFile",
  "GET /v2/agents": "user",
  "POST /v2/agents": "user",
  "POST /v2/agents/:agentId/heartbeat": "user",
  "GET /v2/rooms/:roomId/shares": "member:room",
  "POST /v2/rooms/:roomId/shares": "member:room",
  "POST /v2/agent-shares/:shareId/close": "member:agentShare+owner",
  "GET /v2/rooms/:roomId/session-shares": "member:room",
  "POST /v2/rooms/:roomId/session-shares": "member:room",
  "PATCH /v2/session-shares/:shareId": "member:sessionShare",
  "POST /v2/session-shares/:shareId/close": "member:sessionShare+owner",
  "POST /v2/rooms/:roomId/share-cards": "member:room",
  "GET /v2/room-share-cards/:cardId": "member:roomShareCard",
  "POST /v2/room-share-cards/:cardId/retract": "member:roomShareCard",
  "GET /v2/rooms/:roomId/share-requests": "member:room",
  "POST /v2/rooms/:roomId/share-requests": "member:room",
  "POST /v2/share-requests/:requestId/resolve": "member:shareRequest",
  "GET /v2/agent-runs": "cross",
  "GET /v2/agent-runs/:runId": "member:agentRun+owner",
  "POST /v2/agent-runs/:runId/start": "member:agentRun+owner",
  // 进度与完成往讨论里写内容：只认项目成员（被移出的所有者 404）。
  "POST /v2/agent-runs/:runId/progress": "member:agentRun",
  "POST /v2/agent-runs/:runId/complete": "member:agentRun",
  "POST /v2/agent-runs/:runId/finish": "member:agentRun+owner",
  "POST /v2/agent-runs/:runId/stop": "member:agentRun+owner",
  "POST /v2/agent-runs/:runId/retry": "member:agentRun",
  "POST /v2/agent-runs/:runId/change-proposals": "member:agentRun",
  "GET /v2/rooms/:roomId/change-proposals": "member:room",
  "GET /v2/change-proposals/:proposalId": "member:changeProposal",
  "POST /v2/change-proposals/:proposalId/decisions": "member:changeProposal",
  "GET /v2/events": "user",
};

describe("路由的访问声明（K1）", () => {
  it("每个 /v2 路由都声明了访问规则，与清单一致（只有健康检查、注册、登录不用登录）", async () => {
    await context.server.ready();
    const declared = Object.fromEntries(context.server.routeAccess.map((entry) => [`${entry.method} ${entry.url}`, describeAccess(entry.access)]));
    expect(declared).toEqual(EXPECTED_ROUTE_ACCESS);
    expect(context.server.routeAccess).toHaveLength(Object.keys(EXPECTED_ROUTE_ACCESS).length);
  });

  it("没有声明访问规则的 /v2 路由注册即失败；按项目定位的路径参数必须按 uuid 校验", async () => {
    const server = await buildHttpServer({
      config: stubConfig(),
      database: { query: vi.fn().mockResolvedValue({ rows: [] }) } as unknown as Database,
      auth: { tokenVersion: async () => 0 } as unknown as AuthService,
      collaboration: {} as CollaborationService,
      attachments: { close: vi.fn().mockResolvedValue(undefined) } as unknown as AttachmentService,
      artifactVersions: {} as ArtifactVersionService,
      attachmentStorage: {} as AttachmentStorage,
      events: new RequirementsEventHub(),
    });
    try {
      expect(() => server.get("/v2/undeclared", async () => "x")).toThrow(/no access declaration/u);
      expect(() => server.get("/v2/projects/:projectId/undeclared-schema", { config: member("project") }, async () => "x")).toThrow(/not validated as a uuid/u);
      // /v2 以外（没有这样的路由，只验证检查只管 /v2）不要求声明。
      expect(() => server.get("/internal/ping", async () => "pong")).not.toThrow();
    } finally {
      await server.close();
    }
  });

  it("没登录：除了 public 一律 401（守卫之前）", async () => {
    expect((await context.server.inject({ method: "GET", url: "/v2/health" })).statusCode).not.toBe(401);
    for (const url of ["/v2/projects", "/v2/users", `/v2/projects/${randomUUID()}`, "/v2/no-such-route"]) {
      expect((await context.server.inject({ method: "GET", url })).statusCode, url).toBe(401);
    }
  });
});

describe("非成员一律按不存在回应（R1、K3）", () => {
  it("每个属于项目的路由（每种定位方式的全部路由）：非成员 404，错误与资源不存在时完全相同；不改任何东西", async () => {
    const alice = await createUser(context, "甲管理员");
    const bob = await createUser(context, "甲成员");
    const carol = await createUser(context, "外人");
    const project = await createProject(context, alice, "甲项目", [bob]);
    await createProject(context, carol, "乙项目");
    const fixtures = await projectFixtures(alice, bob, project);
    const auditBefore = await auditCount();
    // 不写审计的路由（发消息、标已读、上报进度等）也不能改动任何东西：整库每张表的内容指纹前后一致。
    const fingerprintBefore = await databaseFingerprint();

    const projectRoutes = context.server.routeAccess.filter(
      (entry): entry is typeof entry & { access: Exclude<RouteAccess, string> } => typeof entry.access === "object",
    );
    const covered = new Set<ProjectLocator>();
    for (const route of projectRoutes) {
      const locator = route.access.project;
      covered.add(locator);
      const url = fillParams(route.url, locator, fixtures[locator], alice.id);
      const missingUrl = fillParams(route.url, locator, randomUUID(), alice.id);
      const payload = route.method === "GET" || route.method === "DELETE" ? undefined : {};
      const outsider = await inject(carol, route.method as Method, url, payload);
      const missing = await inject(alice, route.method as Method, missingUrl, payload);
      const label = `${route.method} ${route.url}`;
      expect(outsider.statusCode, `${label} ${outsider.body}`).toBe(404);
      expect(missing.statusCode, `${label} ${missing.body}`).toBe(404);
      expect(errorOf(outsider), label).toEqual(errorOf(missing));
      // 运维账号有专用的「不存在」错误码（OPS_ACCOUNT_NOT_FOUND），其余都是 NOT_FOUND。
      expect(errorOf(outsider).code, label).toBe(locatorNotFoundCode(locator));
    }
    // 每种定位方式都覆盖到了（K2）。
    expect([...covered].sort()).toEqual(Object.keys(PROJECT_LOCATORS).sort());
    expect(await auditCount()).toBe(auditBefore);
    expect(await databaseFingerprint()).toEqual(fingerprintBefore);
    // 成员照常看得到（同一批资源）。
    expect((await inject(bob, "GET", `/v2/requirements/${fixtures.requirement}`)).statusCode).toBe(200);
    expect((await inject(bob, "GET", `/v2/change-proposals/${fixtures.changeProposal}`)).statusCode).toBe(200);
  });
});

describe("管理类操作只给管理员（R2）", () => {
  it("成员改名 / 归档 / 恢复、接入 / 修改 / 断开外部看板、加人 / 改角色 / 移除别人：403 PROJECT_ADMIN_REQUIRED，什么都不改", async () => {
    const admin = await createUser(context, "管理员");
    const plain = await createUser(context, "普通成员");
    const third = await createUser(context, "第三人");
    const project = await createProject(context, admin, "管理类项目", [plain, third]);
    const base = `/v2/projects/${project.id}`;
    const board = {
      source: "lark",
      site: "lark",
      baseToken: "bascnAdmin01",
      tableId: "tblAdmin01",
      url: "https://example.larksuite.com/base/bascnAdmin01?table=tblAdmin01",
      tableName: "Pipeline",
      fieldMapping: { title: "fldTitle", column: "fldStage", priority: null, assignee: null, tags: [], links: [], sections: [] },
    };
    const attempts: Array<[Method, string, unknown]> = [
      ["PATCH", base, { name: "改个名" }],
      ["PATCH", base, { isArchived: true }],
      ["PUT", `${base}/external-board`, board],
      ["DELETE", `${base}/external-board`, undefined],
      ["POST", `${base}/members`, { userId: third.id, role: "admin" }],
      ["PATCH", `${base}/members/${third.id}`, { role: "admin" }],
      ["DELETE", `${base}/members/${third.id}`, undefined],
      ["DELETE", `${base}/members/${admin.id}`, undefined],
    ];
    const auditBefore = await auditCount();
    for (const [method, url, payload] of attempts) {
      const response = await inject(plain, method, url, payload);
      expect(response.statusCode, `${method} ${url} ${response.body}`).toBe(403);
      expect(errorOf(response)).toEqual({ code: "PROJECT_ADMIN_REQUIRED", message: "Only project admins can do this" });
    }
    expect(await auditCount()).toBe(auditBefore);
    expect((await json<ProjectDto>(plain, "GET", base)).name).toBe("管理类项目");
    expect((await json<ListProjectMembersResponse>(plain, "GET", `${base}/members`)).items.map((item) => [item.displayName, item.role])).toEqual([
      ["管理员", "admin"],
      ["普通成员", "member"],
      ["第三人", "member"],
    ]);

    // 管理员都能做；外部看板断开、改名照常。
    expect((await json<ProjectDto>(admin, "PATCH", base, { name: "改过名" })).myRole).toBe("admin");
    expect((await inject(admin, "PUT", `${base}/external-board`, board)).statusCode).toBe(200);
    expect((await inject(admin, "DELETE", `${base}/external-board`)).statusCode).toBe(200);
  });

  it("日常协作不按角色拒绝（R6）：成员建需求、改需求、评论、改 AI 规范、建讨论、改讨论名、新建项目", async () => {
    const admin = await createUser(context, "协作管理员");
    const plain = await createUser(context, "协作成员");
    const project = await createProject(context, admin, "协作项目", [plain]);
    const requirement = await json<RequirementDto>(plain, "POST", `/v2/projects/${project.id}/requirements`, { title: "成员建的需求" }, 201);
    await json(plain, "PATCH", `/v2/requirements/${requirement.id}`, { status: "in_development", assigneeId: admin.id });
    await json(plain, "POST", `/v2/requirements/${requirement.id}/comments`, { body: "成员的评论" }, 201);
    await json(plain, "PUT", `/v2/projects/${project.id}/ai-rules`, { content: "- 成员写的规范" });
    const room = await json<RoomDto>(plain, "POST", `/v2/requirements/${requirement.id}/rooms`, { name: "成员的讨论" }, 201);
    await json(plain, "PATCH", `/v2/rooms/${room.id}`, { name: "改过名的讨论" });
    const own = await json<ProjectDto>(plain, "POST", "/v2/projects", { name: "成员自己的项目" }, 201);
    expect(own.myRole).toBe("admin");
  });
});

describe("成员接口（4.2）", () => {
  it("名单：管理员在前；加人（已注册的用户）、重复加人按改角色合并（200）、用户不存在 404；myRole 跟着请求人；用户列表仍是全站", async () => {
    const admin = await createUser(context, "名单管理员");
    const newcomer = await createUser(context, "新同事");
    const stranger = await createUser(context, "没加进来的人");
    const project = await json<ProjectDto>(admin, "POST", "/v2/projects", { name: "名单项目" }, 201);
    expect(project.myRole).toBe("admin");
    const base = `/v2/projects/${project.id}/members`;

    // 新同事还不在任何项目里：项目列表为空、这个项目 404。
    expect((await json<ListProjectsResponse>(newcomer, "GET", "/v2/projects")).items.map((item) => item.id)).not.toContain(project.id);
    expect((await inject(newcomer, "GET", `/v2/projects/${project.id}`)).statusCode).toBe(404);

    const added = await json<ProjectMemberDto>(admin, "POST", base, { userId: newcomer.id, role: "member" }, 201);
    expect(added).toMatchObject({
      userId: newcomer.id,
      displayName: "新同事",
      role: "member",
      addedBy: { id: admin.id, displayName: "名单管理员" },
    });
    expect(added.loginName).toMatch(/^user-/u);
    expect(added.addedAt).toBe(added.updatedAt);
    const viewed = await json<ProjectDto>(newcomer, "GET", `/v2/projects/${project.id}`);
    expect(viewed.myRole).toBe("member");
    expect((await json<ListProjectsResponse>(newcomer, "GET", "/v2/projects")).items).toEqual([expect.objectContaining({ id: project.id, myRole: "member" })]);

    // 重复加：改角色，回 200，记 role_changed；角色一样时什么都不记。
    const promoted = await json<ProjectMemberDto>(admin, "POST", base, { userId: newcomer.id, role: "admin" }, 200);
    expect(promoted).toMatchObject({ role: "admin", addedAt: added.addedAt });
    const auditBefore = await auditCount();
    await json(admin, "POST", base, { userId: newcomer.id, role: "admin" }, 200);
    expect(await auditCount()).toBe(auditBefore);
    expect((await json<ProjectDto>(newcomer, "GET", `/v2/projects/${project.id}`)).myRole).toBe("admin");

    const list = await json<ListProjectMembersResponse>(newcomer, "GET", base);
    expect(list.items.map((item) => [item.userId, item.role])).toEqual([
      [admin.id, "admin"],
      [newcomer.id, "admin"],
    ]);
    expect(list.items[0]?.addedBy).toEqual({ id: admin.id, displayName: "名单管理员" });

    const missingUser = await inject(admin, "POST", base, { userId: randomUUID(), role: "member" });
    expect(missingUser.statusCode).toBe(404);
    expect(errorOf(missingUser)).toEqual({ code: "NOT_FOUND", message: "User not found" });
    expect((await inject(admin, "POST", base, { userId: newcomer.id, role: "guest" })).statusCode).toBe(400);
    expect((await inject(admin, "PATCH", `${base}/${stranger.id}`, { role: "admin" })).statusCode).toBe(404);
    expect((await inject(admin, "DELETE", `${base}/${stranger.id}`)).statusCode).toBe(404);

    // 「添加成员」搜索要全站用户（K7）：不在项目里的人也在。
    const users = await json<ListUsersResponse>(admin, "GET", "/v2/users");
    expect(users.items.map((item) => item.id)).toEqual(expect.arrayContaining([admin.id, newcomer.id, stranger.id]));
    // 带登录名：按显示名或登录名都能搜到（需求 4.1）。
    expect(users.items.every((item) => typeof item.loginName === "string" && item.loginName !== "")).toBe(true);

    // 活动：加入、改角色写进项目的成员变动记录（resourceType=project_member 时返回），默认的项目动态不含它们。
    const memberAudit = await json<ListAuditResponse>(admin, "GET", `/v2/audit?projectId=${project.id}&resourceType=project_member`);
    expect(memberAudit.items.map((item) => [item.action, item.resourceId, item.before?.["role"] ?? null, item.after?.["role"] ?? null])).toEqual([
      ["project_member.role_changed", newcomer.id, "member", "admin"],
      ["project_member.added", newcomer.id, null, "member"],
    ]);
    const projectAudit = await json<ListAuditResponse>(admin, "GET", `/v2/audit?projectId=${project.id}`);
    expect(projectAudit.items.map((item) => item.action)).toEqual(["project.created"]);
  });

  it("最后一位管理员不能退出、降级、被移除（409 PROJECT_LAST_ADMIN）；先指定另一位管理员后可以；同时互相降级只成一个", async () => {
    const first = await createUser(context, "唯一管理员");
    const second = await createUser(context, "后来的管理员");
    const project = await createProject(context, first, "交接项目", [second]);
    const base = `/v2/projects/${project.id}/members`;
    const lastAdmin = { code: "PROJECT_LAST_ADMIN", message: "A project needs at least one admin. Make someone else an admin first" };

    for (const [method, url, payload] of [
      ["DELETE", `${base}/${first.id}`, undefined],
      ["PATCH", `${base}/${first.id}`, { role: "member" }],
      ["POST", base, { userId: first.id, role: "member" }],
    ] as Array<[Method, string, unknown]>) {
      const response = await inject(first, method, url, payload);
      expect(response.statusCode, `${method} ${url}`).toBe(409);
      expect(errorOf(response)).toEqual(lastAdmin);
    }
    // 成员自己退出不受限制（不是管理员）——这里先不退，后面用。
    await json(first, "PATCH", `${base}/${second.id}`, { role: "admin" });

    // 两位管理员同时把对方降级：按项目依次判断，只有一个成功，项目里始终至少一位管理员。
    const results = await Promise.all([
      inject(first, "PATCH", `${base}/${second.id}`, { role: "member" }),
      inject(second, "PATCH", `${base}/${first.id}`, { role: "member" }),
    ]);
    expect(results.map((result) => result.statusCode).sort()).toEqual([200, 409]);
    const admins = (await context.pool.query("SELECT user_id FROM project_members WHERE project_id = $1 AND role = 'admin'", [project.id])).rows;
    expect(admins).toHaveLength(1);
    const remainingAdminId = (admins[0] as { user_id: string }).user_id;
    const remaining = remainingAdminId === first.id ? first : second;
    const demoted = remaining === first ? second : first;

    // 指定接替者后，原来的管理员可以退出；退出后立刻看不到项目。
    await json(remaining, "PATCH", `${base}/${demoted.id}`, { role: "admin" });
    expect((await inject(remaining, "DELETE", `${base}/${remaining.id}`)).statusCode).toBe(204);
    expect((await inject(remaining, "GET", `/v2/projects/${project.id}`)).statusCode).toBe(404);
    expect((await json<ListProjectsResponse>(remaining, "GET", "/v2/projects")).items.map((item) => item.id)).not.toContain(project.id);
    const left = await json<ListAuditResponse>(demoted, "GET", `/v2/audit?projectId=${project.id}&resourceType=project_member`);
    expect(left.items[0]).toMatchObject({ action: "project_member.left", resourceId: remaining.id, actor: { id: remaining.id } });
  });
});

describe("边界：id 大小写、并发开共享、提交后的通知出错", () => {
  it("路径里的 id 写成大写：守卫照常认，「是不是自己」不判错，事件里的项目 id 与库里一致", async () => {
    const admin = await createUser(context, "大写管理员");
    const plain = await createUser(context, "大写成员");
    const project = await createProject(context, admin, "大写项目", [plain]);
    const upper = project.id.toUpperCase();
    const published: Array<{ type: string; projectId: string; userId?: string }> = [];
    const unsubscribe = context.events.subscribe((event) => published.push(event));
    try {
      expect((await json<ProjectDto>(plain, "GET", `/v2/projects/${upper}`)).id).toBe(project.id);
      await json(plain, "PUT", `/v2/projects/${upper}/ai-rules`, { content: "- 大写路径存的规范" });
      expect(published.filter((event) => event.type === "ai_rules.changed").map((event) => event.projectId)).toEqual([project.id]);
      // 成员用大写的自己的 id 退出：按退出处理（不是「移除别人要管理员」）。
      expect((await inject(plain, "DELETE", `/v2/projects/${upper}/members/${plain.id.toUpperCase()}`)).statusCode).toBe(204);
      expect(published.filter((event) => event.type === "project.members_changed").map((event) => [event.projectId, event.userId])).toEqual([[project.id, plain.id]]);
      const audit = await json<ListAuditResponse>(admin, "GET", `/v2/audit?projectId=${project.id}&resourceType=project_member`);
      expect(audit.items[0]).toMatchObject({ action: "project_member.left", resourceId: plain.id });
      // 管理员用大写 id 把他加回来：事件里是库里的 id。
      published.length = 0;
      await json(admin, "POST", `/v2/projects/${upper}/members`, { userId: plain.id.toUpperCase(), role: "member" }, 201);
      expect(published.filter((event) => event.type === "project.members_changed").map((event) => [event.projectId, event.userId])).toEqual([[project.id, plain.id]]);
    } finally {
      unsubscribe();
    }
  });

  it("开共享与处理申请在事务里再确认所有者仍是成员：已不是成员时 404，不留开着的共享", async () => {
    const admin = await createUser(context, "共享边界管理员");
    const owner = await createUser(context, "共享边界所有者");
    const asker = await createUser(context, "共享边界申请人");
    const project = await createProject(context, admin, "共享边界项目", [owner, asker]);
    const room = await defaultRoom(context, admin, project.id);
    const agent = await registerAgent(context, owner);
    expect((await inject(admin, "DELETE", `/v2/projects/${project.id}/members/${owner.id}`)).statusCode).toBe(204);
    // 绕过访问守卫直接调服务（模拟守卫判断之后、事务之前他被移出）。
    await expect(context.rooms.shares.open(owner.id, room.id, { agentId: agent.id, duration: "until_closed" })).rejects.toMatchObject({
      statusCode: 404,
      message: "Room not found",
    });
    const request = await json<AgentShareRequestDto>(asker, "POST", `/v2/rooms/${room.id}/share-requests`, { agentId: agent.id }, 201);
    await expect(context.rooms.shares.resolveRequest(owner.id, request.id, { action: "accept" })).rejects.toMatchObject({
      statusCode: 404,
      message: "Share request not found",
    });
    expect(await context.pool.query("SELECT 1 FROM agent_shares WHERE agent_id = $1", [agent.id])).toMatchObject({ rowCount: 0 });
  });

  it("移除成员后生成级联事件出错：只记日志，移除照常 204", async () => {
    const admin = await createUser(context, "通知管理员");
    const owner = await createUser(context, "通知所有者");
    const project = await createProject(context, admin, "通知项目", [owner]);
    const room = await defaultRoom(context, admin, project.id);
    const agent = await registerAgent(context, owner);
    await openShare(context, owner, room.id, agent.id);
    const failing = vi.spyOn(context.rooms.shares, "departureEvents").mockRejectedValueOnce(new Error("event build failed"));
    try {
      expect((await inject(admin, "DELETE", `/v2/projects/${project.id}/members/${owner.id}`)).statusCode).toBe(204);
    } finally {
      failing.mockRestore();
    }
    expect(await context.pool.query("SELECT 1 FROM project_members WHERE project_id = $1 AND user_id = $2", [project.id, owner.id])).toMatchObject({ rowCount: 0 });
    expect(await context.pool.query("SELECT 1 FROM agent_shares WHERE agent_id = $1 AND closed_at IS NULL", [agent.id])).toMatchObject({ rowCount: 0 });
  });
});

describe("跨项目的接口只含自己所在的项目（K6）", () => {
  it("项目列表、按 id 批量取需求、活动、Agent 任务列表", async () => {
    const alice = await createUser(context, "跨项目甲");
    const carol = await createUser(context, "跨项目乙");
    const projectA = await createProject(context, alice, "跨项目 A");
    const projectB = await createProject(context, carol, "跨项目 B");
    const requirementA = await createRequirement(context, alice, projectA.id, { title: "A 的需求" });
    const requirementB = await createRequirement(context, carol, projectB.id, { title: "B 的需求" });

    const carolProjects = await json<ListProjectsResponse>(carol, "GET", "/v2/projects?includeArchived=true");
    expect(carolProjects.items.map((item) => [item.id, item.myRole])).toEqual([[projectB.id, "admin"]]);

    const ids = `${requirementA.id},${requirementB.id}`;
    expect((await json<{ items: RequirementDto[] }>(carol, "GET", `/v2/requirements?ids=${ids}`)).items.map((item) => item.id)).toEqual([requirementB.id]);
    expect((await json<{ items: RequirementDto[] }>(alice, "GET", `/v2/requirements?ids=${ids}`)).items.map((item) => item.id)).toEqual([requirementA.id]);

    const carolAudit = await json<ListAuditResponse>(carol, "GET", "/v2/audit?limit=100");
    const auditProjects = await context.pool.query<{ project_id: string }>("SELECT DISTINCT project_id FROM audit_logs WHERE id = ANY($1::uuid[])", [
      carolAudit.items.map((item) => item.id),
    ]);
    expect(auditProjects.rows.map((row) => row.project_id)).toEqual([projectB.id]);
    // 带上不是自己所在的项目：空页，与项目不存在时一样。
    expect((await json<ListAuditResponse>(carol, "GET", `/v2/audit?projectId=${projectA.id}`)).items).toEqual([]);
    expect((await json<ListAuditResponse>(carol, "GET", `/v2/audit?projectId=${randomUUID()}`)).items).toEqual([]);

    // Agent 任务：A 的讨论里 @ 了 carol 的 Agent（carol 后来被移出 A）：所有者看自己 Agent 的全部；别的非成员看不到。
    const dave = await createUser(context, "跨项目丙");
    await addMember(context, alice, projectA.id, carol);
    const agent = await registerAgent(context, carol);
    const room = await defaultRoom(context, alice, projectA.id);
    await openShare(context, carol, room.id, agent.id);
    const run = (await sendMessage(context, alice, room.id, { body: "@Codex 看看", mentions: [{ kind: "agent", id: agent.id }] })).runs[0]!;
    expect((await json<ListAgentRunsResponse>(dave, "GET", `/v2/agent-runs?agentId=${agent.id}`)).items).toEqual([]);
    expect((await json<ListAgentRunsResponse>(alice, "GET", `/v2/agent-runs?agentId=${agent.id}`)).items.map((item) => item.id)).toEqual([run.id]);
    expect((await inject(alice, "DELETE", `/v2/projects/${projectA.id}/members/${carol.id}`)).statusCode).toBe(204);
    expect((await json<ListAgentRunsResponse>(carol, "GET", `/v2/agent-runs?agentId=${agent.id}`)).items.map((item) => item.id)).toEqual([run.id]);
    // 所有者已不在项目里：任务详情照样读得到（本机回写需要），讨论本身读不到。
    expect((await inject(carol, "GET", `/v2/agent-runs/${run.id}`)).statusCode).toBe(200);
    expect((await inject(carol, "GET", `/v2/rooms/${room.id}`)).statusCode).toBe(404);
    expect((await inject(dave, "GET", `/v2/agent-runs/${run.id}`)).statusCode).toBe(404);
  });
});

describe("移出项目的级联（K9、R9）", () => {
  it("关闭他在这个项目讨论里的共享（任务停止、系统消息、事件）、忽略相关的未处理申请；别的项目里的共享不动；他还能把执行中的任务回写为已停止", async () => {
    const admin = await createUser(context, "级联管理员");
    const owner = await createUser(context, "要离开的人");
    const asker = await createUser(context, "提问的人");
    const project = await createProject(context, admin, "级联项目", [owner, asker]);
    const elsewhere = await createProject(context, owner, "他自己的项目");
    const requirement = await createRequirement(context, admin, project.id, { title: "级联需求" });
    const defaultRoomA = await defaultRoom(context, admin, project.id);
    const requirementRoom = await json<RoomDto>(admin, "POST", `/v2/requirements/${requirement.id}/rooms`, { name: "需求讨论", memberIds: [owner.id] }, 201);
    const quietRoom = await json<RoomDto>(admin, "POST", `/v2/requirements/${requirement.id}/rooms`, { name: "没共享的讨论" }, 201);
    const roomB = await defaultRoom(context, owner, elsewhere.id);

    const ownerAgent = await registerAgent(context, owner);
    const adminAgent = await registerAgent(context, admin);
    const shareA = await openShare(context, owner, defaultRoomA.id, ownerAgent.id);
    const reopened = await openShare(context, owner, requirementRoom.id, ownerAgent.id);
    const shareB = await openShare(context, owner, roomB.id, ownerAgent.id);
    const mention = { body: "@Codex 帮忙看看", mentions: [{ kind: "agent", id: ownerAgent.id }] };
    const queued = (await sendMessage(context, asker, defaultRoomA.id, mention)).runs[0]!;
    const running = (await sendMessage(context, asker, requirementRoom.id, mention)).runs[0]!;
    await json(owner, "POST", `/v2/agent-runs/${running.id}/start`);
    const elsewhereRun = (await sendMessage(context, owner, roomB.id, mention)).runs[0]!;
    // 别人申请他的 Agent、他申请别人的 Agent（都还没处理）：移除时都忽略；已处理过的不动。
    const askedOwner = await json<AgentShareRequestDto>(asker, "POST", `/v2/rooms/${quietRoom.id}/share-requests`, { agentId: ownerAgent.id }, 201);
    const ownerAsked = await json<AgentShareRequestDto>(owner, "POST", `/v2/rooms/${defaultRoomA.id}/share-requests`, { agentId: adminAgent.id }, 201);
    const handled = await json<AgentShareRequestDto>(asker, "POST", `/v2/rooms/${defaultRoomA.id}/share-requests`, { agentId: adminAgent.id }, 201);
    await json(admin, "POST", `/v2/share-requests/${handled.id}/resolve`, { action: "ignore" });

    const published: RoomEventDto[] = [];
    const unsubscribe = context.rooms.realtime.subscribe((event) => published.push(event));
    const removed = await inject(admin, "DELETE", `/v2/projects/${project.id}/members/${owner.id}`);
    unsubscribe();
    expect(removed.statusCode, removed.body).toBe(204);

    // 共享：这个项目里的关闭，别的项目的不动。
    const shares = await context.pool.query<{ id: string; closed_at: Date | null }>("SELECT id, closed_at FROM agent_shares WHERE id = ANY($1::uuid[])", [
      [shareA.id, reopened.id, shareB.id],
    ]);
    const closedAt = (id: string) => shares.rows.find((row) => row.id === id)?.closed_at ?? null;
    expect(closedAt(shareA.id)).not.toBeNull();
    expect(closedAt(reopened.id)).not.toBeNull();
    expect(closedAt(shareB.id)).toBeNull();

    // 任务：排队中的停止「共享已关闭」；执行中的请求停止；别的项目的不动。
    const runs = await context.pool.query<{ id: string; status: string; stop_requested: boolean; reason_code: string | null }>(
      "SELECT id, status, stop_requested, reason_code FROM agent_runs WHERE id = ANY($1::uuid[])",
      [[queued.id, running.id, elsewhereRun.id]],
    );
    const run = (id: string) => runs.rows.find((row) => row.id === id);
    expect(run(queued.id)).toMatchObject({ status: "stopped", reason_code: "share_closed" });
    expect(run(running.id)).toMatchObject({ status: "running", stop_requested: true, reason_code: "share_closed" });
    expect(run(elsewhereRun.id)).toMatchObject({ status: "queued", stop_requested: false });

    // 申请：与他有关的未处理申请都忽略。
    const requests = await context.pool.query<{ id: string; status: string; resolved_at: Date | null }>(
      "SELECT id, status, resolved_at FROM agent_share_requests WHERE id = ANY($1::uuid[])",
      [[askedOwner.id, ownerAsked.id, handled.id]],
    );
    expect(Object.fromEntries(requests.rows.map((row) => [row.id, row.status]))).toEqual({
      [askedOwner.id]: "ignored",
      [ownerAsked.id]: "ignored",
      [handled.id]: "ignored",
    });
    expect(requests.rows.every((row) => row.resolved_at !== null)).toBe(true);

    // 系统消息：每个关掉的共享在所在讨论里一条，类型 + 参数，英文兜底正文；作者记为移除他的人（类型为系统）。
    for (const roomId of [defaultRoomA.id, requirementRoom.id]) {
      const messages = await json<ListRoomMessagesResponse>(admin, "GET", `/v2/rooms/${roomId}/messages`);
      const last = messages.items.at(-1)!;
      expect(last).toMatchObject({
        authorKind: "system",
        system: {
          kind: "agent_share_closed",
          params: { agentId: ownerAgent.id, ownerName: "要离开的人", deviceName: "MacBook Pro", agentKind: "codex", reason: "owner_left_project" },
        },
      });
      expect(last.body).toBe("要离开的人's Codex · MacBook Pro is no longer shared here: 要离开的人 is no longer a member of this project");
      const room = await json<RoomDto>(admin, "GET", `/v2/rooms/${roomId}`);
      expect(room.lastMessage?.system?.kind).toBe("agent_share_closed");
    }

    // 事件：系统消息、共享关闭、任务变化、申请被忽略。
    expect(published.filter((event) => event.type === "room.message").map((event) => event.roomId).sort()).toEqual([defaultRoomA.id, requirementRoom.id].sort());
    expect(published.filter((event) => event.type === "room.shares").map((event) => event.share?.id).sort()).toEqual([shareA.id, reopened.id].sort());
    expect(published.filter((event) => event.type === "room.run").map((event) => event.run?.id).sort()).toEqual([queued.id, running.id].sort());
    expect(published.filter((event) => event.type === "room.share_request").map((event) => event.shareRequest?.id).sort()).toEqual(
      [askedOwner.id, ownerAsked.id].sort(),
    );
    expect(published.every((event) => event.projectId === project.id)).toBe(true);

    // 审计：成员移除 + 每个共享的关闭（操作人 = 管理员）。
    const audits = await context.pool.query<{ action: string; actor_id: string; resource_id: string; after_json: Record<string, unknown> | null }>(
      "SELECT action, actor_id, resource_id, after_json FROM audit_logs WHERE project_id = $1 AND action IN ('project_member.removed', 'agent_share.closed') AND actor_id = $2 ORDER BY created_at, id",
      [project.id, admin.id],
    );
    expect(audits.rows.map((row) => row.action).sort()).toEqual(["agent_share.closed", "agent_share.closed", "project_member.removed"]);
    expect(audits.rows.filter((row) => row.action === "agent_share.closed").every((row) => row.after_json?.["closedReason"] === "owner_left_project")).toBe(true);

    // 他立刻看不到项目。往讨论里写内容的回写（进度、回答）不再收：404，讨论里不多一条消息、任务不变。
    expect((await inject(owner, "GET", `/v2/projects/${project.id}`)).statusCode).toBe(404);
    expect((await inject(owner, "GET", `/v2/rooms/${defaultRoomA.id}/messages`)).statusCode).toBe(404);
    const messageCount = async () => (await context.pool.query<{ count: number }>("SELECT count(*)::integer AS count FROM room_messages WHERE room_id = ANY($1::uuid[])", [[defaultRoomA.id, requirementRoom.id]])).rows[0]!.count;
    const messagesBefore = await messageCount();
    const progress = await inject(owner, "POST", `/v2/agent-runs/${running.id}/progress`, { progress: "还在跑" });
    expect(progress.statusCode).toBe(404);
    expect(errorOf(progress)).toEqual({ code: "NOT_FOUND", message: "Agent run not found" });
    const complete = await inject(owner, "POST", `/v2/agent-runs/${running.id}/complete`, { replyBody: "被移出后写的回答", summary: "s", events: [] });
    expect(complete.statusCode).toBe(404);
    expect(await messageCount()).toBe(messagesBefore);
    const stillRunning = await context.pool.query<{ status: string; progress: string | null }>("SELECT status, progress FROM agent_runs WHERE id = $1", [running.id]);
    expect(stillRunning.rows[0]).toEqual({ status: "running", progress: null });
    // 收尾需要的照常（Agent 所有者放行）：看详情（停止请求）、开始（已停止的不再开始）、停止、回写为已停止——不留一直「执行中」的任务。
    expect((await json<AgentRunSummaryDto>(owner, "GET", `/v2/agent-runs/${running.id}`)).stopRequested).toBe(true);
    expect(await json<{ started: boolean; run: AgentRunSummaryDto }>(owner, "POST", `/v2/agent-runs/${queued.id}/start`)).toMatchObject({ started: false, run: { status: "stopped" } });
    expect((await json<AgentRunSummaryDto>(owner, "POST", `/v2/agent-runs/${running.id}/stop`)).stopRequested).toBe(true);
    const finished = await json<AgentRunSummaryDto>(owner, "POST", `/v2/agent-runs/${running.id}/finish`, { status: "stopped", reason: "已停止" });
    expect(finished.status).toBe("stopped");
    expect(await messageCount()).toBe(messagesBefore);
    // 不再是成员：不能再把 Agent 共享进这个项目的讨论；共享在别的项目里照常。
    expect((await inject(owner, "POST", `/v2/rooms/${defaultRoomA.id}/shares`, { agentId: ownerAgent.id, duration: "until_closed" })).statusCode).toBe(404);
    expect(await json<{ items: AgentShareDto[] }>(owner, "GET", `/v2/rooms/${roomB.id}/shares`)).toMatchObject({
      items: [expect.objectContaining({ id: shareB.id, active: true })],
    });

    // 讨论成员名单不再列他（K8：讨论成员 = 加入过且仍在项目里的人）；再被加回来时照旧是讨论成员。
    const roomMembers = async () =>
      (await json<{ items: Array<{ user: { id: string } }> }>(admin, "GET", `/v2/rooms/${requirementRoom.id}/members`)).items.map((item) => item.user.id);
    expect(await roomMembers()).not.toContain(owner.id);
    await addMember(context, admin, project.id, owner);
    expect(await roomMembers()).toContain(owner.id);
  });
});

/** 项目里每种定位方式各一个资源（属于 project）。owner 是 bob（成员）：共享、任务、改动提案都挂在他的 Agent 上。 */
async function projectFixtures(alice: TestUser, bob: TestUser, project: ProjectDto): Promise<Record<ProjectLocator, string>> {
  const requirement = await createRequirement(context, alice, project.id, { title: "守卫需求" });
  const room = await defaultRoom(context, alice, project.id);
  const item = await json<ExternalItemDto>(alice, "POST", `/v2/projects/${project.id}/external-items`, EXTERNAL_ITEM, 201);
  const externalRoom = await json<RoomDto>(alice, "POST", `/v2/external-items/${item.id}/rooms`, { name: "守卫讨论", memberIds: [bob.id] }, 201);
  const agent = await registerAgent(context, bob);
  const share = await openShare(context, bob, externalRoom.id, agent.id);
  const sessionShare = await json<{ id: string }>(
    bob,
    "POST",
    `/v2/rooms/${externalRoom.id}/session-shares`,
    { agentId: agent.id, clientKey: `guard-${randomUUID()}`, name: "守卫会话", listed: true, duration: "until_closed" },
    201,
  );
  const shareCard = (
    await json<{ card: { id: string } }>(
      alice,
      "POST",
      `/v2/rooms/${room.id}/share-cards`,
      {
        clientId: `guard-card-${randomUUID()}`,
        body: "",
        card: {
          kind: "excerpt",
          title: "守卫卡片",
          content: { text: "守卫摘录", roundIndex: 1, role: "agent" },
          sessionLabel: "守卫会话",
          agentKind: "claude-code",
          roundFrom: 1,
          roundTo: 1,
        },
      },
      201,
    )
  ).card;
  const run = (await sendMessage(context, alice, externalRoom.id, { body: "@Codex 补一下", mentions: [{ kind: "agent", id: agent.id }] })).runs[0]!;
  await json(bob, "POST", `/v2/agent-runs/${run.id}/start`);
  const proposal = await json<ChangeProposalDto>(bob, "POST", `/v2/agent-runs/${run.id}/change-proposals`, PROPOSAL, 201);
  const shareRequest = await json<AgentShareRequestDto>(alice, "POST", `/v2/rooms/${room.id}/share-requests`, { agentId: agent.id }, 201);
  const sharedItem = await json<SharedItemDetailDto>(alice, "POST", `/v2/requirements/${requirement.id}/shared-items`, { kind: "handoff", title: "交接", content: HANDOFF }, 201);
  const sha256 = "a".repeat(64);
  const artifactVersion = randomUUID();
  await context.pool.query("INSERT INTO requirement_artifact_versions (id, requirement_id, version_number, published_by) VALUES ($1, $2, 1, $3)", [
    artifactVersion,
    requirement.id,
    alice.id,
  ]);
  const attachment = randomUUID();
  await context.pool.query(
    `INSERT INTO attachments (id, requirement_id, storage_key, file_name, content_type, size_bytes, sha256, uploaded_by)
     VALUES ($1, $2, $3, 'a.txt', 'text/plain', 1, $4, $5)`,
    [attachment, requirement.id, `objects/${attachment.slice(0, 2)}/${attachment}`, sha256, alice.id],
  );
  const commentFile = randomUUID();
  await context.pool.query(
    `INSERT INTO requirement_comment_files (id, requirement_id, file_name, content_type, size_bytes, sha256, storage_key, uploaded_by)
     VALUES ($1, $2, 'a.png', 'image/png', 1, $3, $4, $5)`,
    [commentFile, requirement.id, sha256, `objects/${commentFile.slice(0, 2)}/${commentFile}`, alice.id],
  );
  const roomFile = randomUUID();
  await context.pool.query(
    `INSERT INTO room_files (id, room_id, file_name, content_type, size_bytes, sha256, storage_key, uploaded_by)
     VALUES ($1, $2, 'a.png', 'image/png', 1, $3, $4, $5)`,
    [roomFile, room.id, sha256, `objects/${roomFile.slice(0, 2)}/${roomFile}`, alice.id],
  );
  // 运维账号分配给 bob。
  const opsAccount = await json<{ id: string }>(alice, "POST", `/v2/projects/${project.id}/ops-accounts`, {
    kind: "mysql",
    name: "守卫库",
    environment: "test",
    connection: { host: "10.0.0.1", port: 3306, username: "guard", tls: "off" },
    secret: { password: "guard-secret" },
  }, 201);
  await json(alice, "PUT", `/v2/ops-accounts/${opsAccount.id}/assignments`, { userIds: [bob.id] });
  return {
    project: project.id,
    requirement: requirement.id,
    room: room.id,
    externalItem: item.id,
    artifactVersion,
    attachment,
    commentFile,
    sharedItem: sharedItem.id,
    roomFile,
    agentShare: share.id,
    sessionShare: sessionShare.id,
    roomShareCard: shareCard.id,
    shareRequest: shareRequest.id,
    agentRun: run.id,
    changeProposal: proposal.id,
    opsAccount: opsAccount.id,
  };
}

/** 把路径参数填上：定位参数用给定的 id，其余用合法的占位值（版本号、需求编号、成员 id、确认版文件 id）。 */
function fillParams(url: string, locator: ProjectLocator, resourceId: string, userId: string): string {
  const locatorParam = PROJECT_LOCATORS[locator].param;
  const fallback: Record<string, string> = {
    version: "1",
    number: "1",
    userId,
    fileId: randomUUID(),
    messageId: randomUUID(),
    invitationId: randomUUID(),
  };
  return url.replace(/:([A-Za-z]+)/gu, (_match, name: string) => {
    if (name === locatorParam) return resourceId;
    const value = fallback[name];
    if (value === undefined) throw new Error(`no placeholder for :${name} in ${url}`);
    return value;
  });
}

/** 每张表的内容指纹（按行文本排序后取 md5）：任何插入、更新、删除都会变。 */
async function databaseFingerprint(): Promise<Record<string, string>> {
  const tables = await context.pool.query<{ table_name: string }>(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name",
  );
  const fingerprint: Record<string, string> = {};
  for (const { table_name: table } of tables.rows) {
    const result = await context.pool.query<{ hash: string }>(
      `SELECT md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS hash FROM "${table.replaceAll('"', '""')}" t`,
    );
    fingerprint[table] = result.rows[0]!.hash;
  }
  return fingerprint;
}

async function auditCount(): Promise<number> {
  const result = await context.pool.query<{ count: number }>("SELECT count(*)::integer AS count FROM audit_logs");
  return result.rows[0]!.count;
}

function stubConfig(): RequirementsServiceConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    databaseUrl: "postgresql://unused",
    databasePoolMax: 2,
    databaseConnectionTimeoutMs: 100,
    authSecret: "members-test-secret-at-least-thirty-two-characters",
    authTtlSeconds: 3_600,
    authIssuer: "suduo-requirements-service",
    authAudience: "suduo-local-bff",
    attachmentRoot: "/tmp/suduo-members-test-unused",
    maxAttachmentBytes: 1_024,
    maxAttachmentsPerRequirement: 20,
    allowedAttachmentExtensions: new Set([".txt"]),
    runMigrations: false,
    logger: false,
  };
}
