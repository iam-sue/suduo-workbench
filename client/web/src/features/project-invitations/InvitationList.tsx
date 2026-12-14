import { useQueryClient } from "@tanstack/react-query";
import type { MyInvitationDto } from "@suduo/cloud-contracts";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { api } from "../../api/client.js";
import { queryKeys } from "../../app/queries.js";
import { InlineError } from "../../feedback/components/index.js";
import type { Failure } from "../../feedback/types.js";
import { useT } from "../../i18n/provider.js";
import { showMessage } from "../../ui/message.js";
import { classifyInvitationError, isInvitationInvalidError } from "./errors.js";
import { projectInvitationKeys, useSwitchToProject } from "./queries.js";

/**
 * 待接受的站内邀请列表（侧栏弹层、手机端抽屉面板与新用户空状态共用）。
 * 数据由外层取好作为属性传入；逐条显示「{邀请人}邀请你加入 {项目}」与「加入」「拒绝」。
 */
export function InvitationList({
  items,
  onAfterAccept,
  compact = false,
}: {
  items: readonly MyInvitationDto[];
  onAfterAccept?(): void;
  compact?: boolean;
}) {
  const t = useT();
  const text = t.projectInvitations.inbox;
  const queryClient = useQueryClient();
  const switchToProject = useSwitchToProject();
  const [busy, setBusy] = useState<{ id: string; action: "accept" | "decline" } | null>(null);
  const [error, setError] = useState<Failure | null>(null);

  const accept = async (item: MyInvitationDto) => {
    if (busy !== null) return;
    setBusy({ id: item.id, action: "accept" });
    setError(null);
    try {
      await api.acceptInvitation(item.id);
      await queryClient.invalidateQueries({ queryKey: projectInvitationKeys.mine });
      await queryClient.invalidateQueries({ queryKey: queryKeys.projects });
      showMessage(text.accepted(item.project.name), "success");
      onAfterAccept?.();
      await switchToProject(item.project.id);
    } catch (cause) {
      if (isInvitationInvalidError(cause)) {
        void queryClient.invalidateQueries({ queryKey: projectInvitationKeys.mine });
      }
      setError(classifyInvitationError(cause, t));
    } finally {
      setBusy(null);
    }
  };

  const decline = async (item: MyInvitationDto) => {
    if (busy !== null) return;
    setBusy({ id: item.id, action: "decline" });
    setError(null);
    try {
      await api.declineInvitation(item.id);
      await queryClient.invalidateQueries({ queryKey: projectInvitationKeys.mine });
      showMessage(text.declined, "info");
    } catch (cause) {
      if (isInvitationInvalidError(cause)) {
        void queryClient.invalidateQueries({ queryKey: projectInvitationKeys.mine });
      }
      setError(classifyInvitationError(cause, t));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className={cn("flex flex-col", compact ? "gap-2" : "gap-2.5")} data-testid="invitation-list">
      {error === null ? null : <InlineError kind={error.kind}>{error.message}</InlineError>}
      {items.length === 0 ? (
        <p className="m-0 py-3 text-center text-small text-muted-foreground">{text.empty}</p>
      ) : (
        <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
          {items.map((item) => {
            const accepting = busy?.id === item.id && busy.action === "accept";
            const declining = busy?.id === item.id && busy.action === "decline";
            const disabled = busy !== null;
            return (
              <li
                key={item.id}
                data-testid="invitation-item"
                data-invitation-id={item.id}
                className={cn(
                  "flex items-center justify-between gap-3",
                  compact ? "py-2.5 first:pt-1 last:pb-1" : "py-2.5 first:pt-0 last:pb-0",
                  "max-md:flex-col max-md:items-stretch max-md:gap-2",
                )}
              >
                <span className="min-w-0 flex-1 text-small text-foreground">
                  {text.prompt(item.invitedBy.displayName, item.project.name)}
                </span>
                <div className="flex shrink-0 items-center gap-1.5 max-md:justify-end">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="max-md:min-h-10"
                    loading={declining}
                    disabled={disabled && !declining}
                    data-testid="invitation-decline"
                    onClick={() => void decline(item)}
                  >
                    {text.decline}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    className="max-md:min-h-10"
                    loading={accepting}
                    disabled={disabled && !accepting}
                    data-testid="invitation-accept"
                    onClick={() => void accept(item)}
                  >
                    {text.accept}
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
