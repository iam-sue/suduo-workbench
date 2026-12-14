import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { MyInvitationDto } from "@suduo/cloud-contracts";
import { useCallback } from "react";
import { api } from "../../api/client.js";
import { rememberProjectId } from "../../app/project-context.js";
import { queryKeys, settingsQuery } from "../../app/queries.js";
import { useCloudFeature } from "../requirements/cloud-features.js";

/** 被邀请人一侧的查询键（技术设计 6.2）。 */
export const projectInvitationKeys = {
  all: ["project-invitations"] as const,
  mine: ["project-invitations", "mine"] as const,
};

export const myInvitationsQuery = queryOptions({
  queryKey: projectInvitationKeys.mine,
  queryFn: async (): Promise<MyInvitationDto[]> => (await api.listMyInvitations()).items,
  staleTime: 30_000,
});

/**
 * 我收到的待接受邀请：云端不支持 `project_invitations_v1` 或未登录时不请求、不显示（技术设计 T7）。
 */
export function useMyInvitations(enabled = true): {
  supported: boolean;
  items: MyInvitationDto[];
  isPending: boolean;
} {
  const settings = useQuery(settingsQuery).data;
  const signedIn = settings?.configured === true && settings.session !== null;
  const supported = useCloudFeature("project_invitations_v1");
  const query = useQuery({
    ...myInvitationsQuery,
    enabled: enabled && signedIn && supported,
  });
  return {
    supported,
    items: supported ? (query.data ?? []) : [],
    isPending: supported && signedIn && query.isPending,
  };
}

/** 加入或打开项目后的统一切换方式：刷新项目列表、记住项目并跳到项目需求页。 */
export function useSwitchToProject(): (projectId: string) => Promise<void> {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  return useCallback(
    async (projectId: string) => {
      rememberProjectId(projectId);
      await queryClient.invalidateQueries({ queryKey: queryKeys.projects });
      await navigate({ to: "/p/$projectId/requirements", params: { projectId } });
    },
    [navigate, queryClient],
  );
}
