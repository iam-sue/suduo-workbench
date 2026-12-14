import type { QueryClient } from "@tanstack/react-query";
import type { RequirementsEventDto } from "@suduo/cloud-contracts";
import type { RequirementsProjectDto, RequirementsSettingsDto } from "../../api/client.js";
import { queryKeys } from "../../app/queries.js";
import { currentLocale } from "../../i18n/locale.js";
import { messagesFor } from "../../i18n/messages/index.js";
import { showMessage } from "../../ui/message.js";
import { opsAccountKeys } from "../ops-accounts/queries.js";
import { roomKeys } from "../rooms/keys.js";
import { consumeLeaving, projectMemberKeys } from "./queries.js";

/**
 * 推来 `project.members_changed`（项目成员与角色 4.1、4.6）：这个项目的成员名单与变动记录重取；默认讨论的成员 = 项目成员，
 * 讨论列表与各讨论的成员一起重取。当事人是我时项目列表（与我的角色）重取：
 * - 项目从列表里没了 → 提示「你已不在「X」里」（自己点的退出已提示过，不再提示）；打开着的项目页由项目路由换到别的项目或回我的工作；
 * - 列表里多了这个项目 → 提示「你已加入「X」」，项目切换器里马上就有。
 */
export async function onMembersChanged(queryClient: QueryClient, event: RequirementsEventDto): Promise<void> {
  void queryClient.invalidateQueries({ queryKey: projectMemberKeys.project(event.projectId) });
  void queryClient.invalidateQueries({ queryKey: roomKeys.projectRooms(event.projectId) });
  void queryClient.invalidateQueries({ queryKey: roomKeys.all, predicate: (query) => query.queryKey[1] === "room" && query.queryKey[3] === "members" });
  const meId = queryClient.getQueryData<RequirementsSettingsDto>(queryKeys.settings)?.session?.user.id ?? null;
  if (event.userId === undefined || meId === null || event.userId !== meId) return;
  // 我的角色变了（或被移出）：运维账号列表的形状随角色变，整组重取（团队运维账号 4.3）。
  void queryClient.invalidateQueries({ queryKey: opsAccountKeys.project(event.projectId) });
  // 自己点的退出：记号在这里用掉（推送比自己那次刷新晚到时，项目早已不在列表里，也要清掉记号）。
  const selfLeft = consumeLeaving(event.projectId);
  const before = queryClient.getQueryData<RequirementsProjectDto[]>(queryKeys.projects)?.find((project) => project.id === event.projectId) ?? null;
  await queryClient.invalidateQueries({ queryKey: queryKeys.projects });
  const after = queryClient.getQueryData<RequirementsProjectDto[]>(queryKeys.projects)?.find((project) => project.id === event.projectId) ?? null;
  const text = messagesFor(currentLocale()).projectMembers.realtime;
  if (before !== null && after === null) {
    if (!selfLeft) showMessage(text.removed(before.name), "warning");
  } else if (before === null && after !== null) {
    showMessage(text.added(after.name), "info");
  }
}

/**
 * 推来 `project.invitations_changed`（项目邀请与公网开放基本防护 4.1 / 4.2）：
 * 重取这个项目的待接受邀请列表与邀请链接；接受邀请后的成员名单变动由 `project.members_changed` 刷新。
 */
export function onInvitationsChanged(queryClient: QueryClient, event: Pick<RequirementsEventDto, "projectId">): void {
  void queryClient.invalidateQueries({ queryKey: projectMemberKeys.invitations(event.projectId) });
  void queryClient.invalidateQueries({ queryKey: projectMemberKeys.inviteLink(event.projectId) });
}
