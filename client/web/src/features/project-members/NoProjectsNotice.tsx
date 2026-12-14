import { FolderPlusIcon, UsersRoundIcon } from "lucide-react";
import { requestProjectAction } from "../../app/shell/shell-actions.js";
import { useT } from "../../i18n/provider.js";
import { Button } from "@/components/ui/button";
import { InvitationList, useMyInvitations } from "../project-invitations/index.js";

/**
 * 还没加入任何项目（项目成员与角色 4.2、模拟示例 2）：新注册的人默认不在任何项目里。
 * 写明两条路：请项目管理员把你加进来，或新建一个项目（新建者成为它的管理员）。
 * 若已收到待接受的项目邀请（云端支持 project_invitations_v1），一并列出可直接加入或拒绝。
 */
export function NoProjectsNotice() {
  const t = useT();
  const text = t.projectMembers.noProjects;
  const invitations = useMyInvitations();
  return (
    <section className="flex flex-col gap-3 rounded-lg border border-border bg-card px-4 py-4" data-testid="no-projects-notice" role="status">
      <div className="flex items-start gap-3">
        <UsersRoundIcon className="mt-0.5 size-5 shrink-0 text-subtle-foreground" aria-hidden="true" />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h2 className="m-0 text-body font-semibold text-foreground">{text.title}</h2>
          <p className="m-0 text-small text-muted-foreground">{text.body}</p>
        </div>
        <Button size="sm" variant="secondary" onClick={() => requestProjectAction("create")} data-testid="no-projects-create">
          <FolderPlusIcon />
          {text.create}
        </Button>
      </div>
      {invitations.supported && invitations.items.length > 0 ? (
        <div className="border-t border-border pt-3" data-testid="no-projects-invitations">
          <h3 className="m-0 mb-2 text-caption font-medium text-subtle-foreground">
            {t.projectInvitations.noProjects.heading(invitations.items.length)}
          </h3>
          <InvitationList items={invitations.items} />
        </div>
      ) : null}
    </section>
  );
}
