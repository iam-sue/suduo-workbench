import { useEffect, useState } from "react";
import { useT } from "../../i18n/provider.js";
import { showMessage } from "../../ui/message.js";
import { useCloudFeatureState } from "../requirements/cloud-features.js";
import { ConfirmJoinProjectDialog } from "./ConfirmJoinProjectDialog.js";
import { clearPendingInviteCode, normalizeServerBaseUrl, usePendingInviteCode } from "./link.js";

/**
 * 承接未登录时暂存在 sessionStorage 里的邀请码（需求 4.2、技术设计 6.2）：
 * - 登录 / 注册成功后只在暂存的服务地址与当前服务器一致且云端支持 `project_invitations_v1` 时弹出「确认加入」对话框；
 * - 地址不一致时静默清掉不请求；云端不支持时清掉不请求并提示一句；
 * - 用完（加入 / 打开 / 取消 / 关闭）立即清掉。
 */
export function PendingInviteJoinDialog({
  signedIn,
  currentBaseUrl,
  onJoined,
  onOpenProject,
}: {
  signedIn: boolean;
  currentBaseUrl: string | null;
  onJoined?(projectId: string): Promise<void> | void;
  onOpenProject?(projectId: string): Promise<void> | void;
}) {
  const t = useT();
  const pending = usePendingInviteCode();
  const feature = useCloudFeatureState("project_invitations_v1");
  const [activeCode, setActiveCode] = useState<string | null>(null);

  useEffect(() => {
    if (!signedIn) {
      setActiveCode(null);
      return;
    }
    if (pending === null) return;
    const normalizedCurrent = currentBaseUrl === null ? "" : normalizeServerBaseUrl(currentBaseUrl);
    if (normalizedCurrent === "" || normalizedCurrent !== normalizeServerBaseUrl(pending.baseUrl)) {
      clearPendingInviteCode();
      setActiveCode(null);
      return;
    }
    if (activeCode !== null || feature.pending) return;
    if (!feature.supported) {
      clearPendingInviteCode();
      showMessage(t.projectInvitations.joinLink.unsupportedServer, "info", {
        id: "pending-invite-unsupported",
      });
      return;
    }
    setActiveCode(pending.code);
  }, [signedIn, currentBaseUrl, pending, activeCode, feature.pending, feature.supported, t]);

  const handleOpenChange = (next: boolean) => {
    if (!next) {
      clearPendingInviteCode();
      setActiveCode(null);
    }
  };

  return (
    <ConfirmJoinProjectDialog
      open={signedIn && activeCode !== null}
      target={activeCode === null ? null : { kind: "link", code: activeCode }}
      onOpenChange={handleOpenChange}
      {...(onJoined === undefined ? {} : { onJoined })}
      {...(onOpenProject === undefined ? {} : { onOpenProject })}
    />
  );
}
