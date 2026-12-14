import { infiniteQueryOptions, queryOptions, useQuery } from "@tanstack/react-query";
import type { ProjectMemberAuditEntryDto, ProjectMemberDto } from "@suduo/cloud-contracts";
import { useCallback } from "react";
import { api } from "../../api/client.js";
import { useProjects } from "../../app/project-context.js";
import { requirementKeys } from "../requirements/keys.js";
import { usersQuery } from "../requirements/queries.js";
import { isRemoteRouteMissing } from "./access.js";

/**
 * 项目成员的查询（项目成员与角色 4.1、4.5，技术设计 K7、K11）。键不挂在 ["req", "project", …] 下：需求变化时不必重取成员。
 */
export const projectMemberKeys = {
  all: ["project-members"] as const,
  project: (projectId: string) => ["project-members", projectId] as const,
  list: (projectId: string) => ["project-members", projectId, "list"] as const,
  activity: (projectId: string) => ["project-members", projectId, "activity"] as const,
  invitations: (projectId: string) => ["project-members", projectId, "invitations"] as const,
  inviteLink: (projectId: string) => ["project-members", projectId, "invite-link"] as const,
  userSearch: (q: string) => ["project-members", "user-search", q] as const,
};

/** 成员名单；较早的云端没有成员接口时为 `legacy`（那时没有成员与角色，人人都在所有项目里）。 */
export type ProjectMembersData = { legacy: true } | { legacy: false; items: ProjectMemberDto[] };

export function projectMembersQuery(projectId: string) {
  return queryOptions({
    queryKey: projectMemberKeys.list(projectId),
    queryFn: async (): Promise<ProjectMembersData> => {
      try {
        return { legacy: false, items: (await api.listProjectMembers(projectId)).items };
      } catch (cause) {
        if (isRemoteRouteMissing(cause)) return { legacy: true };
        throw cause;
      }
    },
    staleTime: 60_000,
  });
}

/** 成员变动记录（需求 4.8）：只在带 `resourceType=project_member` 时返回，最新在前。 */
export function memberActivityQuery(projectId: string) {
  return queryOptions({
    queryKey: projectMemberKeys.activity(projectId),
    queryFn: async (): Promise<ProjectMemberAuditEntryDto[]> => {
      const page = await api.listRequirementsAudit({ projectId, resourceType: "project_member", limit: 20 });
      return (page.items as unknown as ProjectMemberAuditEntryDto[]).filter((entry) => entry.resourceType === "project_member");
    },
    staleTime: 30_000,
  });
}

export const USER_SEARCH_PAGE_SIZE = 20;

/** 服务端搜索全站用户（项目邀请 4.4）：按显示名 / 登录名搜索，游标翻页。 */
export function searchUsersQuery(q: string) {
  const normalized = q.trim().slice(0, 80);
  return infiniteQueryOptions({
    queryKey: projectMemberKeys.userSearch(normalized),
    queryFn: ({ pageParam }) =>
      api.listUsers({
        ...(normalized === "" ? {} : { q: normalized }),
        limit: USER_SEARCH_PAGE_SIZE,
        ...(pageParam === null ? {} : { cursor: pageParam }),
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor ?? null,
    staleTime: 30_000,
  });
}

/** 管理员看到的待接受与已拒绝邀请列表（项目邀请 4.1）。 */
export function projectInvitationsQuery(projectId: string) {
  return queryOptions({
    queryKey: projectMemberKeys.invitations(projectId),
    queryFn: () => api.listProjectInvitations(projectId),
    staleTime: 30_000,
  });
}

/** 管理员看到的当前有效邀请链接（项目邀请 4.2；没有时 link 为 null）。 */
export function projectInviteLinkQuery(projectId: string) {
  return queryOptions({
    queryKey: projectMemberKeys.inviteLink(projectId),
    queryFn: () => api.getProjectInviteLink(projectId),
    staleTime: 30_000,
  });
}

/** 用本机保存的服务地址和链接码拼出完整邀请地址（去掉 baseUrl 末尾多余斜杠，保留路径前缀）。 */
export function buildInviteLinkUrl(baseUrl: string, code: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  return `${trimmed}/join/${code}`;
}

/** 负责人、拉人进讨论的候选（需求 4.5）。 */
export interface ProjectPerson {
  id: string;
  displayName: string;
  loginName?: string;
}

/**
 * 项目里的人：新云端是项目成员（K7，不再用全站用户列表）；较早的云端没有成员接口，退回全站用户（那时人人都是成员）。
 * `isMember(userId)`：名单读到了才知道（null = 还不知道）；旧云端一律当作在。
 */
export function useProjectPeople(projectId: string | null, enabled = true) {
  const members = useQuery({ ...projectMembersQuery(projectId ?? ""), enabled: enabled && projectId !== null });
  const legacy = members.data?.legacy === true;
  const users = useQuery({ ...usersQuery, enabled: enabled && legacy });
  const items: ProjectPerson[] =
    members.data === undefined
      ? []
      : members.data.legacy
        ? (users.data?.items ?? []).map((user) => ({ id: user.id, displayName: user.displayName }))
        : members.data.items.map((member) => ({ id: member.userId, displayName: member.displayName, loginName: member.loginName }));
  const known = members.data !== undefined && (!legacy || users.data !== undefined);
  const isMember = (userId: string): boolean | null => (legacy ? true : known ? items.some((person) => person.id === userId) : null);
  const isError = (members.isError && members.data === undefined) || (legacy && users.isError);
  return {
    items,
    isPending: members.isPending || (legacy && users.isPending),
    isError,
    isSuccess: known && !isError,
    error: members.error ?? users.error,
    legacy,
    isMember,
  };
}

/** 这个人已不在项目里（名单读到了且没有他）：负责人旁标「已不在项目里」。 */
export function useLeftMember(projectId: string | null, userId: string | null | undefined): boolean {
  const people = useProjectPeople(projectId, userId !== null && userId !== undefined);
  return userId !== null && userId !== undefined && people.isMember(userId) === false;
}

/**
 * 会话所属的项目已不在我的项目列表里（需求 4.6「会话列表里这类会话标已不在项目里」）。
 * 只有本机为当前服务器记着这个项目的目录关联时才算：换过服务器时，别的服务器的项目本来就不在列表里，不能误标。
 */
export function useLeftProjectCheck(): (remoteProjectId: string | null | undefined) => boolean {
  const projects = useProjects();
  const mappings = useQuery({
    queryKey: requirementKeys.mappings,
    queryFn: () => api.listRequirementsMappings(),
    staleTime: 60_000,
  });
  return useCallback(
    (remoteProjectId) => {
      if (remoteProjectId === null || remoteProjectId === undefined || projects.data === undefined || mappings.data === undefined) return false;
      if (projects.data.some((project) => project.id === remoteProjectId)) return false;
      return mappings.data.items.some((mapping) => mapping.remoteProjectId === remoteProjectId);
    },
    [projects.data, mappings.data],
  );
}

/**
 * 自己点「退出项目」的那个项目：随后推来的成员变动不再提示「你已不在这个项目里」（已提示过「已退出」）。
 * 只管一分钟：推送没来（断线）时，不会把很久以后真的被移出的那次提示也吞掉。
 */
const LEAVING_WINDOW_MS = 60_000;
const leaving = new Map<string, number>();

export function markLeaving(projectId: string): void {
  leaving.set(projectId, Date.now());
}

export function consumeLeaving(projectId: string): boolean {
  const at = leaving.get(projectId);
  leaving.delete(projectId);
  return at !== undefined && Date.now() - at <= LEAVING_WINDOW_MS;
}
