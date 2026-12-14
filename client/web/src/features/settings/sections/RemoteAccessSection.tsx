import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  validateRemoteAccessKey,
  type RemoteAccessConflict,
  type RemoteAccessKeyActionRequest,
  type RemoteAccessKeyState,
  type RemoteAccessState,
  type RemoteAccessStatus,
  type RemoteAccessUnbindResponse,
  type RemoteDeviceView,
  type RemotePairingCodeResponse,
} from "@suduo/client-contracts";
import {
  ChevronDownIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  EyeIcon,
  EyeOffIcon,
  LogInIcon,
  MoreHorizontalIcon,
  PencilIcon,
  QrCodeIcon,
  RefreshCwIcon,
  RotateCwIcon,
  Trash2Icon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { renderSVG } from "uqr";
import {
  AdaptiveDialog,
  AdaptiveDialogContent,
  AdaptiveDialogDescription,
  AdaptiveDialogFooter,
  AdaptiveDialogHeader,
  AdaptiveDialogTitle,
} from "@/components/ui/adaptive-dialog";
import { AdaptiveMenu, AdaptiveMenuContent, AdaptiveMenuItem, AdaptiveMenuTrigger } from "@/components/ui/adaptive-menu";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { api, ApiClientError } from "../../../api/client.js";
import { isRemote } from "../../../app/remote.js";
import { classifyFailure } from "../../../feedback/classify.js";
import { ConfirmDialog, InlineError, RegionError } from "../../../feedback/components/index.js";
import { reportFailure } from "../../../feedback/report.js";
import { useT } from "../../../i18n/provider.js";
import { formatDateTime, formatRelativeTime } from "../../../ui/format.js";
import { useLayoutTier } from "../../../ui/layout-tier.js";
import { showMessage } from "../../../ui/message.js";
import { formatCountdown } from "../../lark/LarkLoginDialog.js";
import {
  ItemList,
  ItemRow,
  rowDescId,
  rowLabelId,
  SectionSkeleton,
  SettingsBlock,
  SettingsRow,
  SettingsSection,
  StatusPill,
} from "../components/kit.js";
import { remoteAccessDevicesQuery, remoteAccessKeyQuery, remoteAccessQuery, settingsKeys } from "../queries.js";

const CLOUDFLARED_RELEASES_URL = "https://github.com/cloudflare/cloudflared/releases";

/** 配对对话框打开、Cloudflare 登录进行中或隧道处于 connecting / error 时的轮询间隔。 */
export const REMOTE_ACCESS_FAST_POLL_MS = 3_000;
/** 稳定空闲态的轮询间隔。 */
export const REMOTE_ACCESS_IDLE_POLL_MS = 30_000;

export function remoteAccessPollIntervalMs(
  pairDialogOpen: boolean,
  state: RemoteAccessState | undefined,
): number {
  if (
    pairDialogOpen ||
    (state !== undefined &&
      (state.login !== null ||
        state.status === "connecting" ||
        state.status === "error" ||
        // 一键安装在后台下载，装完要尽快看到结果。
        state.install?.status === "installing"))
  ) {
    return REMOTE_ACCESS_FAST_POLL_MS;
  }
  return REMOTE_ACCESS_IDLE_POLL_MS;
}

const STATUS_TONE: Record<RemoteAccessStatus, "neutral" | "warning" | "success" | "danger"> = {
  not_installed: "neutral",
  signed_out: "neutral",
  no_tunnel: "neutral",
  off: "neutral",
  connecting: "warning",
  connected: "success",
  error: "danger",
};

type PendingConfirm =
  | { kind: "disable" }
  | { kind: "unbind"; remote: boolean }
  | { kind: "change_hostname"; hostname: string; overwrite: boolean }
  | { kind: "remove_self"; deviceId: string }
  | { kind: "regenerate_key" };

/** 把暂停截止 ISO 时间格式化为本地 hh:mm（24 小时制）。 */
function formatPauseTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

/** 已有隧道的 4 种状态（未装 / 未登录 / 未建隧道之外）。 */
function hasConfiguredTunnel(status: RemoteAccessStatus): boolean {
  return status === "off" || status === "connecting" || status === "connected" || status === "error";
}

/** 仅放入 uqr 生成的 SVG 字符串，不拼接外部 HTML。 */
function renderSafeQrSvg(url: string): string {
  const svg = renderSVG(url, { border: 2 });
  return svg.startsWith("<svg") && svg.endsWith("</svg>") ? svg : "";
}

/** 离指定 ISO 时间还剩多少毫秒（每秒更新；为 null 时不计时）。 */
function useRemainingMs(expiresAt: string | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (expiresAt === null) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [expiresAt]);
  if (expiresAt === null) return 0;
  const target = Date.parse(expiresAt);
  if (Number.isNaN(target)) return 0;
  return target - now;
}

/**
 * 设置 › 远程访问（经用户自己的 Cloudflare 隧道在 iPad 等设备上远程使用 Mac 上的 SuDuo）。
 * 布局：状态与地址 → Cloudflare 与 cloudflared → 已配对的设备与操作记录。
 * 通过 react-query 按状态自适应轮询（活跃 3 秒 / 稳定 30 秒 + 窗口聚焦刷新），不额外占用常驻 SSE 连接；
 * 远程时对会导致当前设备断开的操作先弹确认。
 */
export function RemoteAccessSection() {
  const t = useT();
  const text = t.remoteAccess;
  const phone = useLayoutTier() === "phone";
  const queryClient = useQueryClient();

  const [toggling, setToggling] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [editingPath, setEditingPath] = useState(false);
  const [pathDraft, setPathDraft] = useState("");
  const [startingLogin, setStartingLogin] = useState(false);
  const [editingHostname, setEditingHostname] = useState(false);
  const [hostnameDraft, setHostnameDraft] = useState("");
  const [hostnameError, setHostnameError] = useState<string | null>(null);
  const [creatingTunnel, setCreatingTunnel] = useState(false);
  const [conflict, setConflict] = useState<RemoteAccessConflict | null>(null);
  const [loginRequired, setLoginRequired] = useState(false);
  const [unbinding, setUnbinding] = useState(false);
  const [unbindResult, setUnbindResult] = useState<RemoteAccessUnbindResponse | null>(null);
  const [pairDialogOpen, setPairDialogOpen] = useState(false);
  /** 打开配对对话框时已有的设备：之后列表里出现不在其中的设备，就关掉二维码并提示（不比时间，两台设备的时钟可能不准）。 */
  const [pairBaseline, setPairBaseline] = useState<ReadonlySet<string> | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [keyBusy, setKeyBusy] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);

  const stateQuery = useQuery({
    ...remoteAccessQuery,
    refetchOnWindowFocus: "always",
    refetchInterval: (query) => remoteAccessPollIntervalMs(pairDialogOpen, query.state.data),
  });
  const pollIntervalMs = remoteAccessPollIntervalMs(pairDialogOpen, stateQuery.data);
  const devicesQuery = useQuery({
    ...remoteAccessDevicesQuery,
    refetchOnWindowFocus: "always",
    refetchInterval: pollIntervalMs,
  });
  const keyQuery = useQuery({
    ...remoteAccessKeyQuery,
    refetchOnWindowFocus: "always",
    refetchInterval: pollIntervalMs,
  });

  // 配对对话框开着时，新设备扫码成功：关掉二维码并提示是哪台设备。
  useEffect(() => {
    if (!pairDialogOpen || devicesQuery.data === undefined) return;
    const ids = devicesQuery.data.devices.map((device) => device.id);
    if (pairBaseline === null) {
      setPairBaseline(new Set(ids));
      return;
    }
    const paired = devicesQuery.data.devices.find((device) => !pairBaseline.has(device.id));
    if (paired === undefined) return;
    setPairDialogOpen(false);
    setPairBaseline(null);
    showMessage(text.pair.paired(paired.name), "success");
  }, [devicesQuery.data, pairDialogOpen, pairBaseline, text]);

  const state = stateQuery.data;
  const prevLoginRef = useRef<RemoteAccessState["login"]>(null);
  useEffect(() => {
    const currentLogin = state?.login ?? null;
    if (prevLoginRef.current !== null && currentLogin === null) {
      // 登录完成后自动收起「改域名要再登录一次 Cloudflare」提示，保留已填域名方便直接提交。
      setLoginRequired(false);
    }
    prevLoginRef.current = currentLogin;
  }, [state?.login]);

  const applyEnabled = async (enabled: boolean) => {
    setToggling(true);
    try {
      const next = await api.setRemoteAccessEnabled({ enabled });
      queryClient.setQueryData<RemoteAccessState>(settingsKeys.remoteAccess, next);
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.toggle.failed });
    } finally {
      setToggling(false);
    }
  };

  const handleToggle = (nextEnabled: boolean) => {
    if (!nextEnabled && isRemote()) {
      setPendingConfirm({ kind: "disable" });
      return;
    }
    void applyEnabled(nextEnabled);
  };

  const [startingInstall, setStartingInstall] = useState(false);
  const installCloudflared = async () => {
    setStartingInstall(true);
    try {
      const next = await api.installRemoteAccessCloudflared();
      queryClient.setQueryData<RemoteAccessState>(settingsKeys.remoteAccess, next);
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.cloudflared.installStartFailed });
    } finally {
      setStartingInstall(false);
    }
  };
  // 一键安装在后台跑，结果经状态推送回来：从「安装中」变成找到了 cloudflared 时提示一句。
  const wasInstallingRef = useRef(false);
  useEffect(() => {
    const installing = state?.install?.status === "installing";
    if (wasInstallingRef.current && !installing && state?.cloudflared != null && state.install == null) {
      showMessage(text.cloudflared.installed(state.cloudflared.version), "success");
    }
    wasInstallingRef.current = installing;
  }, [state, text.cloudflared]);

  const detectCloudflared = async () => {
    setDetecting(true);
    try {
      const trimmed = pathDraft.trim();
      const next = await api.setRemoteAccessCloudflared({ path: trimmed === "" ? null : trimmed });
      queryClient.setQueryData<RemoteAccessState>(settingsKeys.remoteAccess, next);
      setEditingPath(false);
      showMessage(text.cloudflared.detected, "success");
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.cloudflared.detectFailed });
    } finally {
      setDetecting(false);
    }
  };

  const startLogin = async () => {
    setStartingLogin(true);
    try {
      const login = await api.startRemoteAccessLogin();
      queryClient.setQueryData<RemoteAccessState>(settingsKeys.remoteAccess, (prev) =>
        prev === undefined ? prev : { ...prev, login },
      );
      setLoginRequired(false);
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.login.failed });
    } finally {
      setStartingLogin(false);
    }
  };

  const executeCreateTunnel = async (hostname: string, overwrite: boolean) => {
    setCreatingTunnel(true);
    setHostnameError(null);
    setLoginRequired(false);
    try {
      const response = await api.createRemoteAccessTunnel(overwrite ? { hostname, overwrite: true } : { hostname });
      queryClient.setQueryData<RemoteAccessState>(settingsKeys.remoteAccess, response.state);
      if (response.conflict !== null) {
        setConflict(response.conflict);
      } else {
        setConflict(null);
        setEditingHostname(false);
        setHostnameDraft("");
        setUnbindResult(null);
        showMessage(text.hostname.created, "success");
      }
    } catch (cause) {
      if (cause instanceof ApiClientError && cause.code === "REMOTE_ACCESS_LOGIN_REQUIRED") {
        setLoginRequired(true);
        setConflict(null);
      } else {
        reportFailure(cause, { surface: "action", title: text.hostname.failed });
      }
    } finally {
      setCreatingTunnel(false);
    }
  };

  const submitTunnel = (overwrite: boolean) => {
    const trimmed = hostnameDraft.trim();
    if (trimmed === "") {
      setHostnameError(text.hostname.required);
      return;
    }
    setHostnameError(null);
    const changingExisting = state !== undefined && hasConfiguredTunnel(state.status);
    if (changingExisting && isRemote() && !overwrite) {
      setPendingConfirm({ kind: "change_hostname", hostname: trimmed, overwrite: false });
      return;
    }
    void executeCreateTunnel(trimmed, overwrite);
  };

  const executeUnbind = async () => {
    setUnbinding(true);
    try {
      const result = await api.unbindRemoteAccess();
      queryClient.setQueryData<RemoteAccessState>(settingsKeys.remoteAccess, result.state);
      void queryClient.invalidateQueries({ queryKey: settingsKeys.remoteAccessDevices });
      setUnbindResult(result);
      setConflict(null);
      setEditingHostname(false);
      setLoginRequired(false);
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.unbind.failed });
    } finally {
      setUnbinding(false);
    }
  };

  const executeRemoveDevice = async (deviceId: string) => {
    setRemovingId(deviceId);
    try {
      await api.removeRemoteDevice(deviceId);
      void queryClient.invalidateQueries({ queryKey: settingsKeys.remoteAccessDevices });
      showMessage(text.devices.removed, "success");
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.devices.removeFailed });
    } finally {
      setRemovingId(null);
    }
  };

  const requestRemoveDevice = (device: RemoteDeviceView) => {
    if (device.current && isRemote()) {
      setPendingConfirm({ kind: "remove_self", deviceId: device.id });
      return;
    }
    void executeRemoveDevice(device.id);
  };

  const executeKeyAction = async (
    body: RemoteAccessKeyActionRequest,
    successToast?: string,
  ): Promise<boolean> => {
    setKeyBusy(true);
    try {
      const next = await api.updateRemoteAccessKey(body);
      queryClient.setQueryData<RemoteAccessKeyState>(settingsKeys.remoteAccessKey, next);
      if (successToast !== undefined) {
        showMessage(successToast, "success");
      }
      return true;
    } catch (cause) {
      if (body.action === "set" && cause instanceof ApiClientError && cause.code === "VALIDATION_ERROR") {
        throw cause;
      }
      reportFailure(cause, { surface: "action", title: text.accessKey.updateFailed });
      return false;
    } finally {
      setKeyBusy(false);
    }
  };

  const copyText = (value: string, successText: string) => {
    void navigator.clipboard
      .writeText(value)
      .then(() => showMessage(successText, "success"))
      .catch(() => showMessage(text.status.copyFailed, "warning"));
  };

  if (stateQuery.isPending) {
    return (
      <SettingsSection id="remote-access" description={text.description}>
        <SectionSkeleton rows={4} label={text.loading} />
      </SettingsSection>
    );
  }

  if (state === undefined) {
    const failure = classifyFailure(stateQuery.error);
    return (
      <SettingsSection id="remote-access" description={text.description}>
        <RegionError
          kind={failure.kind}
          message={text.loadFailed(failure.message)}
          onRetry={() => void stateQuery.refetch()}
          busy={stateQuery.isFetching}
        />
      </SettingsSection>
    );
  }

  const hasTunnel = hasConfiguredTunnel(state.status);
  const showUrl = (state.status === "connecting" || state.status === "connected") && state.hostname !== null;
  const remoteUrl = state.hostname === null ? null : `https://${state.hostname}`;
  const canPair = state.status === "connected";
  const showLoginRow = state.status === "signed_out" || state.login !== null;
  const showHostnameRow = state.status === "no_tunnel" || hasTunnel;
  const showUnbindRow = state.status !== "not_installed" && state.status !== "signed_out";

  const confirmMeta = confirmDialogMeta(pendingConfirm, text);

  return (
    <SettingsSection id="remote-access" description={text.description}>
      <SettingsRow anchor="remote-access-status" title={text.status.title}>
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="inline-flex" data-testid="remote-access-status" data-status={state.status}>
              <StatusPill tone={STATUS_TONE[state.status]}>{text.status[state.status]}</StatusPill>
            </span>
            {showUrl && remoteUrl !== null ? (
              <>
                <code className="rounded-sm bg-muted px-2 py-0.5 font-mono text-small text-foreground" data-testid="remote-access-url">
                  {remoteUrl}
                </code>
                <Button
                  size="sm"
                  variant="secondary"
                  type="button"
                  onClick={() => copyText(remoteUrl, text.status.copied)}
                  data-testid="remote-access-copy-url"
                >
                  <CopyIcon />
                  {text.status.copyUrl}
                </Button>
              </>
            ) : null}
          </div>
          <p className="m-0 text-caption text-muted-foreground" data-testid="remote-access-notice">
            {text.status.notice}
          </p>
        </div>
      </SettingsRow>

      {hasTunnel ? (
        <SettingsRow anchor="remote-access-enabled" title={text.toggle.title} description={text.toggle.description}>
          <div className="flex flex-col gap-2.5">
            <Switch
              aria-labelledby={rowLabelId("remote-access-enabled")}
              aria-describedby={rowDescId("remote-access-enabled")}
              checked={state.enabled}
              disabled={toggling}
              onCheckedChange={handleToggle}
              data-testid="remote-access-toggle"
            />
            {state.status === "error" ? (
              <Banner
                tone="danger"
                title={text.toggle.errorTitle}
                className="items-start"
                data-testid="remote-access-error"
                actions={
                  <Button
                    size="sm"
                    variant="secondary"
                    type="button"
                    loading={toggling}
                    onClick={() => void applyEnabled(true)}
                    data-testid="remote-access-retry"
                  >
                    <RotateCwIcon />
                    {text.toggle.retry}
                  </Button>
                }
              >
                <div className="flex flex-col gap-1.5">
                  {state.error?.message ? <span>{state.error.message}</span> : null}
                  {state.error && state.error.recentOutput.length > 0 ? (
                    <Collapsible>
                      <CollapsibleTrigger
                        type="button"
                        className="inline-flex items-center gap-1 text-caption text-muted-foreground underline-offset-2 hover:underline"
                        data-testid="remote-access-error-toggle"
                      >
                        <ChevronDownIcon aria-hidden="true" className="size-3.5" />
                        {text.toggle.recentOutput}
                      </CollapsibleTrigger>
                      <CollapsibleContent>
                        <pre
                          className="m-0 mt-1.5 max-h-40 overflow-auto rounded-sm bg-code-bg p-2 font-mono text-caption whitespace-pre-wrap text-muted-foreground"
                          data-testid="remote-access-error-output"
                        >
                          {state.error.recentOutput.join("\n")}
                        </pre>
                      </CollapsibleContent>
                    </Collapsible>
                  ) : null}
                </div>
              </Banner>
            ) : null}
          </div>
        </SettingsRow>
      ) : null}

      <SettingsBlock id="remote-access-cloudflare" title={text.blocks.cloudflareTitle}>
        {unbindResult !== null ? (
          <Banner tone="info" className="mt-3" data-testid="remote-access-unbind-result">
            {[
              text.unbind.done,
              unbindResult.dnsRecordHostname === null ? null : text.unbind.deleteDnsHint(unbindResult.dnsRecordHostname),
              unbindResult.tunnelDeleted ? null : text.unbind.deleteTunnelHint,
            ]
              .filter(Boolean)
              .join(" ")}
          </Banner>
        ) : null}

        <SettingsRow anchor="remote-access-cloudflared" title={text.cloudflared.title} description={text.cloudflared.description}>
          {state.status === "not_installed" || state.cloudflared === null ? (
            <div className="flex flex-col gap-2.5" data-testid="remote-access-not-installed">
              <p className="m-0 text-small font-medium text-warning">{text.cloudflared.notInstalled}</p>
              <div className="flex flex-col gap-1.5" data-testid="remote-access-install">
                <Button
                  type="button"
                  className="w-fit max-md:min-h-11"
                  loading={startingInstall || state.install?.status === "installing"}
                  onClick={() => void installCloudflared()}
                  data-testid="remote-access-install-cloudflared"
                >
                  <DownloadIcon aria-hidden="true" />
                  {state.install?.status === "installing" ? text.cloudflared.installing : text.cloudflared.oneClick}
                </Button>
                <span className="text-caption text-muted-foreground">{text.cloudflared.oneClickHint}</span>
                {state.install?.status === "failed" ? (
                  <Banner tone="warning" data-testid="remote-access-install-failed" data-reason={state.install.reason}>
                    <div className="flex flex-col gap-1">
                      <span className="font-medium">{text.cloudflared.installFailedTitle}</span>
                      <span>{text.cloudflared.installFailed[state.install.reason]}</span>
                      <code className="font-mono text-caption break-all whitespace-pre-wrap text-muted-foreground">{state.install.detail}</code>
                    </div>
                  </Banner>
                ) : null}
              </div>
              <div className="flex flex-col gap-1.5 text-caption text-muted-foreground">
                <span>{text.cloudflared.installIntro}</span>
                <code className="w-fit rounded-sm bg-code-bg px-2 py-1 font-mono text-caption text-foreground">
                  {text.cloudflared.installHomebrew}
                </code>
                <span className="inline-flex flex-wrap items-center gap-1">
                  {text.cloudflared.installOrDownload}
                  <a
                    href={CLOUDFLARED_RELEASES_URL}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="inline-flex items-center gap-0.5 text-primary-text underline-offset-2 hover:underline"
                  >
                    {text.cloudflared.releasesLink}
                    <ExternalLinkIcon aria-hidden="true" className="size-3" />
                  </a>
                </span>
              </div>
              <CloudflaredPathForm
                value={pathDraft}
                onChange={setPathDraft}
                detecting={detecting}
                onSubmit={() => void detectCloudflared()}
              />
            </div>
          ) : (
            <div className="flex flex-col gap-2.5">
              <div className="flex flex-wrap items-center gap-2 text-small" data-testid="remote-access-cloudflared-info">
                <span className="text-foreground">{text.cloudflared.version(state.cloudflared.version)}</span>
                <code className="rounded-sm bg-muted px-1.5 py-0.5 font-mono text-caption text-muted-foreground">
                  {state.cloudflared.path}
                </code>
                {!editingPath ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    type="button"
                    onClick={() => {
                      setPathDraft(state.cloudflared?.path ?? "");
                      setEditingPath(true);
                    }}
                    data-testid="remote-access-cloudflared-change"
                  >
                    {text.cloudflared.changePath}
                  </Button>
                ) : null}
              </div>
              {editingPath ? (
                <CloudflaredPathForm
                  value={pathDraft}
                  onChange={setPathDraft}
                  detecting={detecting}
                  onSubmit={() => void detectCloudflared()}
                  onCancel={() => setEditingPath(false)}
                />
              ) : null}
            </div>
          )}
        </SettingsRow>

        {showLoginRow ? (
          <CloudflareLoginRow
            login={state.login}
            starting={startingLogin}
            onStart={() => void startLogin()}
          />
        ) : null}

        {showHostnameRow ? (
          <SettingsRow anchor="remote-access-hostname" title={text.hostname.title} description={text.hostname.description}>
            {state.status === "no_tunnel" || editingHostname ? (
              <div className="flex flex-col gap-2.5">
                <Field label={text.hostname.inputLabel} error={hostnameError ?? undefined}>
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      className="min-w-0 flex-1 font-mono"
                      placeholder={text.hostname.placeholder}
                      value={hostnameDraft}
                      onChange={(event) => {
                        setHostnameDraft(event.target.value);
                        setHostnameError(null);
                      }}
                      spellCheck={false}
                      autoComplete="off"
                      disabled={creatingTunnel}
                      data-testid="remote-access-hostname-input"
                    />
                    <Button
                      size="sm"
                      variant="primary"
                      type="button"
                      loading={creatingTunnel}
                      onClick={() => submitTunnel(false)}
                      data-testid="remote-access-tunnel-create"
                    >
                      {hasTunnel ? text.hostname.save : text.hostname.create}
                    </Button>
                    {hasTunnel ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        type="button"
                        disabled={creatingTunnel}
                        onClick={() => {
                          setEditingHostname(false);
                          setConflict(null);
                          setLoginRequired(false);
                          setHostnameError(null);
                        }}
                        data-testid="remote-access-hostname-cancel"
                      >
                        {text.hostname.cancel}
                      </Button>
                    ) : null}
                  </div>
                </Field>

                {loginRequired ? (
                  <Banner
                    tone="warning"
                    data-testid="remote-access-login-required"
                    actions={
                      <Button
                        size="sm"
                        variant="primary"
                        type="button"
                        loading={startingLogin}
                        onClick={() => void startLogin()}
                        data-testid="remote-access-relogin"
                      >
                        <LogInIcon />
                        {text.hostname.reloginAction}
                      </Button>
                    }
                  >
                    {text.hostname.loginRequired}
                  </Banner>
                ) : null}

                {conflict !== null ? (
                  <div
                    className="flex flex-col gap-2 rounded-md border border-warning/40 bg-warning-soft p-3 text-small"
                    data-testid="remote-access-conflict"
                    role="alert"
                  >
                    <p className="m-0 font-medium text-foreground">{text.hostname.conflictTitle}</p>
                    {conflict.records.length > 0 ? (
                      <ul
                        aria-label={text.hostname.conflictRecordsLabel}
                        className="m-0 flex list-none flex-col gap-1 p-0"
                        data-testid="remote-access-conflict-records"
                      >
                        {conflict.records.map((record, index) => (
                          <li key={`${record.type}-${record.value}-${String(index)}`} className="flex items-center gap-2 font-mono text-caption text-foreground">
                            <span className="rounded-xs bg-muted px-1.5 py-0.5 font-medium">{record.type}</span>
                            <span className="break-all">{record.value}</span>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                    <p className="m-0 text-caption text-muted-foreground">{conflict.message}</p>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        size="sm"
                        variant="danger"
                        type="button"
                        loading={creatingTunnel}
                        onClick={() => submitTunnel(true)}
                        data-testid="remote-access-conflict-overwrite"
                      >
                        {text.hostname.conflictOverwrite}
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        type="button"
                        disabled={creatingTunnel}
                        onClick={() => setConflict(null)}
                        data-testid="remote-access-conflict-cancel"
                      >
                        {text.hostname.conflictCancel}
                      </Button>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <code className="rounded-sm bg-muted px-2 py-0.5 font-mono text-small text-foreground" data-testid="remote-access-current-hostname">
                  {state.hostname}
                </code>
                <Button
                  size="sm"
                  variant="secondary"
                  type="button"
                  onClick={() => {
                    setHostnameDraft(state.hostname ?? "");
                    setEditingHostname(true);
                    setConflict(null);
                    setLoginRequired(false);
                    setHostnameError(null);
                  }}
                  data-testid="remote-access-change-hostname"
                >
                  {text.hostname.change}
                </Button>
              </div>
            )}
          </SettingsRow>
        ) : null}

        {showUnbindRow ? (
          <SettingsRow anchor="remote-access-unbind" title={text.unbind.title} description={text.unbind.description}>
            <div>
              <Button
                size="sm"
                variant="danger-ghost"
                type="button"
                loading={unbinding}
                onClick={() => setPendingConfirm({ kind: "unbind", remote: isRemote() })}
                data-testid="remote-access-unbind"
              >
                <Trash2Icon />
                {text.unbind.action}
              </Button>
            </div>
          </SettingsRow>
        ) : null}
      </SettingsBlock>

      <SettingsBlock id="remote-access-devices" title={text.blocks.devicesTitle}>
        <AccessKeyRow
          keyState={keyQuery.data}
          isPending={keyQuery.isPending}
          isError={keyQuery.isError}
          error={keyQuery.error}
          isFetching={keyQuery.isFetching}
          busy={keyBusy}
          onRetry={() => void keyQuery.refetch()}
          onCopy={(key) => copyText(key, text.accessKey.copied)}
          onRequestRegenerate={() => setPendingConfirm({ kind: "regenerate_key" })}
          onSetKey={(key) => executeKeyAction({ action: "set", key }, text.accessKey.saved)}
          onToggleEnabled={(enabled) => void executeKeyAction({ action: enabled ? "enable" : "disable" })}
          onUnpause={() => void executeKeyAction({ action: "unpause" }, text.accessKey.unpaused)}
        />

        <SettingsRow anchor="remote-access-pair" title={text.pair.title} description={text.pair.description}>
          <div className="flex flex-wrap items-center gap-2.5">
            <Button
              size="sm"
              variant="primary"
              type="button"
              disabled={!canPair}
              disabledReason={canPair ? undefined : text.pair.needConnected}
              onClick={() => {
                setPairBaseline(devicesQuery.data === undefined ? null : new Set(devicesQuery.data.devices.map((device) => device.id)));
                setPairDialogOpen(true);
              }}
              data-testid="remote-access-pair-button"
            >
              <QrCodeIcon />
              {text.pair.action}
            </Button>
            {canPair ? null : (
              <span className="text-caption text-muted-foreground" data-testid="remote-access-pair-hint">
                {text.pair.needConnected}
              </span>
            )}
          </div>
        </SettingsRow>

        <SettingsRow anchor="remote-access-device-list" title={text.devices.title} description={text.devices.description} stacked>
          {devicesQuery.isPending ? (
            <SectionSkeleton rows={2} label={text.devices.title} />
          ) : devicesQuery.isError ? (
            <RegionError
              kind={classifyFailure(devicesQuery.error).kind}
              message={text.devicesLoadFailed(classifyFailure(devicesQuery.error).message)}
              onRetry={() => void devicesQuery.refetch()}
              busy={devicesQuery.isFetching}
            />
          ) : devicesQuery.data.devices.length === 0 ? (
            <p className="m-0 text-small text-muted-foreground" data-testid="remote-access-devices-empty">
              {text.devices.empty}
            </p>
          ) : (
            <ItemList label={text.devices.listLabel} data-testid="remote-access-device-list">
              {devicesQuery.data.devices.map((device) => (
                <ItemRow
                  key={device.id}
                  data-testid="remote-access-device"
                  data-device-id={device.id}
                  data-current={String(device.current)}
                >
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-body font-medium text-foreground">{device.name}</span>
                      {device.current ? (
                        <span className="inline-flex" data-testid="remote-access-device-current">
                          <StatusPill tone="success">{text.devices.currentBadge}</StatusPill>
                        </span>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-caption text-muted-foreground">
                      <span>{text.devices.pairedAt(formatDateTime(device.pairedAt))}</span>
                      <span>
                        {device.pairedBy.kind === "local"
                          ? text.devices.pairedByMac
                          : device.pairedBy.kind === "key"
                            ? text.devices.pairedByKey
                            : text.devices.pairedByDevice(device.pairedBy.name)}
                      </span>
                      <span title={formatDateTime(device.lastUsedAt)}>
                        {text.devices.lastUsed(formatRelativeTime(device.lastUsedAt))}
                      </span>
                    </div>
                  </div>
                  {phone ? (
                    <AdaptiveMenu modal={false}>
                      <AdaptiveMenuTrigger asChild>
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          type="button"
                          className="size-11"
                          aria-label={t.shell.mobile.moreActions}
                          disabled={removingId === device.id}
                        >
                          <MoreHorizontalIcon />
                        </Button>
                      </AdaptiveMenuTrigger>
                      <AdaptiveMenuContent align="end" title={device.name}>
                        <AdaptiveMenuItem
                          variant="danger"
                          data-testid="remote-access-device-remove"
                          onSelect={() => requestRemoveDevice(device)}
                        >
                          <Trash2Icon />
                          {text.devices.remove}
                        </AdaptiveMenuItem>
                      </AdaptiveMenuContent>
                    </AdaptiveMenu>
                  ) : (
                    <Button
                      size="sm"
                      variant="danger-ghost"
                      type="button"
                      loading={removingId === device.id}
                      onClick={() => requestRemoveDevice(device)}
                      data-testid="remote-access-device-remove"
                    >
                      <Trash2Icon />
                      {text.devices.remove}
                    </Button>
                  )}
                </ItemRow>
              ))}
            </ItemList>
          )}
        </SettingsRow>

        <SettingsRow anchor="remote-access-activity" title={text.activity.title} description={text.activity.description} stacked>
          {devicesQuery.data === undefined ? null : devicesQuery.data.activity.length === 0 ? (
            <p className="m-0 text-small text-muted-foreground" data-testid="remote-access-activity-empty">
              {text.activity.empty}
            </p>
          ) : (
            <ItemList label={text.activity.listLabel} data-testid="remote-access-activity-list">
              {devicesQuery.data.activity.map((entry, index) => {
                const actionLabel = text.activity.actions[entry.action];
                const summary =
                  entry.detail !== null && entry.detail !== ""
                    ? text.activity.withDetail(actionLabel, entry.detail)
                    : actionLabel;
                return (
                  <ItemRow
                    key={`${entry.at}-${entry.deviceId}-${entry.action}-${String(index)}`}
                    className="min-h-11 py-2"
                    data-testid="remote-access-activity-item"
                    data-action={entry.action}
                  >
                    <span className="shrink-0 text-caption tabular-nums text-subtle-foreground" title={formatDateTime(entry.at)}>
                      {formatRelativeTime(entry.at)}
                    </span>
                    <span className="shrink-0 text-small font-medium text-foreground">{entry.deviceName}</span>
                    <span className="min-w-0 flex-1 text-small text-muted-foreground">{summary}</span>
                  </ItemRow>
                );
              })}
            </ItemList>
          )}
        </SettingsRow>
      </SettingsBlock>

      <PairingDialog
        open={pairDialogOpen}
        onOpenChange={setPairDialogOpen}
        remoteUrl={remoteUrl}
        onCopy={(url) => copyText(url, text.pair.linkCopied)}
      />

      <ConfirmDialog
        open={pendingConfirm !== null}
        onOpenChange={(open) => {
          if (!open) setPendingConfirm(null);
        }}
        title={confirmMeta.title}
        description={confirmMeta.description}
        confirmLabel={confirmMeta.confirmLabel}
        onConfirm={() => {
          const action = pendingConfirm;
          setPendingConfirm(null);
          if (action === null) return;
          switch (action.kind) {
            case "disable":
              void applyEnabled(false);
              break;
            case "unbind":
              void executeUnbind();
              break;
            case "change_hostname":
              void executeCreateTunnel(action.hostname, action.overwrite);
              break;
            case "remove_self":
              void executeRemoveDevice(action.deviceId);
              break;
            case "regenerate_key":
              void executeKeyAction({ action: "regenerate" }, text.accessKey.regenerated);
              break;
          }
        }}
      />
    </SettingsSection>
  );
}

function CloudflaredPathForm({
  value,
  onChange,
  detecting,
  onSubmit,
  onCancel,
}: {
  value: string;
  onChange(value: string): void;
  detecting: boolean;
  onSubmit(): void;
  onCancel?: () => void;
}) {
  const text = useT().remoteAccess.cloudflared;
  return (
    <Field label={text.pathLabel}>
      <div className="flex flex-wrap items-center gap-2 max-md:flex-col max-md:items-stretch">
        <Input
          className="min-w-0 flex-1 font-mono"
          placeholder={text.pathPlaceholder}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          spellCheck={false}
          autoComplete="off"
          disabled={detecting}
          data-testid="remote-access-cloudflared-path"
        />
        <Button
          size="sm"
          variant="secondary"
          type="button"
          className="max-md:min-h-11"
          loading={detecting}
          onClick={onSubmit}
          data-testid="remote-access-cloudflared-detect"
        >
          <RotateCwIcon />
          {text.detect}
        </Button>
        {onCancel === undefined ? null : (
          <Button
            size="sm"
            variant="ghost"
            type="button"
            className="max-md:min-h-11"
            disabled={detecting}
            onClick={onCancel}
            data-testid="remote-access-cloudflared-cancel"
          >
            {text.cancel}
          </Button>
        )}
      </div>
    </Field>
  );
}

function CloudflareLoginRow({
  login,
  starting,
  onStart,
}: {
  login: RemoteAccessState["login"];
  starting: boolean;
  onStart(): void;
}) {
  const text = useT().remoteAccess.login;
  const remaining = useRemainingMs(login?.expiresAt ?? null);
  const expired = login !== null && remaining <= 0;

  return (
    <SettingsRow anchor="remote-access-login" title={text.title} description={text.description}>
      {login === null ? (
        <div>
          <Button
            size="sm"
            variant="primary"
            type="button"
            loading={starting}
            onClick={onStart}
            data-testid="remote-access-login-start"
          >
            <LogInIcon />
            {text.start}
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-2" data-testid="remote-access-login-pending">
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="primary" asChild>
              <a href={login.url} target="_blank" rel="noreferrer noopener" data-testid="remote-access-login-url">
                {text.openLink}
                <ExternalLinkIcon />
              </a>
            </Button>
            {expired ? (
              <Button
                size="sm"
                variant="secondary"
                type="button"
                loading={starting}
                onClick={onStart}
                data-testid="remote-access-login-start"
              >
                <RefreshCwIcon />
                {text.startAgain}
              </Button>
            ) : (
              <span className="text-caption tabular-nums text-muted-foreground" data-testid="remote-access-login-countdown">
                {text.expiresIn(formatCountdown(remaining))}
              </span>
            )}
          </div>
          {expired ? (
            <p className="m-0 text-caption text-warning" data-testid="remote-access-login-expired">
              {text.expired}
            </p>
          ) : null}
          <code className="break-all rounded-sm bg-muted px-2 py-1 font-mono text-caption text-muted-foreground">
            {login.url}
          </code>
          <p className="m-0 text-caption text-muted-foreground">{text.hint}</p>
        </div>
      )}
    </SettingsRow>
  );
}

function AccessKeyRow({
  keyState,
  isPending,
  isError,
  error,
  isFetching,
  busy,
  onRetry,
  onCopy,
  onRequestRegenerate,
  onSetKey,
  onToggleEnabled,
  onUnpause,
}: {
  keyState: RemoteAccessKeyState | undefined;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  isFetching: boolean;
  busy: boolean;
  onRetry(): void;
  onCopy(key: string): void;
  onRequestRegenerate(): void;
  onSetKey(key: string): Promise<boolean>;
  onToggleEnabled(enabled: boolean): void;
  onUnpause(): void;
}) {
  const text = useT().remoteAccess.accessKey;
  const [revealed, setRevealed] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);

  const handleSaveCustom = async () => {
    const result = validateRemoteAccessKey(draft);
    if (!result.ok) {
      setValidationError(
        result.reason === "too_short"
          ? text.errorTooShort
          : result.reason === "too_long"
            ? text.errorTooLong
            : text.errorNeedLetterAndDigit,
      );
      return;
    }
    setValidationError(null);
    try {
      const saved = await onSetKey(result.key);
      if (saved) {
        setEditing(false);
        setDraft("");
      }
    } catch (cause) {
      if (cause instanceof ApiClientError) {
        setValidationError(cause.message);
      }
    }
  };

  return (
    <SettingsRow anchor="remote-access-key" title={text.title} description={text.description}>
      {isPending ? (
        <SectionSkeleton rows={1} label={text.title} />
      ) : isError || keyState === undefined ? (
        <RegionError
          kind={classifyFailure(error).kind}
          message={text.loadFailed(classifyFailure(error).message)}
          onRetry={onRetry}
          busy={isFetching}
        />
      ) : (
        <div className="flex flex-col gap-3" data-testid="remote-access-key-row">
          <div className="flex flex-wrap items-center gap-2">
            <code
              className="rounded-sm bg-muted px-2.5 py-1 font-mono text-body tracking-widest text-foreground"
              data-testid="remote-access-key-value"
            >
              {revealed ? keyState.key : "••••••"}
            </code>
            <Button
              size="sm"
              variant="secondary"
              type="button"
              onClick={() => setRevealed((prev) => !prev)}
              data-testid="remote-access-key-reveal"
            >
              {revealed ? <EyeOffIcon /> : <EyeIcon />}
              {revealed ? text.hide : text.show}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              type="button"
              onClick={() => onCopy(keyState.key)}
              data-testid="remote-access-key-copy"
            >
              <CopyIcon />
              {text.copy}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              type="button"
              disabled={busy}
              onClick={onRequestRegenerate}
              data-testid="remote-access-key-regenerate"
            >
              <RefreshCwIcon />
              {text.regenerate}
            </Button>
            {!editing ? (
              <Button
                size="sm"
                variant="ghost"
                type="button"
                disabled={busy}
                onClick={() => {
                  setDraft("");
                  setValidationError(null);
                  setEditing(true);
                }}
                data-testid="remote-access-key-custom"
              >
                <PencilIcon />
                {text.custom}
              </Button>
            ) : null}
          </div>

          {editing ? (
            <Field label={text.customLabel} error={validationError ?? undefined}>
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  className="min-w-0 flex-1 font-mono uppercase"
                  placeholder={text.customPlaceholder}
                  value={draft}
                  onChange={(event) => {
                    setDraft(event.target.value);
                    setValidationError(null);
                  }}
                  maxLength={64}
                  spellCheck={false}
                  autoComplete="off"
                  disabled={busy}
                  data-testid="remote-access-key-input"
                />
                <Button
                  size="sm"
                  variant="primary"
                  type="button"
                  loading={busy}
                  onClick={() => void handleSaveCustom()}
                  data-testid="remote-access-key-save"
                >
                  {text.save}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setEditing(false);
                    setDraft("");
                    setValidationError(null);
                  }}
                  data-testid="remote-access-key-cancel"
                >
                  {text.cancel}
                </Button>
              </div>
            </Field>
          ) : null}

          <div className="flex items-center gap-2.5">
            <Switch
              id="remote-access-key-enabled-switch"
              checked={keyState.enabled}
              disabled={busy}
              onCheckedChange={onToggleEnabled}
              data-testid="remote-access-key-toggle"
            />
            <label htmlFor="remote-access-key-enabled-switch" className="cursor-pointer text-small text-foreground">
              {text.allowLoginLabel}
            </label>
          </div>

          {keyState.paused !== null ? (
            <Banner
              tone="warning"
              data-testid="remote-access-key-paused"
              actions={
                <Button
                  size="sm"
                  variant="secondary"
                  type="button"
                  loading={busy}
                  onClick={onUnpause}
                  data-testid="remote-access-key-unpause"
                >
                  {text.unpause}
                </Button>
              }
            >
              {text.pausedUntil(formatPauseTime(keyState.paused.until))}
            </Banner>
          ) : null}
        </div>
      )}
    </SettingsRow>
  );
}

function PairingDialog({
  open,
  onOpenChange,
  remoteUrl,
  onCopy,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  remoteUrl: string | null;
  onCopy(url: string): void;
}) {
  const text = useT().remoteAccess.pair;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState<RemotePairingCodeResponse | null>(null);

  const generate = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await api.createRemotePairingCode();
      setCode(next);
    } catch (cause) {
      setError(classifyFailure(cause).message);
      setCode(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) {
      void generate();
    } else {
      setCode(null);
      setError(null);
    }
  }, [open, generate]);

  const remaining = useRemainingMs(open ? (code?.expiresAt ?? null) : null);
  const expired = code !== null && remaining <= 0;
  const qrSvg = useMemo(() => (code === null ? "" : renderSafeQrSvg(code.url)), [code]);

  return (
    <AdaptiveDialog open={open} onOpenChange={onOpenChange}>
      <AdaptiveDialogContent size="sm" data-testid="remote-access-pair-dialog">
        <AdaptiveDialogHeader>
          <AdaptiveDialogTitle>{text.dialogTitle}</AdaptiveDialogTitle>
          <AdaptiveDialogDescription>{text.dialogDescription}</AdaptiveDialogDescription>
        </AdaptiveDialogHeader>
        <div className="flex flex-col items-center gap-3 py-2">
          {loading ? (
            <p role="status" className="m-0 flex items-center gap-2 py-8 text-small text-muted-foreground">
              <Spinner size="sm" />
              {text.loading}
            </p>
          ) : error !== null ? (
            <div className="flex w-full flex-col items-center gap-3">
              <InlineError kind="unknown">{error}</InlineError>
              <Button size="sm" variant="secondary" type="button" onClick={() => void generate()} data-testid="remote-access-pair-regenerate">
                <RefreshCwIcon />
                {text.regenerate}
              </Button>
            </div>
          ) : code !== null ? (
            <>
              <div
                className="flex size-48 items-center justify-center rounded-md border border-border bg-white p-2 [&_svg]:block [&_svg]:size-full"
                data-testid="remote-access-pair-qr"
                dangerouslySetInnerHTML={{ __html: qrSvg }}
              />
              {expired ? (
                <div className="flex flex-col items-center gap-2">
                  <p className="m-0 text-small text-warning" data-testid="remote-access-pair-expired">
                    {text.expired}
                  </p>
                  <Button size="sm" variant="primary" type="button" onClick={() => void generate()} data-testid="remote-access-pair-regenerate">
                    <RefreshCwIcon />
                    {text.regenerate}
                  </Button>
                </div>
              ) : (
                <p className="m-0 text-caption tabular-nums text-muted-foreground" data-testid="remote-access-pair-countdown">
                  {text.expiresIn(formatCountdown(remaining))}
                </p>
              )}
              <code
                className="w-full break-all rounded-sm bg-muted px-2.5 py-1.5 font-mono text-caption text-foreground select-all"
                data-testid="remote-access-pair-url"
              >
                {code.url}
              </code>
              <Button size="sm" variant="secondary" type="button" onClick={() => onCopy(code.url)} data-testid="remote-access-pair-copy">
                <CopyIcon />
                {text.copyLink}
              </Button>
              {remoteUrl !== null ? (
                <p className="m-0 text-center text-caption text-muted-foreground" data-testid="remote-access-pair-key-hint">
                  {text.keyLoginHint(remoteUrl)}
                </p>
              ) : null}
            </>
          ) : null}
        </div>
        <AdaptiveDialogFooter>
          <Button size="sm" variant="ghost" type="button" className="max-md:min-h-11 max-md:w-full" onClick={() => onOpenChange(false)}>
            {text.close}
          </Button>
        </AdaptiveDialogFooter>
      </AdaptiveDialogContent>
    </AdaptiveDialog>
  );
}

function confirmDialogMeta(
  pending: PendingConfirm | null,
  text: ReturnType<typeof useT>["remoteAccess"],
): { title: string; description: string; confirmLabel: string } {
  if (pending === null) {
    return { title: "", description: "", confirmLabel: "" };
  }
  switch (pending.kind) {
    case "disable":
      return {
        title: text.disconnectConfirm.titleDisable,
        description: text.disconnectConfirm.body,
        confirmLabel: text.disconnectConfirm.confirmDisable,
      };
    case "unbind":
      return pending.remote
        ? {
            title: text.disconnectConfirm.titleUnbind,
            description: text.disconnectConfirm.body,
            confirmLabel: text.disconnectConfirm.confirmUnbind,
          }
        : {
            title: text.unbind.confirmTitle,
            description: text.unbind.confirmDescription,
            confirmLabel: text.unbind.confirmAction,
          };
    case "change_hostname":
      return {
        title: text.disconnectConfirm.titleChangeHostname,
        description: text.disconnectConfirm.bodyChangeHostname,
        confirmLabel: text.disconnectConfirm.confirmChangeHostname,
      };
    case "remove_self":
      return {
        title: text.disconnectConfirm.titleRemoveSelf,
        description: text.disconnectConfirm.body,
        confirmLabel: text.disconnectConfirm.confirmRemoveSelf,
      };
    case "regenerate_key":
      return {
        title: text.accessKey.regenerateConfirmTitle,
        description: text.accessKey.regenerateConfirmDescription,
        confirmLabel: text.accessKey.regenerateConfirmAction,
      };
  }
}
