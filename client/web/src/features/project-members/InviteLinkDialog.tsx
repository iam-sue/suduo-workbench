import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CopyIcon, Link2Icon, RefreshCwIcon, Trash2Icon } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../../api/client.js";
import { settingsQuery } from "../../app/queries.js";
import { classifyFailure } from "../../feedback/classify.js";
import { ConfirmDialog, InlineError, RegionError } from "../../feedback/components/index.js";
import type { Failure } from "../../feedback/types.js";
import { useT } from "../../i18n/provider.js";
import { formatDate, formatDateTime } from "../../ui/format.js";
import { showMessage } from "../../ui/message.js";
import {
  AdaptiveDialog,
  AdaptiveDialogContent,
  AdaptiveDialogDescription,
  AdaptiveDialogFooter,
  AdaptiveDialogHeader,
  AdaptiveDialogTitle,
} from "@/components/ui/adaptive-dialog";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { buildInviteLinkUrl, projectInviteLinkQuery, projectMemberKeys } from "./queries.js";

/**
 * 邀请链接对话框（项目邀请与公网开放基本防护 4.2，需求十一节草图，技术设计 6.2）：
 * - 管理员查看当前有效链接（没有时「生成链接」）；
 * - 显示完整地址 `{服务地址}/join/{code}`（服务地址取本机设置里的 baseUrl）、复制、生成人与时间、已加入人数；
 * - 「重新生成」「作废」均先确认（旧链接立刻失效，已加入成员不受影响）。
 */
export function InviteLinkDialog({
  projectId,
  open,
  onOpenChange,
}: {
  projectId: string;
  open: boolean;
  onOpenChange(open: boolean): void;
}) {
  const t = useT();
  const text = t.projectMembers.inviteLink;
  const queryClient = useQueryClient();
  const settings = useQuery(settingsQuery);
  const linkQuery = useQuery({ ...projectInviteLinkQuery(projectId), enabled: open });
  const [busy, setBusy] = useState<"create" | "regenerate" | "revoke" | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [confirmRegenerate, setConfirmRegenerate] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);

  useEffect(() => {
    if (!open) {
      setFailure(null);
      setConfirmRegenerate(false);
      setConfirmRevoke(false);
    }
  }, [open]);

  const baseUrl = settings.data?.configured === true ? (settings.data.baseUrl ?? "") : "";
  const link = linkQuery.data?.link ?? null;
  const url = link === null ? "" : buildInviteLinkUrl(baseUrl, link.code);

  const run = async (action: "create" | "regenerate" | "revoke", work: () => Promise<void>) => {
    setBusy(action);
    setFailure(null);
    try {
      await work();
    } catch (cause) {
      setFailure(classifyFailure(cause));
    } finally {
      setBusy(null);
    }
  };

  const createOrRegenerate = (action: "create" | "regenerate") =>
    void run(action, async () => {
      const created = await api.createProjectInviteLink(projectId);
      queryClient.setQueryData(projectMemberKeys.inviteLink(projectId), { link: created });
      void queryClient.invalidateQueries({ queryKey: projectMemberKeys.inviteLink(projectId) });
      showMessage(action === "create" ? text.created : text.regenerated, "success");
    });

  const revoke = () =>
    void run("revoke", async () => {
      await api.revokeProjectInviteLink(projectId);
      queryClient.setQueryData(projectMemberKeys.inviteLink(projectId), { link: null });
      void queryClient.invalidateQueries({ queryKey: projectMemberKeys.inviteLink(projectId) });
      showMessage(text.revoked, "success");
    });

  const copy = () => {
    if (url === "") return;
    void navigator.clipboard
      .writeText(url)
      .then(() => showMessage(text.copied, "success"))
      .catch(() => showMessage(text.copyFailed, "warning"));
  };

  return (
    <>
      <AdaptiveDialog open={open} onOpenChange={onOpenChange}>
        <AdaptiveDialogContent size="md" data-testid="project-invite-link-dialog">
          <AdaptiveDialogHeader>
            <AdaptiveDialogTitle>{text.title}</AdaptiveDialogTitle>
            <AdaptiveDialogDescription>{text.description}</AdaptiveDialogDescription>
          </AdaptiveDialogHeader>

          <div className="flex flex-col gap-3">
            {linkQuery.isPending ? (
              <p className="m-0 flex items-center gap-2 py-4 text-small text-subtle-foreground">
                <Spinner size="sm" />
                {text.loading}
              </p>
            ) : linkQuery.isError ? (
              (() => {
                const loadFailure = classifyFailure(linkQuery.error);
                return (
                  <RegionError
                    kind={loadFailure.kind}
                    message={text.loadFailed(loadFailure.message)}
                    busy={linkQuery.isFetching}
                    onRetry={() => void linkQuery.refetch()}
                  />
                );
              })()
            ) : link === null ? (
              <div className="flex flex-col items-start gap-3 rounded-md border border-dashed border-border px-3.5 py-4">
                <p className="m-0 text-small text-muted-foreground">{text.empty}</p>
                <Button
                  size="sm"
                  variant="primary"
                  className="max-md:min-h-11"
                  loading={busy === "create"}
                  disabled={busy !== null}
                  onClick={() => createOrRegenerate("create")}
                  data-testid="project-invite-link-create"
                >
                  <Link2Icon />
                  {text.create}
                </Button>
              </div>
            ) : (
              <>
                <div className="flex items-start gap-2">
                  <code
                    className="min-h-8 min-w-0 flex-1 rounded-sm border border-border bg-code-bg px-2.5 py-1.5 font-mono text-small break-all text-foreground select-all"
                    data-testid="project-invite-link-url"
                  >
                    {url}
                  </code>
                  <Button
                    size="sm"
                    variant="secondary"
                    className="shrink-0 max-md:min-h-11"
                    onClick={copy}
                    data-testid="project-invite-link-copy"
                  >
                    <CopyIcon />
                    {text.copy}
                  </Button>
                </div>
                <p
                  className="m-0 text-caption text-subtle-foreground"
                  title={formatDateTime(link.createdAt)}
                  data-testid="project-invite-link-meta"
                >
                  {text.meta(link.createdBy.displayName, formatDate(link.createdAt), link.joinedCount)}
                </p>
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <Button
                    size="sm"
                    variant="secondary"
                    className="max-md:min-h-11"
                    loading={busy === "regenerate"}
                    disabled={busy !== null}
                    onClick={() => setConfirmRegenerate(true)}
                    data-testid="project-invite-link-regenerate"
                  >
                    <RefreshCwIcon />
                    {text.regenerate}
                  </Button>
                  <Button
                    size="sm"
                    variant="danger-ghost"
                    className="max-md:min-h-11"
                    loading={busy === "revoke"}
                    disabled={busy !== null}
                    onClick={() => setConfirmRevoke(true)}
                    data-testid="project-invite-link-revoke"
                  >
                    <Trash2Icon />
                    {text.revoke}
                  </Button>
                </div>
              </>
            )}
            {failure === null ? null : <InlineError kind={failure.kind}>{failure.message}</InlineError>}
          </div>

          <AdaptiveDialogFooter>
            <Button variant="secondary" onClick={() => onOpenChange(false)}>
              {text.close}
            </Button>
          </AdaptiveDialogFooter>
        </AdaptiveDialogContent>
      </AdaptiveDialog>

      <ConfirmDialog
        open={confirmRegenerate}
        onOpenChange={setConfirmRegenerate}
        title={text.regenerateConfirmTitle}
        description={text.regenerateConfirmDescription}
        confirmLabel={text.regenerateConfirm}
        onConfirm={() => createOrRegenerate("regenerate")}
      />
      <ConfirmDialog
        open={confirmRevoke}
        onOpenChange={setConfirmRevoke}
        title={text.revokeConfirmTitle}
        description={text.revokeConfirmDescription}
        confirmLabel={text.revokeConfirm}
        onConfirm={revoke}
      />
    </>
  );
}
