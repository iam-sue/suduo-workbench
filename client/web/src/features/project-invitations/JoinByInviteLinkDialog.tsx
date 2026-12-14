import type { InviteLinkPreviewDto } from "@suduo/cloud-contracts";
import { useState } from "react";
import {
  AdaptiveDialog,
  AdaptiveDialogContent,
  AdaptiveDialogDescription,
  AdaptiveDialogFooter,
  AdaptiveDialogHeader,
  AdaptiveDialogTitle,
} from "@/components/ui/adaptive-dialog";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { api } from "../../api/client.js";
import { InlineError } from "../../feedback/components/index.js";
import type { Failure } from "../../feedback/types.js";
import { useT } from "../../i18n/provider.js";
import { ConfirmJoinProjectDialog } from "./ConfirmJoinProjectDialog.js";
import { classifyInvitationError } from "./errors.js";
import { normalizeServerBaseUrl, parseInviteLink } from "./link.js";

/**
 * 已登录用户「用邀请链接加入」（需求 4.2、技术设计 6.2）：
 * 粘贴链接 → 校验格式与是否同服务器 → 预览 → 复用「确认加入」对话框完成加入或打开项目。
 */
export function JoinByInviteLinkDialog({
  open,
  currentBaseUrl,
  onOpenChange,
}: {
  open: boolean;
  currentBaseUrl: string | null;
  onOpenChange(open: boolean): void;
}) {
  const t = useT();
  const text = t.projectInvitations.joinLink;
  const [rawLink, setRawLink] = useState("");
  const [error, setError] = useState<Failure | null>(null);
  const [loading, setLoading] = useState(false);
  const [previewed, setPreviewed] = useState<{ code: string; preview: InviteLinkPreviewDto } | null>(null);

  const reset = () => {
    setRawLink("");
    setError(null);
    setLoading(false);
    setPreviewed(null);
  };

  const closeAll = () => {
    reset();
    onOpenChange(false);
  };

  const submit = async () => {
    if (loading) return;
    const parsed = parseInviteLink(rawLink);
    if (parsed === null) {
      setError({ kind: "validation", status: null, code: null, message: text.invalidLink, details: null, cause: null });
      return;
    }
    if (
      currentBaseUrl !== null &&
      normalizeServerBaseUrl(currentBaseUrl) !== "" &&
      normalizeServerBaseUrl(parsed.baseUrl) !== normalizeServerBaseUrl(currentBaseUrl)
    ) {
      setError({
        kind: "validation",
        status: null,
        code: null,
        message: text.differentServer(parsed.baseUrl),
        details: null,
        cause: null,
      });
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const preview = await api.previewInviteLink(parsed.code);
      setPreviewed({ code: parsed.code, preview });
    } catch (cause) {
      setError(classifyInvitationError(cause, t));
    } finally {
      setLoading(false);
    }
  };

  return (
    <>
      <AdaptiveDialog
        open={open && previewed === null}
        onOpenChange={(next) => {
          if (!next) closeAll();
          else onOpenChange(true);
        }}
      >
        <AdaptiveDialogContent size="sm" data-testid="join-link-dialog">
          <AdaptiveDialogHeader>
            <AdaptiveDialogTitle>{text.title}</AdaptiveDialogTitle>
            <AdaptiveDialogDescription>{text.description}</AdaptiveDialogDescription>
          </AdaptiveDialogHeader>
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <Field label={text.inputLabel}>
              <Input
                autoFocus
                className="font-mono max-md:min-h-11 max-md:text-[16px]"
                data-testid="join-link-input"
                placeholder={text.inputPlaceholder}
                value={rawLink}
                onChange={(event) => {
                  setRawLink(event.target.value);
                  if (error !== null) setError(null);
                }}
              />
            </Field>
            {error === null ? null : <InlineError kind={error.kind}>{error.message}</InlineError>}
            <AdaptiveDialogFooter>
              <Button type="button" onClick={closeAll}>
                {text.cancel}
              </Button>
              <Button
                type="submit"
                variant="primary"
                loading={loading}
                disabled={rawLink.trim() === ""}
                data-testid="join-link-submit"
              >
                {text.continue}
              </Button>
            </AdaptiveDialogFooter>
          </form>
        </AdaptiveDialogContent>
      </AdaptiveDialog>

      <ConfirmJoinProjectDialog
        open={open && previewed !== null}
        target={previewed === null ? null : { kind: "link", code: previewed.code, preview: previewed.preview }}
        onOpenChange={(next) => {
          if (!next) closeAll();
        }}
      />
    </>
  );
}
