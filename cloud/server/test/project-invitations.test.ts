import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
  AcceptInvitationResponse,
  CreateProjectInvitationResponse,
  GetProjectInviteLinkResponse,
  InviteLinkPreviewDto,
  JoinByInviteLinkResponse,
  ListAuditResponse,
  ListMyInvitationsResponse,
  ListProjectInvitationsResponse,
  ListProjectMembersResponse,
  ListProjectsResponse,
  ProjectDto,
  ProjectInviteLinkDto,
  RequirementsCursorPage,
  RequirementsEventDto,
  RoomEventDto,
  UserListItemDto,
} from "@suduo/cloud-contracts";
import type { ArtifactVersionService } from "../src/application/artifact-version-service.js";
import type { AttachmentService } from "../src/application/attachment-service.js";
import { AuthService } from "../src/application/auth-service.js";
import type { CollaborationService } from "../src/application/collaboration-service.js";
import { RequirementsEventHub } from "../src/application/event-hub.js";
import type { RequirementsServiceConfig } from "../src/config.js";
import { buildHttpServer } from "../src/http/server.js";
import type { AttachmentStorage } from "../src/infrastructure/attachment-storage.js";
import { UserRepository } from "../src/infrastructure/user-repository.js";
import {
  addMember,
  createProject,
  createRequirement,
  createUser,
  registerAgent,
  setupRoomsTest,
  type RoomsTestContext,
  type TestUser,
} from "./rooms-test-support.js";

/**
 * 项目邀请与全站用户搜索分页（需求 suduo-project-invitations-001，技术设计第八节）：
 * 站内邀请、邀请链接、公开说明页 `/join/:code`、实时事件 `project.invitations_changed`、
 * 成员 `joinMethod`、以及 `GET /v2/users` 搜索与游标分页。
 */

let context: RoomsTestContext;
let baseUrl: string;

beforeAll(async () => {
  context = await setupRoomsTest({ name: "project_invitations" });
  await context.server.listen({ host: "127.0.0.1", port: 0 });
  baseUrl = `http://127.0.0.1:${String((context.server.server.address() as AddressInfo).port)}`;
});

afterAll(async () => {
  await context?.close();
});

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

function inject(user: TestUser | null, method: Method, url: string, payload?: unknown) {
  return context.server.inject({
    method,
    url,
    ...(user === null ? {} : { headers: user.headers }),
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

async function createNamedUser(loginName: string, displayName: string): Promise<TestUser> {
  const id = randomUUID();
  await context.pool.query(
    "INSERT INTO users (id, login_name, display_name, password_hash) VALUES ($1, $2, $3, 'test-password-hash')",
    [id, loginName, displayName],
  );
  return {
    id,
    displayName,
    headers: { authorization: `Bearer ${context.server.jwt.sign({ sub: id, loginName })}` },
  };
}

interface Frame {
  event: string;
  id: string | null;
  data: unknown;
}

class EventStream {
  readonly frames: Frame[] = [];
  private readonly waiters = new Set<() => void>();
  private readonly abort = new AbortController();

  private constructor() {}

  static async open(user: TestUser): Promise<EventStream> {
    const stream = new EventStream();
    const response = await fetch(`${baseUrl}/v2/events`, {
      headers: { authorization: user.headers.authorization },
      signal: stream.abort.signal,
    });
    expect(response.status).toBe(200);
    void stream.pump(response.body!.getReader());
    await stream.waitFor((frame) => frame.event === "ready");
    return stream;
  }

  requirementEvents(): RequirementsEventDto[] {
    return this.frames.filter((frame) => frame.event === "message").map((frame) => frame.data as RequirementsEventDto);
  }

  async waitFor(predicate: (frame: Frame) => boolean, timeoutMs = 5_000): Promise<Frame> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.frames.find(predicate);
      if (found !== undefined) return found;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`timed out waiting for SSE frame; got ${JSON.stringify(this.frames)}`);
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          this.waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, remaining);
        this.waiters.add(wake);
      });
    }
  }

  close(): void {
    this.abort.abort();
  }

  private async pump(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const frame = parseFrame(block);
          if (frame !== null) {
            this.frames.push(frame);
            for (const wake of [...this.waiters]) wake();
          }
          boundary = buffer.indexOf("\n\n");
        }
      }
    } catch {
      // 主动关闭连接忽略。
    }
  }
}

function parseFrame(block: string): Frame | null {
  let event = "message";
  let id: string | null = null;
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (line.startsWith(":") || line.startsWith("retry:")) continue;
    if (line.startsWith("event: ")) event = line.slice("event: ".length);
    else if (line.startsWith("id: ")) id = line.slice("id: ".length);
    else if (line.startsWith("data: ")) data.push(line.slice("data: ".length));
  }
  if (data.length === 0) return null;
  return { event, id, data: JSON.parse(data.join("\n")) as unknown };
}

/** 推一个不带项目的在线状态事件，等每条流都收到它，说明之前的事件已全部送达。 */
async function settle(...streams: EventStream[]): Promise<void> {
  const marker = await createUser(context, "邀请收尾标记");
  const agent = await registerAgent(context, marker);
  for (const stream of streams) {
    await stream.waitFor(
      (frame) =>
        frame.event === "room" &&
        (frame.data as RoomEventDto).type === "agent.presence" &&
        (frame.data as RoomEventDto).agent?.id === agent.id,
    );
  }
}

describe("权限边界：非管理员 403、非成员 404（R1）", () => {
  it("成员调邀请与链接管理接口一律 403；非成员一律 404；未登录 401", async () => {
    const admin = await createUser(context, "权限管理员");
    const plain = await createUser(context, "权限普通成员");
    const outsider = await createUser(context, "权限外人");
    const candidate = await createUser(context, "权限候选人");
    const project = await createProject(context, admin, "权限项目", [plain]);
    const fakeInvitationId = randomUUID();

    const adminRoutes: Array<[Method, string, unknown]> = [
      ["GET", `/v2/projects/${project.id}/invitations`, undefined],
      ["POST", `/v2/projects/${project.id}/invitations`, { userId: candidate.id, role: "member" }],
      ["DELETE", `/v2/projects/${project.id}/invitations/${fakeInvitationId}`, undefined],
      ["GET", `/v2/projects/${project.id}/invite-link`, undefined],
      ["POST", `/v2/projects/${project.id}/invite-link`, undefined],
      ["DELETE", `/v2/projects/${project.id}/invite-link`, undefined],
    ];

    for (const [method, url, payload] of adminRoutes) {
      const asPlain = await inject(plain, method, url, payload);
      expect(asPlain.statusCode, `${method} ${url}`).toBe(403);
      expect(errorOf(asPlain).code).toBe("PROJECT_ADMIN_REQUIRED");

      const asOutsider = await inject(outsider, method, url, payload);
      expect(asOutsider.statusCode, `${method} ${url}`).toBe(404);
      expect(errorOf(asOutsider).code).toBe("NOT_FOUND");

      const unauth = await inject(null, method, url, payload);
      expect(unauth.statusCode, `${method} ${url}`).toBe(401);
    }

    expect((await inject(null, "GET", "/v2/me/invitations")).statusCode).toBe(401);
    expect((await inject(null, "GET", `/v2/invite-links/${"a".repeat(32)}`)).statusCode).toBe(401);
  });
});

describe("站内邀请（4.1、R2、R3、R5、R6、R7、R8）", () => {
  it("发出、合并、接受：接受前看不到项目；接受后立即可见、成员 joinMethod=invitation、审计带 joinMethod", async () => {
    const admin = await createUser(context, "阿明");
    const invitee = await createUser(context, "小林");
    const stranger = await createUser(context, "旁观者");
    const project = await createProject(context, admin, "商城");

    // 现有成员（创建者）joinMethod 默认 direct。
    const initialMembers = await json<ListProjectMembersResponse>(admin, "GET", `/v2/projects/${project.id}/members`);
    expect(initialMembers.items).toEqual([
      expect.objectContaining({ userId: admin.id, role: "admin", joinMethod: "direct" }),
    ]);

    // 1. 发站内邀请（201）。
    const sent = await json<CreateProjectInvitationResponse>(
      admin,
      "POST",
      `/v2/projects/${project.id}/invitations`,
      { userId: invitee.id, role: "member" },
      201,
    );
    expect(sent.alreadyMember).toBe(false);
    if (sent.alreadyMember) throw new Error("expected invitation");
    const inv1 = sent.invitation;
    expect(inv1).toMatchObject({
      projectId: project.id,
      invitee: { id: invitee.id, displayName: "小林" },
      role: "member",
      invitedBy: { id: admin.id, displayName: "阿明" },
      status: "pending",
    });

    // 接受前：项目不在列表、项目接口 404（R2）。
    expect((await json<ListProjectsResponse>(invitee, "GET", "/v2/projects")).items.map((item) => item.id)).not.toContain(project.id);
    expect((await inject(invitee, "GET", `/v2/projects/${project.id}`)).statusCode).toBe(404);

    // 2. 重复邀请合并（200，同一条 id、角色按最新、更新时间更新）。
    const merged = await json<CreateProjectInvitationResponse>(
      admin,
      "POST",
      `/v2/projects/${project.id}/invitations`,
      { userId: invitee.id, role: "admin" },
      200,
    );
    expect(merged.alreadyMember).toBe(false);
    if (merged.alreadyMember) throw new Error("expected merged invitation");
    expect(merged.invitation.id).toBe(inv1.id);
    expect(merged.invitation.role).toBe("admin");
    expect(merged.invitation.updatedAt >= inv1.updatedAt).toBe(true);

    // 管理员列表只有这一条待接受的。
    const adminList = await json<ListProjectInvitationsResponse>(admin, "GET", `/v2/projects/${project.id}/invitations`);
    expect(adminList.items).toHaveLength(1);
    expect(adminList.items[0]).toMatchObject({ id: inv1.id, role: "admin", status: "pending" });

    // 被邀请人的待处理列表看到最新角色。
    const myList = await json<ListMyInvitationsResponse>(invitee, "GET", "/v2/me/invitations");
    expect(myList.items).toEqual([
      expect.objectContaining({
        id: inv1.id,
        project: { id: project.id, name: "商城" },
        role: "admin",
        invitedBy: { id: admin.id, displayName: "阿明" },
      }),
    ]);

    // 3. 别人不能接受或拒绝不是发给自己的邀请（404 INVITATION_INVALID）。
    const otherAccept = await inject(stranger, "POST", `/v2/me/invitations/${inv1.id}/accept`);
    expect(otherAccept.statusCode).toBe(404);
    expect(errorOf(otherAccept).code).toBe("INVITATION_INVALID");
    const otherDecline = await inject(stranger, "POST", `/v2/me/invitations/${inv1.id}/decline`);
    expect(otherDecline.statusCode).toBe(404);
    expect(errorOf(otherDecline).code).toBe("INVITATION_INVALID");

    // 4. 本人接受：成为管理员，立即可见；再次接受 404 INVITATION_INVALID。
    const accepted = await json<AcceptInvitationResponse>(invitee, "POST", `/v2/me/invitations/${inv1.id}/accept`);
    expect(accepted.member).toMatchObject({
      userId: invitee.id,
      role: "admin",
      addedBy: { id: admin.id, displayName: "阿明" },
      joinMethod: "invitation",
    });

    expect((await json<ProjectDto>(invitee, "GET", `/v2/projects/${project.id}`)).myRole).toBe("admin");
    expect((await json<ListProjectsResponse>(invitee, "GET", "/v2/projects")).items.map((item) => item.id)).toContain(project.id);
    expect((await json<ListMyInvitationsResponse>(invitee, "GET", "/v2/me/invitations")).items).toEqual([]);
    expect((await json<ListProjectInvitationsResponse>(admin, "GET", `/v2/projects/${project.id}/invitations`)).items).toEqual([]);

    const reaccept = await inject(invitee, "POST", `/v2/me/invitations/${inv1.id}/accept`);
    expect(reaccept.statusCode).toBe(404);
    expect(errorOf(reaccept).code).toBe("INVITATION_INVALID");

    // 成员变动审计带 joinMethod = invitation。
    const memberAudit = await json<ListAuditResponse>(admin, "GET", `/v2/audit?projectId=${project.id}&resourceType=project_member`);
    expect(memberAudit.items[0]).toMatchObject({
      action: "project_member.added",
      resourceId: invitee.id,
      after: { userId: invitee.id, displayName: "小林", role: "admin", joinMethod: "invitation" },
    });

    // 5. 对已是成员的人发邀请：返回 alreadyMember: true，不建邀请。
    const already = await json<CreateProjectInvitationResponse>(
      admin,
      "POST",
      `/v2/projects/${project.id}/invitations`,
      { userId: invitee.id, role: "member" },
      200,
    );
    expect(already.alreadyMember).toBe(true);
    if (!already.alreadyMember) throw new Error("expected alreadyMember");
    expect(already.member.role).toBe("admin");
    expect((await json<ListProjectInvitationsResponse>(admin, "GET", `/v2/projects/${project.id}/invitations`)).items).toEqual([]);

    // 用户不存在 404 NOT_FOUND。
    const missing = await inject(admin, "POST", `/v2/projects/${project.id}/invitations`, {
      userId: randomUUID(),
      role: "member",
    });
    expect(missing.statusCode).toBe(404);
    expect(errorOf(missing).code).toBe("NOT_FOUND");
  });

  it("撤回、拒绝、再邀请、期间被直接添加、移出后再邀请、项目归档与恢复（R3、R7、R8）", async () => {
    const admin = await createUser(context, "流程管理员");
    const u1 = await createUser(context, "被撤回的人");
    const u2 = await createUser(context, "拒绝的人");
    const u3 = await createUser(context, "先被直接加的人");
    const u4 = await createUser(context, "归档测试人");
    const project = await createProject(context, admin, "邀请边界项目");

    // 撤回：204，重复撤回也 204；撤回后不能接受（404 INVITATION_INVALID）；不出现在任何列表。
    const sent1 = await json<CreateProjectInvitationResponse>(
      admin,
      "POST",
      `/v2/projects/${project.id}/invitations`,
      { userId: u1.id, role: "member" },
      201,
    );
    if (sent1.alreadyMember) throw new Error("unexpected");
    expect((await inject(admin, "DELETE", `/v2/projects/${project.id}/invitations/${sent1.invitation.id}`)).statusCode).toBe(204);
    expect((await inject(admin, "DELETE", `/v2/projects/${project.id}/invitations/${sent1.invitation.id}`)).statusCode).toBe(204);
    expect((await inject(admin, "DELETE", `/v2/projects/${project.id}/invitations/${randomUUID()}`)).statusCode).toBe(204);
    const acceptRevoked = await inject(u1, "POST", `/v2/me/invitations/${sent1.invitation.id}/accept`);
    expect(acceptRevoked.statusCode).toBe(404);
    expect(errorOf(acceptRevoked).code).toBe("INVITATION_INVALID");
    expect((await json<ListProjectInvitationsResponse>(admin, "GET", `/v2/projects/${project.id}/invitations`)).items).toEqual([]);

    // 拒绝：204，管理员列表看到 declined，本人列表消失；拒绝后接受 404 INVITATION_INVALID；可再邀请一次。
    const sent2 = await json<CreateProjectInvitationResponse>(
      admin,
      "POST",
      `/v2/projects/${project.id}/invitations`,
      { userId: u2.id, role: "member" },
      201,
    );
    if (sent2.alreadyMember) throw new Error("unexpected");
    expect((await inject(u2, "POST", `/v2/me/invitations/${sent2.invitation.id}/decline`)).statusCode).toBe(204);
    expect((await json<ListMyInvitationsResponse>(u2, "GET", "/v2/me/invitations")).items).toEqual([]);
    const afterDecline = await json<ListProjectInvitationsResponse>(admin, "GET", `/v2/projects/${project.id}/invitations`);
    expect(afterDecline.items).toEqual([expect.objectContaining({ id: sent2.invitation.id, status: "declined" })]);
    const acceptDeclined = await inject(u2, "POST", `/v2/me/invitations/${sent2.invitation.id}/accept`);
    expect(acceptDeclined.statusCode).toBe(404);
    expect(errorOf(acceptDeclined).code).toBe("INVITATION_INVALID");

    // 拒绝后再邀请：新建 pending（201），管理员列表只显示最新的 pending。
    const resent2 = await json<CreateProjectInvitationResponse>(
      admin,
      "POST",
      `/v2/projects/${project.id}/invitations`,
      { userId: u2.id, role: "member" },
      201,
    );
    if (resent2.alreadyMember) throw new Error("unexpected");
    expect(resent2.invitation.id).not.toBe(sent2.invitation.id);
    const afterResend = await json<ListProjectInvitationsResponse>(admin, "GET", `/v2/projects/${project.id}/invitations`);
    expect(afterResend.items.filter((item) => item.invitee.id === u2.id)).toEqual([
      expect.objectContaining({ id: resent2.invitation.id, status: "pending" }),
    ]);

    // 接受后移出，再被邀请并接受（R8）。
    await json(u2, "POST", `/v2/me/invitations/${resent2.invitation.id}/accept`);
    expect((await inject(admin, "DELETE", `/v2/projects/${project.id}/members/${u2.id}`)).statusCode).toBe(204);
    const reinviteAfterRemove = await json<CreateProjectInvitationResponse>(
      admin,
      "POST",
      `/v2/projects/${project.id}/invitations`,
      { userId: u2.id, role: "member" },
      201,
    );
    if (reinviteAfterRemove.alreadyMember) throw new Error("unexpected");
    await json(u2, "POST", `/v2/me/invitations/${reinviteAfterRemove.invitation.id}/accept`);

    // 期间已被直接添加为 member：待接受的 admin 邀请在同一事务里被撤回，被移出后不能靠旧邀请重入或提权。
    const sent3 = await json<CreateProjectInvitationResponse>(
      admin,
      "POST",
      `/v2/projects/${project.id}/invitations`,
      { userId: u3.id, role: "admin" },
      201,
    );
    if (sent3.alreadyMember) throw new Error("unexpected");
    await addMember(context, admin, project.id, u3, "member");
    expect((await json<ListMyInvitationsResponse>(u3, "GET", "/v2/me/invitations")).items).toEqual([]);
    expect((await inject(admin, "DELETE", `/v2/projects/${project.id}/members/${u3.id}`)).statusCode).toBe(204);
    const acceptAfterRemove = await inject(u3, "POST", `/v2/me/invitations/${sent3.invitation.id}/accept`);
    expect(acceptAfterRemove.statusCode).toBe(404);
    expect(errorOf(acceptAfterRemove).code).toBe("INVITATION_INVALID");
    const invAudit = await context.pool.query<{
      actor_id: string;
      action: string;
      resource_id: string;
      before_json: Record<string, unknown>;
      after_json: Record<string, unknown>;
    }>(
      "SELECT actor_id, action, resource_id, before_json, after_json FROM audit_logs WHERE project_id = $1 AND resource_type = 'project_invitation' AND resource_id = $2 AND action = 'project_invitation.revoked'",
      [project.id, sent3.invitation.id],
    );
    expect(invAudit.rows).toEqual([
      expect.objectContaining({
        actor_id: admin.id,
        action: "project_invitation.revoked",
        resource_id: sent3.invitation.id,
        before_json: expect.objectContaining({ inviteeId: u3.id, role: "admin", status: "pending" }),
        after_json: expect.objectContaining({ inviteeId: u3.id, role: "admin", status: "revoked" }),
      }),
    ]);

    // 项目归档后：待接受邀请不在 /v2/me/invitations，接受和拒绝都 404 INVITATION_INVALID；
    // 已归档项目不能发新邀请、不能生成邀请链接（409 PROJECT_ARCHIVED）；恢复项目后原待接受邀请恢复有效（R7）。
    const sent4 = await json<CreateProjectInvitationResponse>(
      admin,
      "POST",
      `/v2/projects/${project.id}/invitations`,
      { userId: u4.id, role: "member" },
      201,
    );
    if (sent4.alreadyMember) throw new Error("unexpected");
    await json<ProjectDto>(admin, "PATCH", `/v2/projects/${project.id}`, { isArchived: true });
    expect((await json<ListMyInvitationsResponse>(u4, "GET", "/v2/me/invitations")).items).toEqual([]);
    expect(errorOf(await inject(u4, "POST", `/v2/me/invitations/${sent4.invitation.id}/accept`)).code).toBe("INVITATION_INVALID");
    expect(errorOf(await inject(u4, "POST", `/v2/me/invitations/${sent4.invitation.id}/decline`)).code).toBe("INVITATION_INVALID");

    const sendWhileArchived = await inject(admin, "POST", `/v2/projects/${project.id}/invitations`, {
      userId: u3.id,
      role: "member",
    });
    expect(sendWhileArchived.statusCode).toBe(409);
    expect(errorOf(sendWhileArchived).code).toBe("PROJECT_ARCHIVED");

    const linkWhileArchived = await inject(admin, "POST", `/v2/projects/${project.id}/invite-link`);
    expect(linkWhileArchived.statusCode).toBe(409);
    expect(errorOf(linkWhileArchived).code).toBe("PROJECT_ARCHIVED");

    // 恢复项目后待接受邀请恢复有效，且归档期间被拒的邀请与链接均未落库。
    await json<ProjectDto>(admin, "PATCH", `/v2/projects/${project.id}`, { isArchived: false });
    expect((await json<GetProjectInviteLinkResponse>(admin, "GET", `/v2/projects/${project.id}/invite-link`)).link).toBeNull();
    expect((await json<ListMyInvitationsResponse>(u3, "GET", "/v2/me/invitations")).items).toEqual([]);
    expect((await json<ListMyInvitationsResponse>(u4, "GET", "/v2/me/invitations")).items.map((item) => item.id)).toContain(
      sent4.invitation.id,
    );
    const acceptedAfterRestore = await json<AcceptInvitationResponse>(u4, "POST", `/v2/me/invitations/${sent4.invitation.id}/accept`);
    expect(acceptedAfterRestore.member).toMatchObject({ userId: u4.id, role: "member", joinMethod: "invitation" });
  });

  it("成为成员（直接添加 / 链接加入）或离开项目时撤回待接受邀请，写审计并推 project.invitations_changed", async () => {
    const admin = await createUser(context, "撤回联动管理员");
    const directUser = await createUser(context, "直接加成员");
    const linkUser = await createUser(context, "链接加成员");
    const leavingUser = await createUser(context, "离开项目的成员");
    const project = await createProject(context, admin, "撤回联动项目", [leavingUser]);

    const adminStream = await EventStream.open(admin);
    const directStream = await EventStream.open(directUser);
    const linkStream = await EventStream.open(linkUser);
    const leavingStream = await EventStream.open(leavingUser);
    const invEvents = (stream: EventStream) =>
      stream.requirementEvents().filter((event) => event.type === "project.invitations_changed" && event.projectId === project.id);

    try {
      // 1. 直接添加：admin 邀请 directUser 为 admin → 直接添加为 member → 撤回邀请并推事件 → 移出后 accept 得 404。
      const sentDirect = await json<CreateProjectInvitationResponse>(
        admin,
        "POST",
        `/v2/projects/${project.id}/invitations`,
        { userId: directUser.id, role: "admin" },
        201,
      );
      if (sentDirect.alreadyMember) throw new Error("unexpected");
      await addMember(context, admin, project.id, directUser, "member");
      await settle(adminStream, directStream);
      expect(invEvents(directStream).map((event) => event.userId)).toEqual([directUser.id, directUser.id]);
      expect((await inject(admin, "DELETE", `/v2/projects/${project.id}/members/${directUser.id}`)).statusCode).toBe(204);
      const acceptDirect = await inject(directUser, "POST", `/v2/me/invitations/${sentDirect.invitation.id}/accept`);
      expect(acceptDirect.statusCode).toBe(404);
      expect(errorOf(acceptDirect).code).toBe("INVITATION_INVALID");

      // 2. 通过链接加入：admin 邀请 linkUser 为 admin → linkUser 通过链接加入成为 member → 撤回邀请（actor 为 linkUser）并推事件 → 移出后 accept 得 404。
      const link = await json<ProjectInviteLinkDto>(admin, "POST", `/v2/projects/${project.id}/invite-link`, undefined, 201);
      const sentLink = await json<CreateProjectInvitationResponse>(
        admin,
        "POST",
        `/v2/projects/${project.id}/invitations`,
        { userId: linkUser.id, role: "admin" },
        201,
      );
      if (sentLink.alreadyMember) throw new Error("unexpected");
      const joined = await json<JoinByInviteLinkResponse>(linkUser, "POST", `/v2/invite-links/${link.code}/join`);
      expect(joined.joined).toBe(true);
      expect(joined.member.role).toBe("member");
      await settle(adminStream, linkStream);
      expect(invEvents(linkStream).map((event) => event.userId)).toEqual([linkUser.id, linkUser.id]);
      const linkRevokeAudit = await context.pool.query<{
        actor_id: string;
        action: string;
        resource_id: string;
      }>(
        "SELECT actor_id, action, resource_id FROM audit_logs WHERE project_id = $1 AND resource_type = 'project_invitation' AND resource_id = $2 AND action = 'project_invitation.revoked'",
        [project.id, sentLink.invitation.id],
      );
      expect(linkRevokeAudit.rows).toEqual([
        expect.objectContaining({
          actor_id: linkUser.id,
          action: "project_invitation.revoked",
          resource_id: sentLink.invitation.id,
        }),
      ]);
      expect((await inject(admin, "DELETE", `/v2/projects/${project.id}/members/${linkUser.id}`)).statusCode).toBe(204);
      const acceptLink = await inject(linkUser, "POST", `/v2/me/invitations/${sentLink.invitation.id}/accept`);
      expect(acceptLink.statusCode).toBe(404);
      expect(errorOf(acceptLink).code).toBe("INVITATION_INVALID");

      // 3. 离开项目：若成员在库里残留待接受邀请，移除时同一事务撤回并推带 userId 的事件，移出后 accept 得 404。
      const staleInvId = randomUUID();
      await context.pool.query(
        "INSERT INTO project_invitations (id, project_id, invitee_id, role, invited_by, status) VALUES ($1, $2, $3, 'admin', $4, 'pending')",
        [staleInvId, project.id, leavingUser.id, admin.id],
      );
      const beforeLeaveCount = invEvents(leavingStream).length;
      expect((await inject(admin, "DELETE", `/v2/projects/${project.id}/members/${leavingUser.id}`)).statusCode).toBe(204);
      await settle(adminStream, leavingStream);
      expect(invEvents(leavingStream).slice(beforeLeaveCount).map((event) => event.userId)).toEqual([leavingUser.id]);
      const leaveRevokeAudit = await context.pool.query<{ actor_id: string; action: string; resource_id: string }>(
        "SELECT actor_id, action, resource_id FROM audit_logs WHERE project_id = $1 AND resource_type = 'project_invitation' AND resource_id = $2 AND action = 'project_invitation.revoked'",
        [project.id, staleInvId],
      );
      expect(leaveRevokeAudit.rows).toEqual([
        expect.objectContaining({
          actor_id: admin.id,
          action: "project_invitation.revoked",
          resource_id: staleInvId,
        }),
      ]);
      const acceptLeft = await inject(leavingUser, "POST", `/v2/me/invitations/${staleInvId}/accept`);
      expect(acceptLeft.statusCode).toBe(404);
      expect(errorOf(acceptLeft).code).toBe("INVITATION_INVALID");
    } finally {
      adminStream.close();
      directStream.close();
      linkStream.close();
      leavingStream.close();
    }
  });
});

describe("邀请链接与公开说明页（4.2、R3、R4、R5、R6、R7）", () => {
  it("生成、预览、多人以 member 加入、joinedCount、已是成员不改角色、重新生成与作废、项目归档", async () => {
    const admin = await createUser(context, "链接管理员");
    const u1 = await createUser(context, "老周");
    const u2 = await createUser(context, "老吴");
    const u3 = await createUser(context, "老郑");
    const project = await createProject(context, admin, "链接项目");

    // 初始无有效链接。
    expect(await json<GetProjectInviteLinkResponse>(admin, "GET", `/v2/projects/${project.id}/invite-link`)).toEqual({
      link: null,
    });
    // 无链接时 DELETE 照常 204。
    expect((await inject(admin, "DELETE", `/v2/projects/${project.id}/invite-link`)).statusCode).toBe(204);

    // 1. 生成链接（32 字节随机数 base64url = 43 位）。
    const link1 = await json<ProjectInviteLinkDto>(admin, "POST", `/v2/projects/${project.id}/invite-link`, undefined, 201);
    expect(link1.code).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(link1.joinedCount).toBe(0);
    expect(link1.createdBy).toEqual({ id: admin.id, displayName: "链接管理员" });
    expect((await json<GetProjectInviteLinkResponse>(admin, "GET", `/v2/projects/${project.id}/invite-link`)).link).toEqual(link1);

    // 2. 预览与加入：一律以 member 加入，多人可用，joinedCount 正确。
    const preview1 = await json<InviteLinkPreviewDto>(u1, "GET", `/v2/invite-links/${link1.code}`);
    expect(preview1).toEqual({
      project: { id: project.id, name: "链接项目" },
      invitedBy: { id: admin.id, displayName: "链接管理员" },
      alreadyMember: false,
    });
    expect((await inject(u1, "GET", `/v2/projects/${project.id}`)).statusCode).toBe(404);

    const joined1 = await json<JoinByInviteLinkResponse>(u1, "POST", `/v2/invite-links/${link1.code}/join`);
    expect(joined1).toMatchObject({
      joined: true,
      member: {
        userId: u1.id,
        role: "member",
        addedBy: { id: admin.id, displayName: "链接管理员" },
        joinMethod: "link",
      },
    });
    expect((await json<ProjectDto>(u1, "GET", `/v2/projects/${project.id}`)).myRole).toBe("member");

    const joined2 = await json<JoinByInviteLinkResponse>(u2, "POST", `/v2/invite-links/${link1.code}/join`);
    expect(joined2.joined).toBe(true);
    expect(joined2.member.role).toBe("member");
    expect(joined2.member.joinMethod).toBe("link");

    // 链接 joinedCount = 2。
    const currentLink = await json<GetProjectInviteLinkResponse>(admin, "GET", `/v2/projects/${project.id}/invite-link`);
    expect(currentLink.link?.joinedCount).toBe(2);

    // 审计记 project_member.added 且带 joinMethod: "link"。
    const memberAudit = await json<ListAuditResponse>(admin, "GET", `/v2/audit?projectId=${project.id}&resourceType=project_member`);
    expect(memberAudit.items[0]).toMatchObject({
      action: "project_member.added",
      resourceId: u2.id,
      after: { userId: u2.id, displayName: "老吴", role: "member", joinMethod: "link" },
    });

    // 已是成员（管理员自己）预览 alreadyMember: true，点加入返回 joined: false、角色不变、joinedCount 不变。
    const adminPreview = await json<InviteLinkPreviewDto>(admin, "GET", `/v2/invite-links/${link1.code}`);
    expect(adminPreview.alreadyMember).toBe(true);
    const adminJoin = await json<JoinByInviteLinkResponse>(admin, "POST", `/v2/invite-links/${link1.code}/join`);
    expect(adminJoin.joined).toBe(false);
    expect(adminJoin.member.role).toBe("admin");
    expect((await json<GetProjectInviteLinkResponse>(admin, "GET", `/v2/projects/${project.id}/invite-link`)).link?.joinedCount).toBe(2);

    // 3. 重新生成：旧码立刻失效（404 INVITE_LINK_INVALID），新码可用且 joinedCount=0。
    const link2 = await json<ProjectInviteLinkDto>(admin, "POST", `/v2/projects/${project.id}/invite-link`, undefined, 201);
    expect(link2.id).not.toBe(link1.id);
    expect(link2.code).not.toBe(link1.code);
    expect(link2.joinedCount).toBe(0);
    expect(errorOf(await inject(u3, "GET", `/v2/invite-links/${link1.code}`)).code).toBe("INVITE_LINK_INVALID");
    expect(errorOf(await inject(u3, "POST", `/v2/invite-links/${link1.code}/join`)).code).toBe("INVITE_LINK_INVALID");
    expect((await json<InviteLinkPreviewDto>(u3, "GET", `/v2/invite-links/${link2.code}`)).project.id).toBe(project.id);

    // 4. 作废后失效；已通过旧链接加入的成员不受影响。
    expect((await inject(admin, "DELETE", `/v2/projects/${project.id}/invite-link`)).statusCode).toBe(204);
    expect((await json<GetProjectInviteLinkResponse>(admin, "GET", `/v2/projects/${project.id}/invite-link`)).link).toBeNull();
    expect(errorOf(await inject(u3, "GET", `/v2/invite-links/${link2.code}`)).code).toBe("INVITE_LINK_INVALID");
    expect(errorOf(await inject(u3, "POST", `/v2/invite-links/${link2.code}/join`)).code).toBe("INVITE_LINK_INVALID");
    expect((await inject(u1, "GET", `/v2/projects/${project.id}`)).statusCode).toBe(200);

    // 5. 归档项目：链接失效；恢复项目后旧链接仍失效（R7：链接需要重新生成）。
    const link3 = await json<ProjectInviteLinkDto>(admin, "POST", `/v2/projects/${project.id}/invite-link`, undefined, 201);
    await json<ProjectDto>(admin, "PATCH", `/v2/projects/${project.id}`, { isArchived: true });
    expect((await json<GetProjectInviteLinkResponse>(admin, "GET", `/v2/projects/${project.id}/invite-link`)).link).toBeNull();
    expect(errorOf(await inject(u3, "GET", `/v2/invite-links/${link3.code}`)).code).toBe("INVITE_LINK_INVALID");
    expect(errorOf(await inject(u3, "POST", `/v2/invite-links/${link3.code}/join`)).code).toBe("INVITE_LINK_INVALID");
    await json<ProjectDto>(admin, "PATCH", `/v2/projects/${project.id}`, { isArchived: false });
    expect(errorOf(await inject(u3, "POST", `/v2/invite-links/${link3.code}/join`)).code).toBe("INVITE_LINK_INVALID");

    // 6. 非法格式的码在 /v2 报 400，合法格式不存在的码报 404 INVITE_LINK_INVALID。
    expect((await inject(u3, "GET", "/v2/invite-links/short")).statusCode).toBe(400);
    expect(errorOf(await inject(u3, "GET", `/v2/invite-links/${"x".repeat(43)}`)).code).toBe("INVITE_LINK_INVALID");
  });

  it("GET /join/:code：免登录 200 HTML、严格 CSP、文本转义、不含项目内容、无效码同样 200 HTML", async () => {
    const admin = await createUser(context, `<b>"A&B'</b>`);
    const project = await createProject(context, admin, `<script>alert("xss")</script>`);
    await createRequirement(context, admin, project.id, { title: "绝密需求内容-不能出现在公开页" });
    const link = await json<ProjectInviteLinkDto>(admin, "POST", `/v2/projects/${project.id}/invite-link`, undefined, 201);

    // 有效链接：无需登录，200 HTML，转义后的项目名与邀请人、指引与下载地址、严格 CSP、不含项目内容。
    const valid = await inject(null, "GET", `/join/${link.code}`);
    expect(valid.statusCode).toBe(200);
    expect(valid.headers["content-type"]).toContain("text/html");
    expect(valid.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(valid.body).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
    expect(valid.body).toContain("&lt;b&gt;&quot;A&amp;B&#39;&lt;/b&gt;");
    expect(valid.body).not.toContain("<script>alert");
    expect(valid.body).not.toContain("绝密需求内容-不能出现在公开页");
    expect(valid.body).toContain("打开 SuDuo，在登录页或项目切换器里粘贴这个链接");
    expect(valid.body).toContain("https://github.com/wukong988/suduo-workbench/releases");

    // 作废后：200 HTML，显示已失效，不再包含项目名。
    expect((await inject(admin, "DELETE", `/v2/projects/${project.id}/invite-link`)).statusCode).toBe(204);
    const revoked = await inject(null, "GET", `/join/${link.code}`);
    expect(revoked.statusCode).toBe(200);
    expect(revoked.headers["content-type"]).toContain("text/html");
    expect(revoked.body).toContain("已失效");
    expect(revoked.body).not.toContain("xss");

    // 任意无效短码也 200 HTML（不回 JSON 400）。
    const malformed = await inject(null, "GET", "/join/not-a-valid-code");
    expect(malformed.statusCode).toBe(200);
    expect(malformed.headers["content-type"]).toContain("text/html");
    expect(malformed.body).toContain("已失效");
  });

  it("请求日志脱敏：/join/:code 与 /v2/invite-links/:code（含 /join）日志中不出现链接码明文", async () => {
    const admin = await createUser(context, "日志脱敏管理员");
    const joiner = await createUser(context, "日志脱敏加入者");
    const project = await createProject(context, admin, "日志脱敏项目");
    const link = await json<ProjectInviteLinkDto>(admin, "POST", `/v2/projects/${project.id}/invite-link`, undefined, 201);

    const chunks: string[] = [];
    const logStream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(String(chunk));
        callback();
      },
    });
    const loggingConfig: RequirementsServiceConfig = {
      host: "127.0.0.1",
      port: 0,
      databaseUrl: "postgresql://unused",
      databasePoolMax: 4,
      databaseConnectionTimeoutMs: 1_000,
      authSecret: "rooms-test-secret-at-least-thirty-two-characters-long",
      authTtlSeconds: 3_600,
      authIssuer: "suduo-requirements-service",
      authAudience: "suduo-local-bff",
      attachmentRoot: "/tmp/suduo-invite-log-test-unused",
      maxAttachmentBytes: 1_024,
      maxAttachmentsPerRequirement: 100,
      allowedAttachmentExtensions: new Set([".txt"]),
      runMigrations: false,
      logger: true,
    };
    const loggedServer = await buildHttpServer({
      config: loggingConfig,
      database: context.database,
      auth: new AuthService(new UserRepository(context.database)),
      collaboration: {} as CollaborationService,
      attachments: { close: async () => undefined } as unknown as AttachmentService,
      artifactVersions: {} as ArtifactVersionService,
      attachmentStorage: {} as AttachmentStorage,
      events: new RequirementsEventHub(),
      logStream,
    });
    try {
      const joinerToken = loggedServer.jwt.sign({ sub: joiner.id, loginName: "log-joiner" });
      const authHeaders = { authorization: `Bearer ${joinerToken}` };

      expect((await loggedServer.inject({ method: "GET", url: `/join/${link.code}` })).statusCode).toBe(200);
      expect(
        (await loggedServer.inject({ method: "GET", url: `/v2/invite-links/${link.code}`, headers: authHeaders })).statusCode,
      ).toBe(200);
      expect(
        (await loggedServer.inject({ method: "POST", url: `/v2/invite-links/${link.code}/join`, headers: authHeaders })).statusCode,
      ).toBe(200);

      const logOutput = chunks.join("");
      expect(logOutput).toContain("/join/<redacted>");
      expect(logOutput).toContain("/v2/invite-links/<redacted>");
      expect(logOutput).toContain("/v2/invite-links/<redacted>/join");
      expect(logOutput).not.toContain(link.code);
    } finally {
      await loggedServer.close();
    }
  });
});

describe("实时事件 project.invitations_changed（T2）", () => {
  it("站内邀请推给项目成员与被邀请人（还不是成员也收到），不推给旁人；接受与链接加入后立刻生效并推 members_changed", async () => {
    const admin = await createUser(context, "事件管理员");
    const invitee = await createUser(context, "被邀请人");
    const linkJoiner = await createUser(context, "链接加入人");
    const outsider = await createUser(context, "事件旁观者");
    const project = await createProject(context, admin, "事件邀请项目");

    const adminStream = await EventStream.open(admin);
    const inviteeStream = await EventStream.open(invitee);
    const linkJoinerStream = await EventStream.open(linkJoiner);
    const outsiderStream = await EventStream.open(outsider);
    const invEvents = (stream: EventStream) =>
      stream.requirementEvents().filter((event) => event.type === "project.invitations_changed" && event.projectId === project.id);
    const memberEvents = (stream: EventStream) =>
      stream.requirementEvents().filter((event) => event.type === "project.members_changed" && event.projectId === project.id);

    try {
      // 1. 发邀请、合并、撤回：管理员和被邀请人（此时还不是成员）都收到，旁人收不到。
      const sent = await json<CreateProjectInvitationResponse>(
        admin,
        "POST",
        `/v2/projects/${project.id}/invitations`,
        { userId: invitee.id, role: "member" },
        201,
      );
      if (sent.alreadyMember) throw new Error("unexpected");
      await json(admin, "POST", `/v2/projects/${project.id}/invitations`, { userId: invitee.id, role: "admin" }, 200);
      expect((await inject(admin, "DELETE", `/v2/projects/${project.id}/invitations/${sent.invitation.id}`)).statusCode).toBe(204);
      await settle(adminStream, inviteeStream, outsiderStream);

      expect(invEvents(adminStream).map((event) => event.userId)).toEqual([invitee.id, invitee.id, invitee.id]);
      expect(invEvents(inviteeStream).map((event) => event.userId)).toEqual([invitee.id, invitee.id, invitee.id]);
      expect(invEvents(outsiderStream)).toEqual([]);

      // 2. 再发邀请 → 拒绝 → 再发邀请 → 接受：接受后推 members_changed + invitations_changed，且被邀请人立刻收到后续项目事件。
      const sent2 = await json<CreateProjectInvitationResponse>(
        admin,
        "POST",
        `/v2/projects/${project.id}/invitations`,
        { userId: invitee.id, role: "member" },
        201,
      );
      if (sent2.alreadyMember) throw new Error("unexpected");
      expect((await inject(invitee, "POST", `/v2/me/invitations/${sent2.invitation.id}/decline`)).statusCode).toBe(204);
      const sent3 = await json<CreateProjectInvitationResponse>(
        admin,
        "POST",
        `/v2/projects/${project.id}/invitations`,
        { userId: invitee.id, role: "member" },
        201,
      );
      if (sent3.alreadyMember) throw new Error("unexpected");
      await json(invitee, "POST", `/v2/me/invitations/${sent3.invitation.id}/accept`);
      await createRequirement(context, admin, project.id, { title: "接受邀请后的需求" });
      await settle(adminStream, inviteeStream, outsiderStream);

      expect(invEvents(inviteeStream)).toHaveLength(7);
      expect(memberEvents(inviteeStream).map((event) => event.userId)).toEqual([invitee.id]);
      expect(memberEvents(adminStream).map((event) => event.userId)).toEqual([invitee.id]);
      expect(
        inviteeStream.requirementEvents().some((event) => event.type === "requirement.changed" && event.projectId === project.id),
      ).toBe(true);
      expect(outsiderStream.requirementEvents().filter((event) => event.projectId === project.id)).toEqual([]);

      // 3. 链接生成与作废：推给项目成员（不带 userId），不推给非成员；通过链接加入后推 members_changed 且立刻收到项目事件。
      const beforeLinkAdminCount = invEvents(adminStream).length;
      const link = await json<ProjectInviteLinkDto>(admin, "POST", `/v2/projects/${project.id}/invite-link`, undefined, 201);
      await json(linkJoiner, "POST", `/v2/invite-links/${link.code}/join`);
      await createRequirement(context, admin, project.id, { title: "链接加入后的需求" });
      expect((await inject(admin, "DELETE", `/v2/projects/${project.id}/invite-link`)).statusCode).toBe(204);
      await settle(adminStream, linkJoinerStream, outsiderStream);

      const linkEventsForAdmin = invEvents(adminStream).slice(beforeLinkAdminCount);
      expect(linkEventsForAdmin).toHaveLength(2);
      expect(linkEventsForAdmin.every((event) => event.userId === undefined)).toBe(true);
      expect(memberEvents(linkJoinerStream).map((event) => event.userId)).toEqual([linkJoiner.id]);
      expect(
        linkJoinerStream.requirementEvents().some((event) => event.type === "requirement.changed" && event.projectId === project.id),
      ).toBe(true);
      expect(outsiderStream.requirementEvents().filter((event) => event.projectId === project.id)).toEqual([]);
    } finally {
      adminStream.close();
      inviteeStream.close();
      linkJoinerStream.close();
      outsiderStream.close();
    }
  });

  it("项目归档与恢复：归档作废链接推不带 userId 的事件；归档与恢复均向待接受邀请的被邀请人推带 userId 的事件", async () => {
    const admin = await createUser(context, "归档事件管理员");
    const pending1 = await createUser(context, "待接受甲");
    const pending2 = await createUser(context, "待接受乙");
    const outsider = await createUser(context, "归档旁观者");
    const project = await createProject(context, admin, "归档事件项目");

    // 先建有效链接和两条待接受邀请，再打开 SSE 监听归档与恢复产生的事件。
    await json<ProjectInviteLinkDto>(admin, "POST", `/v2/projects/${project.id}/invite-link`, undefined, 201);
    await json<CreateProjectInvitationResponse>(
      admin,
      "POST",
      `/v2/projects/${project.id}/invitations`,
      { userId: pending1.id, role: "member" },
      201,
    );
    await json<CreateProjectInvitationResponse>(
      admin,
      "POST",
      `/v2/projects/${project.id}/invitations`,
      { userId: pending2.id, role: "admin" },
      201,
    );

    const adminStream = await EventStream.open(admin);
    const pending1Stream = await EventStream.open(pending1);
    const pending2Stream = await EventStream.open(pending2);
    const outsiderStream = await EventStream.open(outsider);
    const invEvents = (stream: EventStream) =>
      stream.requirementEvents().filter((event) => event.type === "project.invitations_changed" && event.projectId === project.id);

    try {
      // 1. 归档项目：作废有效链接推一条不带 userId 的事件，另给每位待接受被邀请人各推一条带 userId 的事件。
      await json<ProjectDto>(admin, "PATCH", `/v2/projects/${project.id}`, { isArchived: true });
      await settle(adminStream, pending1Stream, pending2Stream, outsiderStream);

      const adminAfterArchive = invEvents(adminStream);
      expect(adminAfterArchive.filter((event) => event.userId === undefined)).toHaveLength(1);
      expect(adminAfterArchive.map((event) => event.userId).filter((id): id is string => id !== undefined).sort()).toEqual(
        [pending1.id, pending2.id].sort(),
      );
      expect(invEvents(pending1Stream).map((event) => event.userId)).toEqual([pending1.id]);
      expect(invEvents(pending2Stream).map((event) => event.userId)).toEqual([pending2.id]);
      expect(invEvents(outsiderStream)).toEqual([]);

      // 2. 恢复项目：不再作废链接（不推不带 userId 的事件），仍给每位待接受被邀请人各推一条带 userId 的事件。
      const adminCountBeforeRestore = invEvents(adminStream).length;
      await json<ProjectDto>(admin, "PATCH", `/v2/projects/${project.id}`, { isArchived: false });
      await settle(adminStream, pending1Stream, pending2Stream, outsiderStream);

      const adminAfterRestore = invEvents(adminStream).slice(adminCountBeforeRestore);
      expect(adminAfterRestore.filter((event) => event.userId === undefined)).toEqual([]);
      expect(adminAfterRestore.map((event) => event.userId).sort()).toEqual([pending1.id, pending2.id].sort());
      expect(invEvents(pending1Stream).map((event) => event.userId)).toEqual([pending1.id, pending1.id]);
      expect(invEvents(pending2Stream).map((event) => event.userId)).toEqual([pending2.id, pending2.id]);
      expect(invEvents(outsiderStream)).toEqual([]);
    } finally {
      adminStream.close();
      pending1Stream.close();
      pending2Stream.close();
      outsiderStream.close();
    }
  });
});

describe("GET /v2/users 搜索与游标分页（4.4）", () => {
  it("无参数保持旧行为（上限 1000）；q 匹配显示名与登录名且转义 % 和 _；同名用户的游标分页稳定", async () => {
    const viewer = await createNamedUser("search_viewer", "搜索查看者");
    const uA = await createNamedUser("search_alpha_1", "ZZSearch-同名");
    const uB = await createNamedUser("search_beta_2", "ZZSearch-同名");
    const uC = await createNamedUser("search_gamma_3", "ZZSearch-同名");
    const uPct = await createNamedUser("search_pct_user", "ZZSearch-100%达标");
    const uPctDistractor = await createNamedUser("search_pct_distractor", "ZZSearch-1000达标");
    const uUnder = await createNamedUser("search_under_user", "ZZSearch-a_b");
    const uUnderDistractor = await createNamedUser("search_under_distractor", "ZZSearch-aXb");
    const uOther = await createNamedUser("search_login_hit", "完全无关的显示名");

    // 1. 不带参数：返回全部用户（旧行为，nextCursor 为 null）。
    const all = await json<RequirementsCursorPage<UserListItemDto>>(viewer, "GET", "/v2/users");
    expect(all.nextCursor).toBeNull();
    expect(all.items.map((item) => item.id)).toEqual(
      expect.arrayContaining([
        viewer.id,
        uA.id,
        uB.id,
        uC.id,
        uPct.id,
        uPctDistractor.id,
        uUnder.id,
        uUnderDistractor.id,
        uOther.id,
      ]),
    );

    // 2. 按显示名（不区分大小写）匹配。
    const byDisplay = await json<RequirementsCursorPage<UserListItemDto>>(
      viewer,
      "GET",
      `/v2/users?q=${encodeURIComponent("zzsearch-同名")}`,
    );
    expect(byDisplay.nextCursor).toBeNull();
    expect(byDisplay.items.map((item) => item.id).sort()).toEqual([uA.id, uB.id, uC.id].sort());

    // 3. 按登录名（不区分大小写）匹配。
    const byLogin = await json<RequirementsCursorPage<UserListItemDto>>(viewer, "GET", "/v2/users?q=SEARCH_LOGIN_HIT");
    expect(byLogin.items.map((item) => item.id)).toEqual([uOther.id]);

    // 4. `%` 与 `_` 被转义（不当作 LIKE 通配符：100% 不命中 1000，a_b 不命中 aXb）。
    const pctOnly = await json<RequirementsCursorPage<UserListItemDto>>(
      viewer,
      "GET",
      `/v2/users?q=${encodeURIComponent("100%")}`,
    );
    expect(pctOnly.items.map((item) => item.id)).toEqual([uPct.id]);

    const underOnly = await json<RequirementsCursorPage<UserListItemDto>>(
      viewer,
      "GET",
      `/v2/users?q=${encodeURIComponent("ZZSearch-a_b")}`,
    );
    expect(underOnly.items.map((item) => item.id)).toEqual([uUnder.id]);

    // 5. 同名用户游标分页稳定：limit=2 逐页遍历与不分页结果完全一致，无重复无遗漏。
    const expectedAll = await json<RequirementsCursorPage<UserListItemDto>>(
      viewer,
      "GET",
      `/v2/users?q=${encodeURIComponent("ZZSearch-")}&limit=100`,
    );
    expect(expectedAll.items).toHaveLength(7);
    expect(expectedAll.nextCursor).toBeNull();

    const pagedIds: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const params = new URLSearchParams({ q: "ZZSearch-", limit: "2" });
      if (cursor !== null) params.set("cursor", cursor);
      const page = await json<RequirementsCursorPage<UserListItemDto>>(viewer, "GET", `/v2/users?${params.toString()}`);
      expect(page.items.length).toBeLessThanOrEqual(2);
      pagedIds.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor !== null);

    expect(pages).toBe(4);
    expect(pagedIds).toEqual(expectedAll.items.map((item) => item.id));
    expect(new Set(pagedIds).size).toBe(7);

    // 6. 非法游标报 400 VALIDATION_ERROR。
    const badCursor = await inject(viewer, "GET", "/v2/users?limit=2&cursor=not-valid-base64-json");
    expect(badCursor.statusCode).toBe(400);
    expect(errorOf(badCursor).code).toBe("VALIDATION_ERROR");
  });
});
