import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { SUDUO_KEY_AGENT_IDS, type AgentDto } from "@suduo/client-contracts";
import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronDownIcon,
  CircleCheckIcon,
  CopyIcon,
  LaptopIcon,
  RotateCwIcon,
  XCircleIcon,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { api, type RequirementsProjectDto, type RequirementsSettingsDto } from "../../api/client.js";
import { classifyFailure } from "../../feedback/classify.js";
import { InlineError } from "../../feedback/components/index.js";
import { reportFailure } from "../../feedback/report.js";
import type { Failure } from "../../feedback/types.js";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { RadioCard, RadioGroup } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { rememberProjectId } from "../project-context.js";
import { projectsQuery, queryKeys, settingsQuery } from "../queries.js";
import { summarizeDoctor, type SummaryStatus } from "./doctor-summary.js";
import {
  readSetupAgents,
  recordAgentsPending,
  recordMappingPending,
  recordRuntimePending,
  rememberSetupAgents,
} from "./setup-pending.js";
import { LoginForm } from "./LoginForm.js";
import { useCarried, useCarrySource, useT } from "../../i18n/provider.js";
import { useLayoutTier } from "../../ui/layout-tier.js";
import { isUsable, localAgentsKey, localAgentsQuery, needsAttention, putLocalAgent } from "../../features/agents/queries.js";
import { openSettings, ReadinessCard } from "../../features/agents/ReadinessCard.js";
import { AgentLoginRow, AccessPanel } from "../../features/settings/sections/agents/AccessPanel.js";
import { agentStatusDetail, copyInstallCommand, STATUS_TONE, useAgentControls } from "../../features/settings/sections/AgentsSection.js";
import { ItemList, ItemRow, StatusPill } from "../../features/settings/components/kit.js";
import { doctorQuery } from "../../features/settings/queries.js";
import {
  clearPendingInviteCode,
  normalizeServerBaseUrl,
  parseInviteLink,
  PendingInviteJoinDialog,
  readPendingInviteCode,
  savePendingInviteCode,
} from "../../features/project-invitations/index.js";

/**
 * 首启向导（需求 §4.2；Agent 接入整合 A3，D7 / 4.9）：连接团队服务（含登录）→ 选择 AI Agent（检测本机已装的，可多选）
 * → 完成所选 Agent 的接入（可跳过）→ 关联项目代码 → 完成（含本机环境的一行汇总）。
 * 当前步骤写在 URL（?step=），刷新后回到同一步；前置条件不满足时不能跳步。原「检查本机环境」里只针对 Codex 的模型、Key 警告去掉，
 * Node、Git、本机服务的检查并进完成页。
 */
const STEPS = ["service", "agents", "access", "project", "done"] as const;
/** 路由的 ?step= 校验（加减步骤时只改上面这一处；测试与路由共用）。 */
export function validateSetupSearch(search: Record<string, unknown>): { step?: number } {
  const step = Number(search["step"]);
  return Number.isInteger(step) && step >= 1 && step <= STEPS.length ? { step } : {};
}

/** 「我的工作」里待办回到向导的哪一步（关联代码目录）。 */
export const SETUP_PROJECT_STEP = STEPS.indexOf("project") + 1;

export function SetupPage() {
  const t = useT();
  const text = t.setup.wizard;
  const search = useSearch({ strict: false }) as { step?: number };
  const navigate = useNavigate();
  const settings = useQuery(settingsQuery).data;
  const requested = search.step ?? 1;
  // 前置条件不满足时不允许跳步：没连上团队服务、没登录都只能在第 1 步（登录并在第 1 步里）。
  const maxStep = settings?.configured !== true || settings.session === null ? 1 : STEPS.length;
  const step = Math.min(requested, maxStep);
  const go = (next: number) => void navigate({ to: "/setup", search: { step: next } });

  return (
    <div className="flex min-h-dvh w-full bg-background text-foreground">
      <aside className="hidden w-[400px] shrink-0 flex-col gap-10 border-r border-border bg-card px-12 py-14 lg:flex">
        <div className="flex items-center gap-2.5">
          <span className="flex size-8 items-center justify-center rounded-[9px] bg-foreground text-small font-semibold text-background">
            SD
          </span>
          <span className="text-page font-semibold">SuDuo</span>
        </div>
        <div className="flex flex-col gap-2">
          <h1 className="m-0 text-display font-semibold">{text.title}</h1>
          <p className="m-0 text-body text-muted-foreground">{text.intro}</p>
        </div>
        <ol aria-label={text.stepsLabel} className="m-0 flex list-none flex-col gap-1 p-0">
          {STEPS.map((key, index) => {
            const item = text.steps[key];
            const number = index + 1;
            const done = number < step;
            const current = number === step;
            return (
              <li
                key={key}
                aria-current={current ? "step" : undefined}
                className={cn("flex h-12 items-center gap-3 rounded-md px-3", current && "bg-muted")}
              >
                <span
                  className={cn(
                    "flex size-6 shrink-0 items-center justify-center rounded-full border-[1.5px] text-caption font-semibold",
                    done && "border-success bg-success text-background",
                    current && "border-primary bg-primary text-primary-foreground",
                    !done && !current && "border-border-strong text-subtle-foreground",
                  )}
                >
                  {done ? <CheckIcon className="size-3.5" strokeWidth={3} /> : number}
                </span>
                <span className="flex flex-col leading-[18px]">
                  <span className={cn("text-body", current ? "font-semibold" : "font-medium", !done && !current && "text-muted-foreground")}>
                    {item.title}
                  </span>
                  <span className="text-caption text-subtle-foreground">{item.hint}</span>
                </span>
              </li>
            );
          })}
        </ol>
        <p className="mt-auto mb-0 text-caption text-subtle-foreground">{text.help}</p>
      </aside>

      <main className="flex flex-1 items-center justify-center px-6 py-12 max-md:items-stretch max-md:justify-start max-md:px-4 max-md:pt-[calc(var(--safe-top)+16px)] max-md:pb-[calc(var(--safe-bottom)+24px)]">
        <div className="flex w-[min(560px,100%)] flex-col gap-6 max-md:flex-1 max-md:gap-5">
          <div className="flex flex-col gap-1.5">
            <div className="hidden items-center gap-2 pb-1 max-md:flex">
              <span className="flex size-7 items-center justify-center rounded-[7px] bg-foreground text-caption font-semibold text-background">
                SD
              </span>
              <span className="text-section font-semibold">SuDuo</span>
              <span className="ml-auto text-caption text-subtle-foreground">{text.progress(step, STEPS.length)}</span>
            </div>
            <div className="hidden h-1 w-full overflow-hidden rounded-full bg-muted max-md:block" aria-hidden="true">
              <div
                className="h-full rounded-full bg-primary transition-[width] duration-(--dur-fast)"
                style={{ width: `${String(Math.round((step / STEPS.length) * 100))}%` }}
              />
            </div>
            <span className="text-caption text-subtle-foreground max-md:hidden">{text.progress(step, STEPS.length)}</span>
          </div>
          {step === 1 ? <ConnectStep settings={settings} onDone={() => go(2)} /> : null}
          {step === 2 ? <AgentsStep onBack={() => go(1)} onDone={() => go(3)} /> : null}
          {step === 3 ? <AccessStep onBack={() => go(2)} onDone={() => go(4)} /> : null}
          {step === 4 ? <ProjectStep onBack={() => go(3)} onDone={() => go(5)} /> : null}
          {step === 5 ? <DoneStep /> : null}
        </div>
      </main>
      <PendingInviteJoinDialog
        signedIn={settings?.session !== null && settings?.session !== undefined}
        currentBaseUrl={settings?.baseUrl ?? null}
        onJoined={(projectId) => {
          rememberProjectId(projectId);
        }}
      />
    </div>
  );
}

function StepHeading({ title, description }: { title: string; description: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <h2 className="m-0 text-page font-semibold">{title}</h2>
      <p className="m-0 text-body text-muted-foreground">{description}</p>
    </div>
  );
}

/**
 * 第 1 步：连接团队服务（含登录，A3）。没连上时填地址并测试；连上了显示地址（可更换），没登录就在这一步登录，登录后进下一步。
 */
function ConnectStep({ settings, onDone }: { settings: RequirementsSettingsDto | undefined; onDone(): void }) {
  const t = useT();
  const text = t.setup.wizard.service;
  const [editing, setEditing] = useState(false);
  if (settings?.configured !== true || settings.baseUrl === null || editing) {
    return (
      <ServiceForm
        initial={settings?.baseUrl ?? ""}
        onDone={(loggedIn) => {
          setEditing(false);
          if (loggedIn) onDone();
        }}
        {...(settings?.configured === true && editing ? { onCancel: () => setEditing(false) } : {})}
      />
    );
  }
  return (
    <>
      <StepHeading title={text.title} description={text.description} />
      <div className="flex items-center gap-2 rounded-md border border-border bg-card px-3.5 py-2.5 text-small" data-testid="setup-service-connected">
        <CircleCheckIcon className="size-4 shrink-0 text-success" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate font-mono">{text.connected(settings.baseUrl)}</span>
        <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
          {text.change}
        </Button>
      </div>
      {settings.session === null ? (
        <>
          <StepHeading title={t.setup.wizard.login.title} description={t.setup.wizard.login.description} />
          <LoginForm onAuthenticated={onDone} />
        </>
      ) : (
        <div className="flex items-center justify-between gap-3 max-md:mt-auto max-md:flex-col max-md:items-stretch max-md:pt-4">
          <span className="text-small text-muted-foreground">{text.signedIn(settings.session.user.displayName)}</span>
          <Button size="lg" variant="primary" className="max-md:min-h-11 max-md:w-full" onClick={onDone}>
            {t.setup.wizard.next}
          </Button>
        </div>
      )}
    </>
  );
}

/** 团队服务地址：测试连接通过才能保存；已连上时可以「取消」回到登录。 */
function ServiceForm({ initial, onDone, onCancel }: { initial: string; onDone(loggedIn: boolean): void; onCancel?: () => void }) {
  const t = useT();
  const text = t.setup.wizard.service;
  const queryClient = useQueryClient();
  // 填了一半的地址带过语言切换的重建（i18n/carry.ts）。
  const carriedUrl = useCarried<string>("setup-service-url");
  const [url, setUrl] = useState(carriedUrl ?? initial);
  useCarrySource("setup-service-url", () => url);
  const [test, setTest] = useState<{ state: "idle" | "testing" | "ok" | "fail"; message?: string }>({ state: "idle" });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  const [inviteDetected, setInviteDetected] = useState(false);
  const trimmed = url.trim();

  const runTest = async () => {
    if (trimmed === "") return;
    setTest({ state: "testing" });
    try {
      const result = await api.testRequirementsSettings(trimmed);
      setTest(result.reachable ? { state: "ok", message: result.message } : { state: "fail", message: result.message });
    } catch (cause) {
      setTest({ state: "fail", message: classifyFailure(cause).message });
    }
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const next = await api.updateRequirementsSettings(trimmed);
      const pending = readPendingInviteCode();
      if (pending !== null && normalizeServerBaseUrl(next.baseUrl ?? trimmed) !== normalizeServerBaseUrl(pending.baseUrl)) {
        clearPendingInviteCode();
      }
      queryClient.setQueryData(queryKeys.settings, next);
      onDone(next.session !== null);
    } catch (cause) {
      setError(classifyFailure(cause));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <StepHeading title={text.title} description={text.description} />
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          void runTest();
        }}
      >
        <Field label={text.urlLabel} hint={text.inviteLinkHint}>
          <div className="flex gap-2 max-md:flex-col">
            <Input
              autoFocus
              className="h-(--ctl-h-lg) font-mono max-md:min-h-11 max-md:text-[16px]"
              placeholder={text.urlPlaceholder}
              value={url}
              onChange={(event) => {
                const raw = event.target.value;
                const parsed = parseInviteLink(raw);
                if (parsed !== null) {
                  setUrl(parsed.baseUrl);
                  savePendingInviteCode(parsed);
                  setInviteDetected(true);
                } else {
                  setUrl(raw);
                  if (inviteDetected) setInviteDetected(false);
                  const pending = readPendingInviteCode();
                  if (pending !== null && normalizeServerBaseUrl(raw) !== normalizeServerBaseUrl(pending.baseUrl)) {
                    clearPendingInviteCode();
                  }
                }
                setTest({ state: "idle" });
              }}
            />
            <Button type="submit" size="lg" className="max-md:min-h-11 max-md:w-full" loading={test.state === "testing"} disabled={trimmed === ""}>
              {text.test}
            </Button>
          </div>
        </Field>
        {inviteDetected ? (
          <p className="m-0 text-caption text-primary-text" data-testid="setup-invite-link-detected">
            {text.inviteLinkDetected}
          </p>
        ) : null}
        <div aria-live="polite">
          {test.state === "ok" ? (
            <p className="m-0 flex items-center gap-1.5 text-small text-success">
              <CircleCheckIcon className="size-4" />
              {text.testOk}
            </p>
          ) : null}
          {test.state === "fail" ? (
            <p className="m-0 flex items-start gap-1.5 text-small text-danger">
              <XCircleIcon className="mt-0.5 size-4 shrink-0" />
              {text.testFailed}
              {test.message ? <span className="text-subtle-foreground">{text.testFailedDetail(test.message)}</span> : null}
            </p>
          ) : null}
        </div>
      </form>
      {error === null ? null : <InlineError kind={error.kind}>{error.message}</InlineError>}
      <div className="flex justify-end gap-2 max-md:mt-auto max-md:flex-col-reverse max-md:items-stretch max-md:pt-4">
        {onCancel === undefined ? null : (
          <Button size="lg" variant="ghost" className="max-md:min-h-11 max-md:w-full" onClick={onCancel}>
            {text.cancel}
          </Button>
        )}
        <Button
          size="lg"
          variant="primary"
          className="max-md:min-h-11 max-md:w-full"
          wrapperClassName="max-md:w-full"
          loading={saving}
          disabled={test.state !== "ok"}
          disabledReason={text.nextDisabled}
          onClick={() => void save()}
        >
          {t.setup.wizard.next}
        </Button>
      </div>
    </>
  );
}

/** 第 2 步默认勾哪些：装好了的（没装、停用、这版接不上的不勾）；都没有时勾默认的那家。 */
export function defaultSetupPick(agents: readonly AgentDto[], defaultAgentId: string): string[] {
  const installed = agents.filter((agent) => agent.runtimeAvailable && agent.enabled && agent.status !== "not_installed" && agent.status !== "checking");
  if (installed.length > 0) return installed.map((agent) => agent.id);
  return agents.some((agent) => agent.id === defaultAgentId) ? [defaultAgentId] : [];
}

/**
 * 第 2 步：选择 AI Agent（A3）。检测本机已装的，可多选；默认勾上装好了的。选了不止一家时选「新会话默认用」哪家
 * （改了才保存到设置）。没装的给官方安装命令（SuDuo 不代装，R12）。
 */
function AgentsStep({ onBack, onDone }: { onBack(): void; onDone(): void }) {
  const t = useT();
  const text = t.setup.wizard.agents;
  const queryClient = useQueryClient();
  const { agents, rechecking, recheck } = useAgentControls();
  const list = (agents.data?.agents ?? []).filter((agent) => agent.runtimeAvailable);
  const detecting = list.some((agent) => agent.status === "checking");
  const currentDefault = agents.data?.defaultAgentId ?? null;
  // 用户动过之前按检测结果给默认勾选（还在检测时先不勾）；回到这一步时沿用上次选的。
  const [picked, setPicked] = useState<readonly string[] | null>(readSetupAgents);
  const selected = picked ?? (detecting || agents.data === undefined ? [] : defaultSetupPick(list, agents.data.defaultAgentId));
  const [defaultChoice, setDefaultChoice] = useState<string | null>(null);
  const defaultId =
    defaultChoice !== null && selected.includes(defaultChoice)
      ? defaultChoice
      : currentDefault !== null && selected.includes(currentDefault)
        ? currentDefault
        : (list.find((agent) => selected.includes(agent.id) && isUsable(agent))?.id ?? selected[0] ?? null);
  const [saving, setSaving] = useState(false);
  const toggle = (agentId: string, on: boolean) =>
    setPicked(on ? [...selected.filter((id) => id !== agentId), agentId] : selected.filter((id) => id !== agentId));

  const next = async () => {
    const ordered = list.filter((agent) => selected.includes(agent.id)).map((agent) => agent.id);
    rememberSetupAgents(ordered);
    if (defaultId !== null && defaultId !== currentDefault) {
      setSaving(true);
      try {
        await api.updateAgentSettings({ defaultAgentId: defaultId });
        await queryClient.invalidateQueries({ queryKey: localAgentsKey });
      } catch (cause) {
        reportFailure(cause, { surface: "action", title: t.settings.saveFailed });
        return;
      } finally {
        setSaving(false);
      }
    }
    onDone();
  };

  return (
    <>
      <StepHeading title={text.title} description={text.description} />
      {agents.isPending ? (
        <div className="flex flex-col gap-2" aria-busy="true">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      ) : agents.isError ? (
        <div className="text-small text-danger">{text.failed(classifyFailure(agents.error).message)}</div>
      ) : (
        <ItemList label={text.listLabel} data-testid="setup-agents">
          {list.map((agent) => (
            <AgentPickRow
              key={agent.id}
              agent={agent}
              checked={selected.includes(agent.id)}
              isDefault={agent.id === currentDefault}
              onCheckedChange={(on) => toggle(agent.id, on)}
            />
          ))}
        </ItemList>
      )}
      {selected.length > 1 && defaultId !== null ? (
        <Field label={text.defaultLabel}>
          <Select value={defaultId} onValueChange={setDefaultChoice}>
            <SelectTrigger className="w-64 max-md:min-h-11 max-md:w-full" data-testid="setup-default-agent">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {list
                .filter((agent) => selected.includes(agent.id))
                .map((agent) => (
                  <SelectItem key={agent.id} value={agent.id} disabled={!isUsable(agent) && agent.status !== "checking"}>
                    {agent.displayName}
                  </SelectItem>
                ))}
            </SelectContent>
          </Select>
        </Field>
      ) : null}
      <p className="m-0 text-caption text-subtle-foreground">{text.note}</p>
      <div className="flex items-center justify-between max-md:mt-auto max-md:flex-col-reverse max-md:items-stretch max-md:gap-2 max-md:pt-4">
        <Button variant="ghost" size="lg" className="max-md:min-h-11 max-md:w-full" onClick={onBack}>
          {t.setup.wizard.back}
        </Button>
        <div className="flex gap-2 max-md:flex-col-reverse">
          <Button size="lg" className="max-md:min-h-11 max-md:w-full" loading={rechecking.size > 1} onClick={() => void recheck(list.map((agent) => agent.id))}>
            <RotateCwIcon />
            {text.recheck}
          </Button>
          <Button
            size="lg"
            variant="primary"
            className="max-md:min-h-11 max-md:w-full"
            wrapperClassName="max-md:w-full"
            loading={saving}
            disabled={selected.length === 0}
            disabledReason={text.noneSelected}
            onClick={() => void next()}
            data-testid="setup-agents-next"
          >
            {t.setup.wizard.next}
          </Button>
        </div>
      </div>
    </>
  );
}

/** 第 2 步里每家一行：勾选、名称、状态与说明；没装的给复制安装命令。 */
function AgentPickRow({
  agent,
  checked,
  isDefault,
  onCheckedChange,
}: {
  agent: AgentDto;
  checked: boolean;
  isDefault: boolean;
  onCheckedChange(checked: boolean): void;
}) {
  const t = useT();
  const section = t.agents.section;
  const detail = !agent.enabled ? section.reason.disabled : agentStatusDetail(agent, section);
  const install = agent.status === "not_installed" ? (agent.actions.find((action) => action.kind === "copy_install_command")?.command ?? null) : null;
  const id = `setup-agent-${agent.id}`;
  return (
    <ItemRow data-testid="setup-agent" data-agent-id={agent.id} data-status={agent.status}>
      <Checkbox
        id={id}
        checked={checked}
        disabled={!agent.enabled || agent.status === "checking"}
        onCheckedChange={(value) => onCheckedChange(value === true)}
        aria-label={t.setup.wizard.agents.pick(agent.displayName)}
        data-testid="setup-agent-pick"
      />
      <label htmlFor={id} className="flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5">
        <span className="flex flex-wrap items-center gap-2">
          <span className="text-body font-medium text-foreground">{agent.displayName}</span>
          <StatusPill tone={STATUS_TONE[agent.status]}>{section.status[agent.status]}</StatusPill>
          {isDefault ? <StatusPill tone="neutral">{section.defaultBadge}</StatusPill> : null}
          {agent.status === "checking" ? <Spinner size="sm" /> : null}
        </span>
        <span className="text-caption text-subtle-foreground">
          {[section.channel[agent.channel], agent.version === null ? null : section.version(agent.version), detail].filter((part) => part !== null).join(" · ")}
        </span>
      </label>
      {install === null ? null : (
        <Button variant="secondary" size="sm" onClick={() => copyInstallCommand(install, section)}>
          <CopyIcon />
          {section.actions.copy_install_command}
        </Button>
      )}
    </ItemRow>
  );
}

/**
 * 第 3 步：完成所选 Agent 的接入（A3，需求 4.9）。Codex、Claude Code 内嵌「接入」面板（A2：自己的登录 / SuDuo 保管的 Key、
 * 检测）；其他家：要提示时是提示卡（登录与自动检测），否则是在终端中登录那一行。没装、版本过低的给安装 / 升级命令。
 * 就绪的收起，可以展开再看。可以跳过：离开时还没就绪的留到「我的工作」顶部，按现在的状态实时显示。
 */
function AccessStep({ onBack, onDone }: { onBack(): void; onDone(): void }) {
  const t = useT();
  const text = t.setup.wizard.access;
  const queryClient = useQueryClient();
  const { agents, rechecking, recheck } = useAgentControls();
  const [picked] = useState(readSetupAgents);
  const all = agents.data?.agents ?? [];
  const chosen = all.filter((agent) => agent.runtimeAvailable && (picked ?? [agents.data?.defaultAgentId]).includes(agent.id));
  const notReady = chosen.filter((agent) => needsAttention(agent) || agent.status === "checking").map((agent) => agent.id);

  const leave = () => {
    recordAgentsPending(notReady);
    onDone();
  };

  return (
    <>
      <StepHeading title={text.title} description={text.description} />
      {agents.isPending ? (
        <Skeleton className="h-32" />
      ) : chosen.length === 0 ? (
        <p className="m-0 text-small text-muted-foreground">{text.none}</p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-3 p-0" aria-label={text.listLabel} data-testid="setup-access">
          {chosen.map((agent) => (
            <AccessItem
              key={agent.id}
              agent={agent}
              rechecking={rechecking.has(agent.id)}
              onRecheck={() => void recheck([agent.id])}
              onAgentChange={(next) => putLocalAgent(queryClient, next)}
            />
          ))}
        </ul>
      )}
      <div className="flex items-center justify-between max-md:mt-auto max-md:flex-col-reverse max-md:items-stretch max-md:gap-2 max-md:pt-4">
        <Button variant="ghost" size="lg" className="max-md:min-h-11 max-md:w-full" onClick={onBack}>
          {t.setup.wizard.back}
        </Button>
        <Button size="lg" className="max-md:min-h-11 max-md:w-full" variant={notReady.length === 0 ? "primary" : "secondary"} onClick={leave} data-testid="setup-access-next">
          {notReady.length === 0 ? t.setup.wizard.next : text.skip}
        </Button>
      </div>
    </>
  );
}

function AccessItem({
  agent,
  rechecking,
  onRecheck,
  onAgentChange,
}: {
  agent: AgentDto;
  rechecking: boolean;
  onRecheck(): void;
  onAgentChange(agent: AgentDto): void;
}) {
  const t = useT();
  const text = t.setup.wizard.access;
  const section = t.agents.section;
  const ready = !needsAttention(agent) && agent.status !== "checking";
  const [open, setOpen] = useState(!ready);
  const missing = agent.status === "not_installed" || agent.status === "version_unsupported";
  const source = t.agents.detail.access.source;
  const body = missing ? (
    <ReadinessCard agent={agent} onAgentChange={onAgentChange} onNavigate={openSettings} />
  ) : SUDUO_KEY_AGENT_IDS.includes(agent.id) ? (
    <AccessPanel agentId={agent.id} agent={agent} name={agent.displayName} vendor={agent.vendor} rechecking={rechecking} onRecheck={onRecheck} />
  ) : needsAttention(agent) ? (
    <ReadinessCard agent={agent} onAgentChange={onAgentChange} onNavigate={openSettings} />
  ) : (
    <AgentLoginRow agentId={agent.id} agent={agent} rechecking={rechecking} onRecheck={onRecheck} />
  );
  return (
    <li className="rounded-lg border border-border bg-card px-4 py-3" data-testid="setup-access-agent" data-agent-id={agent.id} data-status={agent.status}>
      <Collapsible open={open} onOpenChange={setOpen}>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-body font-medium text-foreground">{agent.displayName}</span>
          <StatusPill tone={STATUS_TONE[agent.status]}>{ready ? text.ready : section.status[agent.status]}</StatusPill>
          {agent.effectiveSource === "unknown" ? null : (
            <span className="text-caption text-subtle-foreground">
              {agent.effectiveSource === "agent_key" ? source.agent_key(agent.displayName) : source[agent.effectiveSource]}
            </span>
          )}
          <CollapsibleTrigger asChild>
            <Button size="sm" variant="ghost" className="ml-auto">
              <ChevronDownIcon className={cn("transition-transform", open && "rotate-180")} />
              {open ? text.collapse : text.expand}
            </Button>
          </CollapsibleTrigger>
        </div>
        <CollapsibleContent className="pt-2">{body}</CollapsibleContent>
      </Collapsible>
    </li>
  );
}

function ProjectStep({ onBack, onDone }: { onBack(): void; onDone(): void }) {
  const t = useT();
  const text = t.setup.wizard.project;
  const phone = useLayoutTier() === "phone";
  const queryClient = useQueryClient();
  const projects = useQuery(projectsQuery);
  const active = (projects.data ?? []).filter((project) => !project.isArchived);
  // 选好的项目、填了一半的目录与新项目名带过语言切换的重建（i18n/carry.ts）。
  const carried = useCarried<{ projectId: string; path: string; newName: string }>("setup-project");
  const [projectId, setProjectId] = useState<string>(carried?.projectId ?? "");
  const [path, setPath] = useState(carried?.path ?? "");
  const [newName, setNewName] = useState(carried?.newName ?? "");
  useCarrySource("setup-project", () => ({ projectId, path, newName }));
  const [saving, setSaving] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  const [manualOpen, setManualOpen] = useState(false);

  useEffect(() => {
    if (projectId === "" && active[0] !== undefined) setProjectId(active[0].id);
  }, [active, projectId]);

  const createProject = async () => {
    if (newName.trim() === "") return;
    setCreating(true);
    setError(null);
    try {
      const created: RequirementsProjectDto = await api.createRequirementsProject({ name: newName.trim() });
      await queryClient.invalidateQueries({ queryKey: queryKeys.projects });
      setProjectId(created.id);
      setNewName("");
    } catch (cause) {
      setError(classifyFailure(cause));
    } finally {
      setCreating(false);
    }
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await api.saveRequirementsMapping(projectId, path.trim());
      recordMappingPending(false);
      rememberProjectId(projectId);
      await queryClient.invalidateQueries({ queryKey: queryKeys.settings });
      onDone();
    } catch (cause) {
      setError(classifyFailure(cause));
    } finally {
      setSaving(false);
    }
  };

  const skipOnPhone = () => {
    recordMappingPending(true);
    onDone();
  };

  if (phone) {
    return (
      <>
        <StepHeading title={text.title} description={text.description} />
        <Banner
          tone="info"
          icon={<LaptopIcon />}
          title={text.mobileHintTitle}
          data-testid="setup-project-mobile-hint"
        >
          {text.mobileHintDescription}
        </Banner>
        <Collapsible open={manualOpen} onOpenChange={setManualOpen}>
          <CollapsibleTrigger className="group inline-flex min-h-11 items-center gap-1.5 text-small text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
            <ChevronDownIcon aria-hidden="true" className="size-4 transition-transform group-data-[state=open]:rotate-180" />
            {text.mobileManualToggle}
          </CollapsibleTrigger>
          <CollapsibleContent className="mt-2">
            <div className="flex flex-col gap-4 rounded-lg border border-border bg-card p-4">
              {projects.isPending ? <Skeleton className="h-24" /> : null}
              {projects.data !== undefined && active.length === 0 ? (
                <form
                  className="flex flex-col gap-3 rounded-lg border border-dashed border-border-strong p-3"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void createProject();
                  }}
                >
                  <span className="text-small text-muted-foreground">{text.empty}</span>
                  <div className="flex flex-col gap-2">
                    <Input
                      aria-label={text.nameLabel}
                      placeholder={text.namePlaceholder}
                      className="min-h-11 text-[16px]"
                      value={newName}
                      onChange={(event) => setNewName(event.target.value)}
                    />
                    <Button type="submit" className="min-h-11 w-full" loading={creating} disabled={newName.trim() === ""}>
                      {text.create}
                    </Button>
                  </div>
                </form>
              ) : null}
              {active.length > 0 ? (
                <RadioGroup aria-label={text.listLabel} value={projectId} onValueChange={setProjectId} className="max-h-56 overflow-y-auto">
                  {active.map((project) => (
                    <RadioCard key={project.id} value={project.id} title={project.name} description={text.createdBy(project.createdBy.displayName)} />
                  ))}
                </RadioGroup>
              ) : null}
              <Field label={text.pathLabel} hint={text.pathHint}>
                <Input
                  className="min-h-11 font-mono text-[16px]"
                  placeholder={text.pathPlaceholder}
                  value={path}
                  onChange={(event) => setPath(event.target.value)}
                />
              </Field>
              {error === null ? null : <InlineError kind={error.kind}>{error.message}</InlineError>}
              <Button
                size="lg"
                variant="secondary"
                className="min-h-11 w-full"
                wrapperClassName="w-full"
                loading={saving}
                disabled={projectId === "" || path.trim() === ""}
                disabledReason={text.saveDisabled}
                onClick={() => void save()}
              >
                {text.save}
              </Button>
            </div>
          </CollapsibleContent>
        </Collapsible>
        <div className="mt-auto flex flex-col-reverse items-stretch gap-2 pt-4">
          <Button variant="ghost" size="lg" className="min-h-11 w-full" onClick={onBack}>
            {t.setup.wizard.back}
          </Button>
          <Button
            size="lg"
            variant="primary"
            className="min-h-11 w-full"
            onClick={skipOnPhone}
            data-testid="setup-project-mobile-skip"
          >
            {text.mobileSkip}
          </Button>
        </div>
      </>
    );
  }

  return (
    <>
      <StepHeading title={text.title} description={text.description} />
      {projects.isPending ? <Skeleton className="h-32" /> : null}
      {projects.data !== undefined && active.length === 0 ? (
        <form
          className="flex flex-col gap-3 rounded-lg border border-dashed border-border-strong p-4"
          onSubmit={(event) => {
            event.preventDefault();
            void createProject();
          }}
        >
          <span className="text-small text-muted-foreground">{text.empty}</span>
          <div className="flex gap-2">
            <Input aria-label={text.nameLabel} placeholder={text.namePlaceholder} value={newName} onChange={(event) => setNewName(event.target.value)} />
            <Button type="submit" loading={creating} disabled={newName.trim() === ""}>
              {text.create}
            </Button>
          </div>
        </form>
      ) : null}
      {active.length > 0 ? (
        <RadioGroup aria-label={text.listLabel} value={projectId} onValueChange={setProjectId} className="max-h-64 overflow-y-auto">
          {active.map((project) => (
            <RadioCard key={project.id} value={project.id} title={project.name} description={text.createdBy(project.createdBy.displayName)} />
          ))}
        </RadioGroup>
      ) : null}
      <Field label={text.pathLabel} hint={text.pathHint}>
        <Input className="font-mono" placeholder={text.pathPlaceholder} value={path} onChange={(event) => setPath(event.target.value)} />
      </Field>
      {error === null ? null : <InlineError kind={error.kind}>{error.message}</InlineError>}
      <div className="flex items-center justify-between">
        <Button variant="ghost" size="lg" onClick={onBack}>
          {t.setup.wizard.back}
        </Button>
        <div className="flex gap-2">
          <Button
            size="lg"
            variant="ghost"
            onClick={() => {
              recordMappingPending(true);
              onDone();
            }}
          >
            {text.later}
          </Button>
          <Button
            size="lg"
            variant="primary"
            loading={saving}
            disabled={projectId === "" || path.trim() === ""}
            disabledReason={text.saveDisabled}
            onClick={() => void save()}
          >
            {text.save}
          </Button>
        </div>
      </div>
    </>
  );
}

/**
 * 完成（A3，需求 4.9）：完成时至少一家 Agent 就绪，或明确告知「还没有可用的 Agent」及去处；本机环境（Node、Git、本机服务）一行汇总，
 * 没通过的留到「我的工作」顶部（按现在的状态实时显示）。
 */
function DoneStep() {
  const t = useT();
  const text = t.setup.wizard.done;
  const navigate = useNavigate();
  const agents = useQuery(localAgentsQuery);
  const doctor = useQuery({ ...doctorQuery, staleTime: 0 });
  const runtime = doctor.data === undefined ? null : (summarizeDoctor(doctor.data.checks, t).find((item) => item.key === "runtime") ?? null);
  const runtimeStatus = runtime?.status ?? null;
  useEffect(() => {
    if (runtimeStatus !== null) recordRuntimePending(runtimeStatus !== "ok");
  }, [runtimeStatus]);
  // 还有在检测的先不下结论（列表在检测完之前每秒刷新一次）。
  const detected = agents.data !== undefined && !agents.data.agents.some((agent) => agent.runtimeAvailable && agent.status === "checking");
  const usable = (agents.data?.agents ?? []).filter((agent) => isUsable(agent) && !needsAttention(agent));
  const noAgent = detected && usable.length === 0;

  return (
    <div className="flex flex-col items-start gap-5 max-md:flex-1">
      <span className={cn("flex size-12 items-center justify-center rounded-full", noAgent ? "bg-warning-soft text-warning" : "bg-success-soft text-success")}>
        {noAgent ? <AlertTriangleIcon className="size-6" /> : <CheckIcon className="size-6" strokeWidth={2.4} />}
      </span>
      <div className="flex flex-col gap-1.5">
        <h2 className="m-0 text-display font-semibold">{noAgent ? text.noAgentTitle : text.title}</h2>
        <p className="m-0 text-body text-muted-foreground">{text.description}</p>
      </div>
      <div className="flex w-full flex-col gap-2" data-testid="setup-done-summary">
        {!detected ? null : noAgent ? (
          <Banner
            tone="warning"
            className="w-full items-start"
            data-testid="setup-done-no-agent"
            actions={
              <Button size="sm" asChild>
                <Link to="/settings/$section" params={{ section: "agents" }}>
                  {text.openAgents}
                </Link>
              </Button>
            }
          >
            {text.noAgent}
          </Banner>
        ) : (
          <p className="m-0 flex items-center gap-2 text-small text-foreground" data-testid="setup-done-agents">
            <CircleCheckIcon className="size-4 shrink-0 text-success" aria-hidden="true" />
            {text.agentsReady(usable.map((agent) => agent.displayName).join(t.setup.doctor.runtimeFailureSeparator))}
          </p>
        )}
        <EnvironmentLine doctor={doctor} runtime={runtime} />
      </div>
      <Button size="lg" variant="primary" className="max-md:mt-auto max-md:min-h-11 max-md:w-full" onClick={() => void navigate({ to: "/my" })}>
        {text.enter}
      </Button>
    </div>
  );
}

const STATUS_ICON: Record<SummaryStatus, ReactNode> = {
  ok: <CircleCheckIcon className="size-4 shrink-0 text-success" />,
  warn: <AlertTriangleIcon className="size-4 shrink-0 text-warning" />,
  fail: <XCircleIcon className="size-4 shrink-0 text-danger" />,
};

/** 本机环境一行：Node、Git、本机服务（doctor 汇总里的「本机运行环境」）。 */
function EnvironmentLine({
  doctor,
  runtime,
}: {
  doctor: { isPending: boolean; isError: boolean; isFetching: boolean; error: unknown; refetch(): unknown };
  runtime: { status: SummaryStatus; detail: string } | null;
}) {
  const t = useT();
  const text = t.setup.wizard.done.environment;
  return (
    <div className="flex w-full items-start gap-2 text-small" role="status" aria-live="polite" aria-busy={doctor.isFetching} data-testid="setup-done-environment" data-status={runtime?.status ?? "checking"}>
      {doctor.isPending ? <Spinner className="mt-0.5 text-subtle-foreground" /> : runtime === null ? <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-warning" /> : STATUS_ICON[runtime.status]}
      <span className="flex min-w-0 flex-1 flex-col">
        <span>
          <b className="font-medium text-foreground">{text.title}</b>
          <span className="text-muted-foreground">
            {" · "}
            {doctor.isPending ? text.checking : doctor.isError ? text.failed(classifyFailure(doctor.error).message) : (runtime?.detail ?? "")}
          </span>
        </span>
        {runtime !== null && runtime.status !== "ok" ? <span className="text-caption text-subtle-foreground">{text.later}</span> : null}
      </span>
      {doctor.isPending || runtime?.status === "ok" ? null : (
        <Button size="sm" variant="ghost" loading={doctor.isFetching} onClick={() => void doctor.refetch()}>
          <RotateCwIcon />
          {text.recheck}
        </Button>
      )}
    </div>
  );
}
