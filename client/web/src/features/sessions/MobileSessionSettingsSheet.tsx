import type {
  AgentModelDefaultsDto,
  ApprovalMode,
  RuntimeApprovalMode,
  SessionDto,
} from "@suduo/client-contracts";
import { CheckIcon, Settings2Icon } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../../api/client.js";
import type { ThreadSettings } from "../../event-projection/reducer.js";
import type { ContextUsage } from "../../event-projection/timeline.js";
import { ConfirmDialog } from "../../feedback/components/index.js";
import type { Messages } from "../../i18n/messages/index.js";
import { useT } from "../../i18n/provider.js";
import { knownAgentName } from "../agents/known-agents.js";
import {
  effortLabel,
  menuEfforts,
  prettifyAgentModel,
  prettifyModel,
  useSessionModels,
  type CodexDefaults,
} from "./SessionModelSwitcher.js";
import {
  BottomSheet,
  BottomSheetContent,
  BottomSheetHeader,
  BottomSheetTitle,
} from "@/components/ui/bottom-sheet";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";

const MODES: readonly ApprovalMode[] = ["ask", "auto", "full"];
const NO_DEFAULTS: AgentModelDefaultsDto = { model: null, effort: null };

function formatTokensCompact(value: number): string {
  return value >= 1000 ? `${Math.round(value / 1000)}K` : String(value);
}

/** 手机输入框底栏一行摘要：「模型名 · 权限档位」（原型 08）。 */
export function mobileComposerSettingsSummary({
  session,
  provider,
  reported,
  canSwitchModel,
  t,
}: {
  session: SessionDto;
  provider: CodexDefaults | null;
  reported: ThreadSettings | null;
  canSwitchModel: boolean;
  t: Messages;
}): string {
  const modeLabel = t.settingsAgent.execution.modes[session.approvalMode].label;
  if (!canSwitchModel) return modeLabel;
  const isCodex = session.agentId === "codex";
  const rawModel = session.model ?? (isCodex ? (provider?.model ?? null) : (reported?.model ?? null));
  const modelLabel =
    rawModel === null
      ? t.conversation.model.defaultModel
      : isCodex
        ? prettifyModel(rawModel, t)
        : prettifyAgentModel(rawModel, t);
  return `${modelLabel} · ${modeLabel}`;
}

/**
 * 手机端「模型与权限档位」底部设置面板（技术设计 §三、原型 10）：
 * 模型列表（带勾选）、推理强度分段器、权限档位列表（完全访问标红并二次确认）、上下文用量。
 */
export function MobileSessionSettingsSheet({
  open,
  onOpenChange,
  session,
  provider,
  reported = null,
  canSwitchModel,
  approvalModeLocked = false,
  maxApprovalMode,
  usage = null,
  onSessionChange,
  onError,
  onOpenSettings,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  session: SessionDto;
  provider: CodexDefaults | null;
  reported?: ThreadSettings | null;
  canSwitchModel: boolean;
  approvalModeLocked?: boolean;
  maxApprovalMode?: ApprovalMode;
  usage?: ContextUsage | null;
  onSessionChange(next: SessionDto): void;
  onError(cause: unknown): void;
  /** 去这家 Agent 的设置页（同电脑模型菜单底部的「Codex 设置 / Agent 设置」）。 */
  onOpenSettings?(agentId: string): void;
}) {
  const t = useT();
  const text = t.conversation.mobile.composer;
  const modelText = t.conversation.model;
  const modeText = t.workbench.approvalMode;
  const modes = t.settingsAgent.execution.modes;

  const items = useSessionModels(session.agentId, open && canSwitchModel);
  const [agentDefaults, setAgentDefaults] = useState<AgentModelDefaultsDto | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmFull, setConfirmFull] = useState(false);

  useEffect(() => {
    if (!open || !canSwitchModel || agentDefaults !== null) return;
    let alive = true;
    void Promise.resolve()
      .then(() => api.agentSettings())
      .then((settings) => {
        if (alive) setAgentDefaults(settings.agents.find((agent) => agent.id === session.agentId)?.defaults ?? NO_DEFAULTS);
      })
      .catch(() => {
        if (alive) setAgentDefaults(NO_DEFAULTS);
      });
    return () => {
      alive = false;
    };
  }, [open, canSwitchModel, agentDefaults, session.agentId]);

  const applyPatch = async (patch: { model?: string | null; reasoningEffort?: string | null; approvalMode?: RuntimeApprovalMode }) => {
    setSaving(true);
    try {
      onSessionChange(await api.updateSession(session.id, patch));
    } catch (cause) {
      onError(cause);
    } finally {
      setSaving(false);
    }
  };

  const isCodex = session.agentId === "codex";
  const sessionModel = session.model ?? null;
  const sessionEffort = session.reasoningEffort ?? null;
  const ownDefault = items?.find((item) => item.isDefault)?.model ?? null;
  const suDuoDefault = agentDefaults?.model ?? null;
  const defaultModel = suDuoDefault ?? (isCodex ? (provider?.model ?? ownDefault) : ownDefault);
  const effectiveModel = sessionModel ?? defaultModel;
  const findModel = (model: string | null | undefined) =>
    model === null || model === undefined ? undefined : items?.find((item) => item.model === model || item.id === model);
  const selected = isCodex || sessionModel !== null ? findModel(effectiveModel) : (findModel(reported?.model) ?? findModel(defaultModel));
  const efforts = menuEfforts(isCodex, selected, items ?? []);
  const modelOptions = items ?? [];
  const agentName = session.agent?.displayName ?? knownAgentName(session.agentId) ?? session.agentId;
  const followModelNote = isCodex
    ? defaultModel === null
      ? ""
      : prettifyModel(defaultModel, t)
    : agentDefaults === null
      ? ""
      : suDuoDefault !== null
        ? findModel(suDuoDefault)?.displayName || prettifyAgentModel(suDuoDefault, t)
        : modelText.followAgentDefault(agentName);
  // 推理强度「跟随默认」后面的说明，同电脑模型菜单。
  // SuDuo 的默认推理强度是配着默认模型设的：换了别的模型时，只在确知它支持这一档时才套用（同电脑与服务端规则）。
  const defaultEffort =
    agentDefaults?.effort != null &&
    (sessionModel === null ||
      sessionModel === agentDefaults.model ||
      (findModel(sessionModel)?.supportedReasoningEfforts.includes(agentDefaults.effort) ?? false))
      ? agentDefaults.effort
      : null;
  const followEffortNote = isCodex
    ? defaultEffort !== null
      ? effortLabel(defaultEffort, t)
      : provider?.reasoningEffort
        ? effortLabel(provider.reasoningEffort, t)
        : ""
    : agentDefaults === null
      ? ""
      : defaultEffort !== null
        ? effortLabel(defaultEffort, t)
        : modelText.followAgentDefault(agentName);

  const permissionChoices: readonly RuntimeApprovalMode[] =
    session.agent?.readOnlyCapable === true || session.approvalMode === "readonly" ? ["readonly", ...MODES] : MODES;

  const chooseMode = (mode: RuntimeApprovalMode) => {
    if (mode === session.approvalMode) return;
    if (mode === "full") {
      setConfirmFull(true);
      return;
    }
    void applyPatch({ approvalMode: mode });
  };

  const contextRatio =
    usage !== null && usage.contextWindow !== null && usage.contextWindow > 0
      ? Math.min(1, usage.usedTokens / usage.contextWindow)
      : null;
  const contextPercent = contextRatio === null ? null : Math.round(contextRatio * 100);

  return (
    <>
      <BottomSheet open={open} onOpenChange={onOpenChange}>
        <BottomSheetContent showCloseButton data-testid="mobile-session-settings-sheet">
          <BottomSheetHeader>
            <BottomSheetTitle className="flex items-center gap-2">
              <span>{text.settingsTitle}</span>
              {saving ? <Spinner size="sm" /> : null}
            </BottomSheetTitle>
          </BottomSheetHeader>

          <div className="flex flex-col gap-4">
            {canSwitchModel ? (
              <>
                <section className="flex flex-col gap-1.5" aria-label={text.modelSection}>
                  <span className="text-caption font-medium text-subtle-foreground">{text.modelSection}</span>
                  <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
                    <button
                      type="button"
                      disabled={saving}
                      data-testid="mobile-model-option"
                      data-model="__default__"
                      aria-pressed={sessionModel === null}
                      onClick={() => void applyPatch({ model: null })}
                      className="flex min-h-12 w-full items-center gap-3 px-3.5 py-2.5 text-left outline-none active:bg-muted disabled:opacity-50"
                    >
                      <span className="min-w-0 flex-1">
                        <span className={cn("block text-body text-foreground", sessionModel === null && "font-semibold")}>
                          {modelText.followDefault}
                        </span>
                        {followModelNote === "" ? null : (
                          <span className="block truncate text-caption text-subtle-foreground">{followModelNote}</span>
                        )}
                      </span>
                      {sessionModel === null ? <CheckIcon className="size-4.5 shrink-0 text-primary-text" aria-hidden="true" /> : null}
                    </button>
                    {items === null ? (
                      <div className="flex min-h-11 items-center gap-2 px-3.5 text-caption text-subtle-foreground">
                        <Spinner size="sm" />
                        <span>{modelText.loading}</span>
                      </div>
                    ) : null}
                    {items !== null && modelOptions.length === 0 ? (
                      <div className="flex min-h-11 items-center px-3.5 text-caption text-subtle-foreground" data-testid="mobile-model-load-failed">
                        {modelText.loadFailed}
                      </div>
                    ) : null}
                    {modelOptions.map((option) => {
                      const active = sessionModel === option.model;
                      return (
                        <button
                          key={option.id}
                          type="button"
                          disabled={saving}
                          data-testid="mobile-model-option"
                          data-model={option.model}
                          aria-pressed={active}
                          onClick={() => {
                            const unsupported =
                              sessionEffort !== null &&
                              option.supportedReasoningEfforts.length > 0 &&
                              !option.supportedReasoningEfforts.includes(sessionEffort);
                            void applyPatch(unsupported ? { model: option.model, reasoningEffort: null } : { model: option.model });
                          }}
                          className="flex min-h-12 w-full items-center gap-3 px-3.5 py-2.5 text-left outline-none active:bg-muted disabled:opacity-50"
                        >
                          <span className={cn("min-w-0 flex-1 truncate text-body text-foreground", active && "font-semibold")}>
                            {option.displayName || prettifyModel(option.model, t)}
                          </span>
                          {active ? <CheckIcon className="size-4.5 shrink-0 text-primary-text" aria-hidden="true" /> : null}
                        </button>
                      );
                    })}
                  </div>
                </section>

                {efforts.length === 0 ? null : (
                  <section className="flex flex-col gap-1.5" aria-label={text.effortSection}>
                    <span className="text-caption font-medium text-subtle-foreground">{text.effortSection}</span>
                    <div className="flex items-center gap-1 rounded-xl bg-muted p-1" role="radiogroup" aria-label={text.effortSection}>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={sessionEffort === null}
                        disabled={saving}
                        data-testid="mobile-effort-option"
                        data-effort="__default__"
                        onClick={() => void applyPatch({ reasoningEffort: null })}
                        className={cn(
                          "flex min-h-10 min-w-0 flex-1 items-center justify-center rounded-lg px-2 text-small transition-colors",
                          sessionEffort === null
                            ? "bg-card font-semibold text-foreground shadow-1"
                            : "text-muted-foreground active:text-foreground",
                        )}
                      >
                        <span className="flex flex-col items-center leading-tight">
                          <span>{modelText.defaultEffort}</span>
                          {followEffortNote === "" ? null : (
                            <span className="max-w-full truncate text-caption font-normal text-subtle-foreground" data-testid="mobile-effort-follow-note">
                              {followEffortNote}
                            </span>
                          )}
                        </span>
                      </button>
                      {efforts.map((value) => {
                        const active = sessionEffort === value;
                        return (
                          <button
                            key={value}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            disabled={saving}
                            data-testid="mobile-effort-option"
                            data-effort={value}
                            onClick={() => void applyPatch({ reasoningEffort: value })}
                            className={cn(
                              "flex min-h-10 min-w-0 flex-1 items-center justify-center rounded-lg px-2 text-small transition-colors",
                              active
                                ? "bg-card font-semibold text-foreground shadow-1"
                                : "text-muted-foreground active:text-foreground",
                            )}
                          >
                            {effortLabel(value, t)}
                          </button>
                        );
                      })}
                    </div>
                  </section>
                )}
              </>
            ) : null}

            <section className="flex flex-col gap-1.5" aria-label={text.permissionSection}>
              <span className="text-caption font-medium text-subtle-foreground">{text.permissionSection}</span>
              <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
                {permissionChoices.map((mode) => {
                  const active = session.approvalMode === mode;
                  const blocked = approvalModeLocked && mode === "full" && maxApprovalMode !== "full";
                  const isFull = mode === "full";
                  return (
                    <button
                      key={mode}
                      type="button"
                      disabled={saving || blocked}
                      data-testid="mobile-permission-option"
                      data-mode={mode}
                      aria-pressed={active}
                      onClick={() => chooseMode(mode)}
                      className="flex min-h-14 w-full items-center gap-3 px-3.5 py-2.5 text-left outline-none active:bg-muted disabled:opacity-45"
                    >
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className={cn("text-body font-medium", isFull ? "text-danger" : "text-foreground", active && "font-semibold")}>
                          {modes[mode].label}
                        </span>
                        <span className="text-caption text-subtle-foreground">
                          {blocked
                            ? modeText.locked
                            : `${modeText.descriptions[mode]}${isFull ? text.fullAccessHint : ""}`}
                        </span>
                      </span>
                      {active ? <CheckIcon className="size-4.5 shrink-0 text-primary-text" aria-hidden="true" /> : null}
                    </button>
                  );
                })}
              </div>
            </section>

            {usage !== null && usage.contextWindow !== null && contextPercent !== null ? (
              <div
                className="flex items-center justify-between rounded-xl border border-border bg-muted/60 px-3.5 py-3 text-small"
                data-testid="mobile-settings-context"
              >
                <span className="text-muted-foreground">{text.contextUsage}</span>
                <span className="font-mono font-medium text-foreground">
                  {formatTokensCompact(usage.usedTokens)} / {formatTokensCompact(usage.contextWindow)} · {contextPercent}%
                </span>
              </div>
            ) : null}

            {onOpenSettings === undefined ? null : (
              <button
                type="button"
                data-testid="mobile-settings-open-agent"
                onClick={() => {
                  onOpenChange(false);
                  onOpenSettings(session.agentId);
                }}
                className="flex min-h-12 w-full items-center gap-3 rounded-xl border border-border bg-card px-3.5 text-left text-body text-foreground outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Settings2Icon className="size-4.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{isCodex ? modelText.openSettings : modelText.openAgentSettings}</span>
              </button>
            )}
          </div>
        </BottomSheetContent>
      </BottomSheet>

      <ConfirmDialog
        open={confirmFull}
        onOpenChange={setConfirmFull}
        title={modeText.fullConfirm.title}
        description={modeText.fullConfirm.description}
        confirmLabel={modeText.fullConfirm.confirm}
        onConfirm={() => {
          setConfirmFull(false);
          void applyPatch({ approvalMode: "full" });
        }}
      />
    </>
  );
}
