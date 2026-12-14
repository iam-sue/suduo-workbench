import type { DesktopUpdateState } from "@suduo/client-contracts";
import { useEffect, useRef, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { desktopBridge } from "../../desktop/bridge.js";
import { formatUpdateSize } from "../../desktop/update-format.js";
import { useDesktopUpdate } from "../../desktop/update.js";
import { useT } from "../../i18n/provider.js";

const DISMISSED_KEY = "suduo.update.dismissed";

function readDismissed(): string | null {
  try {
    return window.localStorage.getItem(DISMISSED_KEY);
  } catch {
    return null;
  }
}

function dismissKeyFor(state: Extract<DesktopUpdateState, { kind: "available" | "scheduled" }>): string {
  const id = state.build ?? state.version;
  return state.kind === "scheduled" ? `scheduled:${id}` : id;
}

/**
 * 桌面应用有新版本时的横幅（D3 / 热更新 H4）：区分热更新、整包更新、无法安装说明与「下次启动时生效」，只提示、不强制（R5）。
 * 「稍后」按 build ?? version 记住收起的那一版（scheduled 加前缀分开记），下个构建或下个阶段照常提示。浏览器里不出现。
 */
export function UpdateBanner() {
  const t = useT();
  const text = t.shell.update;
  const state = useDesktopUpdate();
  const [dismissed, setDismissed] = useState<string | null>(() => readDismissed());
  const downloading = useRef(false);
  const [downloadFailed, setDownloadFailed] = useState<string | null>(null);

  useEffect(() => {
    if (state === null) return;
    if (state.kind === "downloading") {
      downloading.current = true;
      setDownloadFailed(null);
    } else if (state.kind === "failed" && downloading.current) {
      downloading.current = false;
      setDownloadFailed(state.message);
    } else if (state.kind !== "failed") {
      downloading.current = false;
      // 重新检查、又有新版本或已排程：上次下载失败的说明收起。
      if (state.kind === "available" || state.kind === "checking" || state.kind === "scheduled") setDownloadFailed(null);
    }
  }, [state]);

  if (state === null) return null;
  const bridge = desktopBridge();
  if (downloadFailed !== null) {
    return (
      <Banner
        tone="warning"
        className="mx-3 mt-3 shrink-0"
        data-testid="update-banner"
        actions={
          <Button size="sm" variant="ghost" onClick={() => setDownloadFailed(null)}>
            {text.close}
          </Button>
        }
      >
        {downloadFailed}
      </Banner>
    );
  }
  if (state.kind === "downloading") {
    return (
      <Banner tone="pending" className="mx-3 mt-3 shrink-0" data-testid="update-banner">
        {text.downloading(state.version, state.percent)}
      </Banner>
    );
  }
  if (state.kind !== "available" && state.kind !== "scheduled") return null;
  const dismissKey = dismissKeyFor(state);
  if (dismissed === dismissKey) return null;
  const later = () => {
    try {
      window.localStorage.setItem(DISMISSED_KEY, dismissKey);
    } catch {
      // 记不住就只是这次收起。
    }
    setDismissed(dismissKey);
  };
  if (state.kind === "scheduled") {
    return (
      <Banner
        tone="info"
        className="mx-3 mt-3 shrink-0"
        data-testid="update-banner"
        actions={
          <>
            <Button size="sm" variant="ghost" onClick={later} data-testid="update-later">
              {text.later}
            </Button>
            <Button size="sm" variant="primary" onClick={() => void bridge?.installUpdate()} data-testid="update-apply-now">
              {text.applyNow}
            </Button>
          </>
        }
      >
        {text.scheduled(state.version)}
      </Banner>
    );
  }
  const message = state.notice
    ? text.availableNotice(state.version, state.notice)
    : state.mode === "hot"
      ? text.availableHot(state.version, formatUpdateSize(state.sizeBytes))
      : text.available(state.version);
  return (
    <Banner
      tone="info"
      className="mx-3 mt-3 shrink-0"
      data-testid="update-banner"
      actions={
        <>
          <Button size="sm" variant="ghost" asChild>
            <a href={state.notesUrl} target="_blank" rel="noreferrer noopener">
              {text.notes}
            </a>
          </Button>
          <Button size="sm" variant="ghost" onClick={later} data-testid="update-later">
            {text.later}
          </Button>
          {state.notice ? null : (
            <Button size="sm" variant="primary" onClick={() => void bridge?.installUpdate()} data-testid="update-install">
              {state.mode === "hot" || state.canInstall ? text.install : text.download}
            </Button>
          )}
        </>
      }
    >
      {message}
    </Banner>
  );
}
