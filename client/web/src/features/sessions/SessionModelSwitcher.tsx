import type {
  AgentModelDefaultsDto,
  AgentSettingsDto,
  CodexLegacyProviderDto,
  CodexModelOptionDto,
  SessionDto,
} from "@suduo/client-contracts";
import { REASONING_EFFORTS } from "@suduo/client-contracts";
import { ChevronDownIcon, CpuIcon, Settings2Icon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "../../api/client.js";
import { usesSuDuoKey } from "../agents/access.js";
import type { ThreadSettings } from "../../event-projection/reducer.js";
import { knownAgentName } from "../agents/known-agents.js";
import { currentLocale } from "../../i18n/locale.js";
import { messagesFor, type Messages } from "../../i18n/messages/index.js";
import { useT } from "../../i18n/provider.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";

/**
 * 会话级模型与推理强度（需求 §4.5：输入框底栏「模型与推理强度（本会话）」）。
 * 只改这个会话，下个回合生效；「跟随默认」回到设置页里的全局默认。
 * 推理强度只列所选模型声明支持的档位（model/list 的 supportedReasoningEfforts）。
 */
/** 推理强度档位的显示名（需求 §5.1：不显示档位原值）；不认识的档位显示原值。 */
export function effortName(value: string, t: Messages = messagesFor(currentLocale())): string {
  const names: Readonly<Record<string, string>> = t.sessions.effort;
  return Object.hasOwn(names, value) ? (names[value] ?? value) : value;
}

/** gpt-5.6-sol → 5.6 Sol；空值显示「默认模型」。 */
export function prettifyModel(id: string | null, t: Messages = messagesFor(currentLocale())): string {
  if (id === null || id === "") return t.conversation.model.defaultModel;
  const pretty = id
    .replace(/^(gpt|openai)[-_]/i, "")
    .split(/[-_]/)
    .filter((part) => part !== "")
    .map((part) => (/^[a-z]/.test(part) ? part.charAt(0).toUpperCase() + part.slice(1) : part))
    .join(" ");
  return pretty === "" ? id : pretty;
}

/**
 * Agent 报的完整模型名 → 简短显示名（A4，非 Codex 的芯片）：claude-opus-4-5-20251101 → Opus 4.5；
 * 去掉 claude- 前缀与末尾日期，相邻的版本数字用点连起来，其余同 prettifyModel。
 */
export function prettifyAgentModel(id: string, t: Messages = messagesFor(currentLocale())): string {
  const short = id
    .replace(/^claude-/i, "")
    .replace(/-\d{8}$/, "")
    .replace(/(^|-)(\d+)-(\d+)(?=$|-|\[)/g, "$1$2.$3");
  return prettifyModel(short === "" ? id : short, t);
}

const FOLLOW = "__follow_default__";
const NO_DEFAULTS: AgentModelDefaultsDto = { model: null, effort: null };

/**
 * 先不提供的档位：ultra（「极致+」）会让模型自动把任务分派给子代理，而子代理线程的审批与事件
 * SuDuo 还挂不回父会话（审批会没人处理、回合卡住）。实测支持之前不在选项里给出；已保存的值照样保留。
 */
const WITHHELD_EFFORTS = new Set(["ultra"]);

export function offeredEfforts(declared: readonly string[]): string[] {
  return declared.filter((effort) => !WITHHELD_EFFORTS.has(effort));
}

/**
 * 模型菜单里可选的推理强度。Codex：所选模型声明的，没声明时给通用几档（旧服务端）。
 * 其他 Agent（A4，需求 4.6）：只列该模型支持的档位（可以是没有）；对不上模型时列这家报过的全部档位。
 */
export function menuEfforts(isCodex: boolean, selected: CodexModelOptionDto | undefined, items: readonly CodexModelOptionDto[]): string[] {
  if (isCodex) {
    return offeredEfforts(
      selected !== undefined && selected.supportedReasoningEfforts.length > 0
        ? selected.supportedReasoningEfforts
        : REASONING_EFFORTS.filter((value) => value !== "none" && value !== "max"),
    );
  }
  return offeredEfforts(selected !== undefined ? selected.supportedReasoningEfforts : [...new Set(items.flatMap((item) => item.supportedReasoningEfforts))]);
}

export function effortLabel(value: string | null, t: Messages = messagesFor(currentLocale())): string {
  if (value === null) return t.conversation.model.defaultEffort;
  return effortName(value, t);
}

/**
 * 会话里可选的模型（电脑的模型菜单、手机的会话设置）：每次打开都重新取，Agent 升级后开着的会话也能看到新模型。
 * 重取期间先显示上一次的，取不到也保留上一次的；从没取到过为 null（正在取）或空数组（取失败）。
 */
export function useSessionModels(agentId: string, open: boolean): CodexModelOptionDto[] | null {
  const t = useT();
  const messages = useRef(t);
  useEffect(() => {
    messages.current = t;
  });
  const [items, setItems] = useState<CodexModelOptionDto[] | null>(null);

  useEffect(() => {
    if (!open) return;
    // 关了又开时，先发的请求后回来不能盖掉新的。
    let latest = true;
    // Codex 用 model/list；其他 Agent 按自己的选项（多 Agent S5）。
    void (agentId === "codex" ? api.codexModels() : api.agentModels(agentId))
      .then((result) => {
        if (!latest) return;
        setItems(
          result.items ??
            result.models.map((id) => ({
              id,
              model: id,
              displayName: prettifyModel(id, messages.current),
              isDefault: false,
              supportedReasoningEfforts: [],
              defaultReasoningEffort: null,
            })),
        );
      })
      .catch(() => {
        if (latest) setItems((previous) => previous ?? []);
      });
    return () => {
      latest = false;
    };
  }, [agentId, open]);

  return items;
}

/** Codex 的全局默认模型与推理强度（会话里「跟随默认」指的就是它）。 */
export interface CodexDefaults {
  model: string | null;
  reasoningEffort: string | null;
}

/**
 * Codex 的全局默认：用 SuDuo 保管的 Key 且设了模型名时，会话默认就是这个模型名（Agent 接入整合 A2，服务端同一规则）；
 * 否则是 Codex 自己配置里的。推理强度一律按 Codex 自己的配置。都读不到为 null。
 */
export function codexDefaults(provider: CodexLegacyProviderDto | null, settings: AgentSettingsDto | null): CodexDefaults | null {
  const codex = settings?.agents.find((agent) => agent.id === "codex");
  const accessModel = codex !== undefined && usesSuDuoKey(codex) ? codex.model : null;
  if (provider === null && accessModel === null) return null;
  return { model: accessModel ?? provider?.model ?? null, reasoningEffort: provider?.reasoningEffort ?? null };
}

export function SessionModelSwitcher({
  session,
  provider,
  reported = null,
  open,
  onOpenChange,
  onChanged,
  onOpenSettings,
  onError,
}: {
  session: SessionDto;
  /** Codex 的全局默认（见 codexDefaults），用于说明「跟随默认」是什么。 */
  provider: CodexDefaults | null;
  /** Agent 报的当前实际设置（A4：Claude 实际用的模型、ACP 配置项的当前值）；非 Codex 的芯片据此显示。 */
  reported?: ThreadSettings | null;
  /** 由外面打开菜单（时间线的「换一个模型」）；不传时自己管。 */
  open?: boolean;
  onOpenChange?(open: boolean): void;
  onChanged(next: SessionDto): void;
  /** 去这家 Agent 的设置详情页（Codex 的全局默认与模型服务在 AI Agent › Codex 里，A1）。 */
  onOpenSettings(agentId: string): void;
  onError(cause: unknown): void;
}) {
  const t = useT();
  const text = t.conversation.model;
  const [saving, setSaving] = useState(false);
  const [innerOpen, setInnerOpen] = useState(false);
  const isOpen = open ?? innerOpen;
  const items = useSessionModels(session.agentId, isOpen);
  /** SuDuo 里给这家 Agent 设的默认（A4，各家含 Codex）；还没取到为 null。 */
  const [agentDefaults, setAgentDefaults] = useState<AgentModelDefaultsDto | null>(null);

  // 「跟随默认」实际会用 SuDuo 里给这家设的默认（服务端开回合时解析，各家含 Codex）：挂载时就取，芯片在打开菜单前
  // 也按它显示（A4 复核中 1）；取不到就当没设。
  useEffect(() => {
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
  }, [session.agentId]);

  const apply = async (patch: { model?: string | null; reasoningEffort?: string | null }) => {
    setSaving(true);
    try {
      onChanged(await api.updateSession(session.id, patch));
    } catch (cause) {
      onError(cause);
    } finally {
      setSaving(false);
    }
  };

  // 旧服务端的会话没有这两个字段：按「跟随默认」处理。
  const sessionModel = session.model ?? null;
  const sessionEffort = session.reasoningEffort ?? null;
  // 「跟随默认」实际会用的模型：SuDuo 里给这家设的默认（服务端开回合时同样解析，A4，各家含 Codex）；
  // 没设时 Codex = 它自己配置里的默认或「接入」里的模型名（codexDefaults），没配用 model/list 的默认；其他家 = 它报的默认模型。
  const isCodex = session.agentId === "codex";
  const ownDefault = items?.find((item) => item.isDefault)?.model ?? null;
  const suDuoDefault = agentDefaults?.model ?? null;
  const defaultModel = suDuoDefault ?? (isCodex ? (provider?.model ?? ownDefault) : ownDefault);
  const effectiveModel = sessionModel ?? defaultModel;
  const find = (model: string | null | undefined) => (model === null || model === undefined ? undefined : items?.find((item) => item.model === model || item.id === model));
  // 非 Codex 跟随默认时：先认 Agent 报的当前值（ACP 配置项），认不出（Claude 报的是完整模型名）再用它报的默认模型。
  const selected = isCodex || sessionModel !== null ? find(effectiveModel) : (find(reported?.model) ?? find(defaultModel));
  const efforts = menuEfforts(isCodex, selected, items ?? []);
  const modelOptions = items ?? [];
  // 芯片显示：本会话指定的 → Agent 报的实际模型（非 Codex，A4）→ 默认。
  const actualModel = isCodex ? null : (reported?.model ?? null);
  // Codex 照旧按模型名缩写；其他家先用它报的显示名（ACP 的取值常是 provider/model 这类长串）。
  const labelOf = (model: string) => (isCodex ? prettifyModel(model, t) : find(model)?.displayName || prettifyAgentModel(model, t));
  const chipLabel =
    sessionModel !== null ? labelOf(sessionModel) : actualModel !== null ? labelOf(actualModel) : defaultModel === null ? text.defaultModel : labelOf(defaultModel);
  const agentName = session.agent?.displayName ?? knownAgentName(session.agentId) ?? session.agentId;
  // SuDuo 的默认推理强度是配着默认模型设的：会话换了别的模型时，只在确知它支持这一档时才套用（与服务端同一规则）。
  const defaultEffort =
    agentDefaults?.effort != null &&
    (sessionModel === null || sessionModel === agentDefaults.model || (find(sessionModel)?.supportedReasoningEfforts.includes(agentDefaults.effort) ?? false))
      ? agentDefaults.effort
      : null;
  // 「跟随默认」旁的说明：实际会用的值；非 Codex 没设 SuDuo 默认时写「跟随 <Agent> 自己的默认」。
  const followModelNote = isCodex
    ? defaultModel === null ? "" : prettifyModel(defaultModel, t)
    : agentDefaults === null ? "" : suDuoDefault !== null ? labelOf(suDuoDefault) : text.followAgentDefault(agentName);
  const followEffortNote = isCodex
    ? defaultEffort !== null ? effortLabel(defaultEffort, t) : provider?.reasoningEffort ? effortLabel(provider.reasoningEffort, t) : ""
    : agentDefaults === null ? "" : defaultEffort !== null ? effortLabel(defaultEffort, t) : text.followAgentDefault(agentName);

  return (
    <DropdownMenu
      modal={false}
      open={isOpen}
      onOpenChange={(next) => {
        setInnerOpen(next);
        onOpenChange?.(next);
      }}
    >
      {/* 输入框底栏放不下时模型名截断（推理强度与图标保持完整），完整内容在菜单里。 */}
      <DropdownMenuTrigger
        className="inline-flex h-7 min-w-0 items-center gap-1.5 rounded-sm px-2 text-small text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 data-[state=open]:bg-muted [&>svg]:shrink-0"
        data-testid="model-chip"
        disabled={saving}
        title={actualModel === null ? text.chipTitle : `${text.actual(actualModel)}\n${text.chipTitle}`}
        data-actual-model={actualModel ?? undefined}
      >
        {saving ? <Spinner size="sm" /> : <CpuIcon className="size-3.5" aria-hidden="true" />}
        <span className="truncate">{chipLabel}</span>
        {sessionEffort !== null ? <span className="shrink-0 whitespace-nowrap text-subtle-foreground">{effortLabel(sessionEffort, t)}</span> : null}
        <ChevronDownIcon className="size-3 opacity-70" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="w-64" data-testid="model-menu">
        <DropdownMenuLabel>{text.menuLabel}</DropdownMenuLabel>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <span>{text.model}</span>
            <span className="ml-auto pl-6 text-caption text-muted-foreground">
              {sessionModel === null ? text.followDefault : prettifyModel(sessionModel, t)}
            </span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-h-80 w-64 overflow-y-auto">
            <DropdownMenuRadioGroup
              value={sessionModel ?? FOLLOW}
              onValueChange={(value) => {
                const model = value === FOLLOW ? null : value;
                // 换了模型而当前指定的推理强度它不支持：一起改回跟随默认，免得下一轮带着不支持的档位失败。
                const target = items?.find((item) => item.model === (model ?? defaultModel));
                const unsupported =
                  sessionEffort !== null &&
                  target !== undefined &&
                  target.supportedReasoningEfforts.length > 0 &&
                  !target.supportedReasoningEfforts.includes(sessionEffort);
                void apply(unsupported ? { model, reasoningEffort: null } : { model });
              }}
            >
              <DropdownMenuRadioItem value={FOLLOW} disabled={saving}>
                {text.followDefault}
                <span className="ml-auto min-w-0 truncate pl-4 text-caption text-muted-foreground" title={followModelNote} data-testid="model-follow-note">
                  {followModelNote}
                </span>
              </DropdownMenuRadioItem>
              {items === null ? <div className="px-2 py-1.5 text-caption text-subtle-foreground">{text.loading}</div> : null}
              {items !== null && modelOptions.length === 0 ? (
                <div className="px-2 py-1.5 text-caption text-subtle-foreground">{text.loadFailed}</div>
              ) : null}
              {modelOptions.map((item) => (
                <DropdownMenuRadioItem key={item.id} value={item.model} disabled={saving}>
                  <span className="truncate">{item.displayName || prettifyModel(item.model, t)}</span>
                  {item.isDefault ? <span className="ml-auto pl-3 text-caption text-muted-foreground">{text.isDefault}</span> : null}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <span>{text.effort}</span>
            <span className="ml-auto pl-6 text-caption text-muted-foreground">
              {sessionEffort === null ? text.followDefault : effortLabel(sessionEffort, t)}
            </span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-52">
            <DropdownMenuRadioGroup
              value={sessionEffort ?? FOLLOW}
              onValueChange={(value) => void apply({ reasoningEffort: value === FOLLOW ? null : value })}
            >
              <DropdownMenuRadioItem value={FOLLOW} disabled={saving}>
                {text.followDefault}
                <span className="ml-auto min-w-0 truncate pl-4 text-caption text-muted-foreground" title={followEffortNote} data-testid="effort-follow-note">
                  {followEffortNote}
                </span>
              </DropdownMenuRadioItem>
              {efforts.map((value) => (
                <DropdownMenuRadioItem key={value} value={value} disabled={saving}>
                  {effortLabel(value, t)}
                </DropdownMenuRadioItem>
              ))}
              {efforts.length === 0 && items !== null ? (
                <div className="px-2 py-1.5 text-caption text-subtle-foreground" data-testid="model-menu-no-efforts">
                  {text.noEfforts}
                </div>
              ) : null}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => onOpenSettings(session.agentId)}>
          <Settings2Icon />
          {isCodex ? text.openSettings : text.openAgentSettings}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
