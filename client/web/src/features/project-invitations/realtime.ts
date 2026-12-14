import type { QueryClient } from "@tanstack/react-query";
import type { RequirementsEventDto } from "@suduo/cloud-contracts";
import type { RequirementsSettingsDto } from "../../api/client.js";
import { queryKeys } from "../../app/queries.js";
import { projectInvitationKeys } from "./queries.js";

/**
 * 推来 `project.invitations_changed`（项目邀请 4.1、技术设计 T2）：
 * 站内邀请发出、合并、撤回、接受或拒绝时重取「我收到的邀请」。
 * 当事人是我（或事件未指定具体当事人）时失效我的邀请查询。
 */
export function onInvitationsChanged(queryClient: QueryClient, event: RequirementsEventDto): void {
  const meId = queryClient.getQueryData<RequirementsSettingsDto>(queryKeys.settings)?.session?.user.id ?? null;
  if (event.userId !== undefined && meId !== null && event.userId !== meId) return;
  void queryClient.invalidateQueries({ queryKey: projectInvitationKeys.mine });
}
