import { useQueryClient } from "@tanstack/react-query";
import type { InviteLinkPreviewDto, MyInvitationDto } from "@suduo/cloud-contracts";
import { useEffect, useState } from "react";
import {
  AdaptiveDialog,
  AdaptiveDialogContent,
  AdaptiveDialogDescription,
  AdaptiveDialogFooter,
  AdaptiveDialogHeader,
  AdaptiveDialogTitle,
} from "@/components/ui/adaptive-dialog";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "../../api/client.js";
import { queryKeys } from "../../app/queries.js";
import { InlineError } from "../../feedback/components/index.js";
import type { Failure } from "../../feedback/types.js";
import { useT } from "../../i18n/provider.js";
import { showMessage } from "../../ui/message.js";
import { classifyInvitationError, isInvitationInvalidError } from "./errors.js";
import { projectInvitationKeys, useSwitchToProject } from "./queries.js";

export type ConfirmJoinTarget =
  | { kind: "invitation"; invitation: MyInvitationDto }
  | { kind: "link"; code: string; preview?: InviteLinkPreviewDto };

/**
 * 「确认加入」对话框（需求 4.1 / 4.2，站内邀请与邀请链接共用）：
 * - 展示「{邀请人}邀请你加入「{项目名}」」与「加入」「取消」；
 * - 邀请链接若用户已是成员，显示「你已在这个项目里」并直接「打开项目」；
 * - 加入成功后刷新项目列表并切到该项目（或交给调用方的 `onJoined`）；
 * - `INVITATION_INVALID` / `INVITE_LINK_INVALID` 统一显示「这个邀请已失效，请向项目管理员要新的」。
 */
export function ConfirmJoinProjectDialog({
  open,
  target,
  onOpenChange,
  onJoined,
  onOpenProject,
}: {
  open: boolean;
  target: ConfirmJoinTarget | null;
  onOpenChange(open: boolean): void;
  /** 加入成功后的自定义处理；不传时默认切到该项目。 */
  onJoined?(projectId: string): Promise<void> | void;
  /** 已是成员点「打开项目」时的自定义处理；不传时默认切到该项目。 */
  onOpenProject?(projectId: string): Promise<void> | void;
}) {
  const t = useT();
  const text = t.projectInvitations.confirm;
  const queryClient = useQueryClient();
  const switchToProject = useSwitchToProject();

  const initialPreview = target?.kind === "link" ? (target.preview ?? null) : null;
  const [loadedPreview, setLoadedPreview] = useState<InviteLinkPreviewDto | null>(initialPreview);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState<Failure | null>(null);
  const [actionError, setActionError] = useState<Failure | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const linkCode = open && target?.kind === "link" ? target.code : null;
  const providedPreview = target?.kind === "link" ? target.preview : undefined;

  useEffect(() => {
    setActionError(null);
    setPreviewError(null);
    setSubmitting(false);
    if (!open || target === null) {
      setLoadedPreview(null);
      setLoadingPreview(false);
      return;
    }
    if (target.kind !== "link") {
      setLoadedPreview(null);
      setLoadingPreview(false);
      return;
    }
    if (providedPreview !== undefined) {
      setLoadedPreview(providedPreview);
      setLoadingPreview(false);
      return;
    }
    let cancelled = false;
    setLoadedPreview(null);
    setLoadingPreview(true);
    void api
      .previewInviteLink(target.code)
      .then((result) => {
        if (!cancelled) {
          setLoadedPreview(result);
          setLoadingPreview(false);
        }
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setPreviewError(classifyInvitationError(cause, t));
          setLoadingPreview(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, linkCode, providedPreview, target, t]);

  const inviterName =
    target?.kind === "invitation"
      ? target.invitation.invitedBy.displayName
      : (loadedPreview?.invitedBy.displayName ?? null);
  const project =
    target?.kind === "invitation"
      ? target.invitation.project
      : (loadedPreview?.project ?? null);
  const alreadyMember = target?.kind === "link" && loadedPreview?.alreadyMember === true;

  const handleOpenProject = async () => {
    if (project === null) return;
    onOpenChange(false);
    if (onOpenProject !== undefined) {
      await onOpenProject(project.id);
    } else {
      await switchToProject(project.id);
    }
  };

  const handleJoin = async () => {
    if (target === null || project === null || submitting) return;
    setSubmitting(true);
    setActionError(null);
    try {
      if (target.kind === "invitation") {
        await api.acceptInvitation(target.invitation.id);
      } else {
        await api.joinByInviteLink(target.code);
      }
      await queryClient.invalidateQueries({ queryKey: projectInvitationKeys.mine });
      await queryClient.invalidateQueries({ queryKey: queryKeys.projects });
      showMessage(text.joined(project.name), "success");
      onOpenChange(false);
      if (onJoined !== undefined) {
        await onJoined(project.id);
      } else {
        await switchToProject(project.id);
      }
    } catch (cause) {
      if (isInvitationInvalidError(cause)) {
        void queryClient.invalidateQueries({ queryKey: projectInvitationKeys.mine });
      }
      setActionError(classifyInvitationError(cause, t));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AdaptiveDialog open={open} onOpenChange={onOpenChange}>
      <AdaptiveDialogContent size="sm" data-testid="invite-confirm-dialog">
        <AdaptiveDialogHeader>
          <AdaptiveDialogTitle>{alreadyMember ? text.alreadyMemberTitle : text.title}</AdaptiveDialogTitle>
          {loadingPreview ? (
            <AdaptiveDialogDescription>{text.loading}</AdaptiveDialogDescription>
          ) : previewError !== null ? null : alreadyMember && project !== null ? (
            <AdaptiveDialogDescription>{text.alreadyMemberDescription(project.name)}</AdaptiveDialogDescription>
          ) : inviterName !== null && project !== null ? (
            <AdaptiveDialogDescription>{text.prompt(inviterName, project.name)}</AdaptiveDialogDescription>
          ) : null}
        </AdaptiveDialogHeader>

        {loadingPreview ? (
          <div className="flex flex-col gap-2 py-2" aria-busy="true">
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-4 w-1/2" />
          </div>
        ) : null}

        {previewError !== null ? (
          <div data-testid="invite-confirm-error">
            <InlineError kind={previewError.kind}>{previewError.message}</InlineError>
          </div>
        ) : null}

        {actionError !== null ? (
          <div data-testid="invite-confirm-error">
            <InlineError kind={actionError.kind}>{actionError.message}</InlineError>
          </div>
        ) : null}

        <AdaptiveDialogFooter>
          {previewError !== null ? (
            <Button type="button" onClick={() => onOpenChange(false)} data-testid="invite-confirm-cancel">
              {text.close}
            </Button>
          ) : alreadyMember ? (
            <>
              <Button type="button" onClick={() => onOpenChange(false)} data-testid="invite-confirm-cancel">
                {text.cancel}
              </Button>
              <Button
                type="button"
                variant="primary"
                onClick={() => void handleOpenProject()}
                data-testid="invite-confirm-open-project"
              >
                {text.openProject}
              </Button>
            </>
          ) : (
            <>
              <Button
                type="button"
                disabled={submitting}
                onClick={() => onOpenChange(false)}
                data-testid="invite-confirm-cancel"
              >
                {text.cancel}
              </Button>
              <Button
                type="button"
                variant="primary"
                loading={submitting}
                disabled={loadingPreview || project === null}
                onClick={() => void handleJoin()}
                data-testid="invite-confirm-submit"
              >
                {text.join}
              </Button>
            </>
          )}
        </AdaptiveDialogFooter>
      </AdaptiveDialogContent>
    </AdaptiveDialog>
  );
}
