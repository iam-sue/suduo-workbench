import type { ProjectMemoryDto, ProjectMemorySettingsDto } from "@suduo/client-contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { AlertTriangleIcon, ChevronRightIcon, DownloadIcon, MoreHorizontalIcon, PencilIcon, PlusIcon, RotateCcwIcon, Trash2Icon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { api } from "../../api/client.js";
import { classifyFailure } from "../../feedback/classify.js";
import { ConfirmDialog, InlineError } from "../../feedback/components/index.js";
import { reportFailure } from "../../feedback/report.js";
import { useT } from "../../i18n/provider.js";
import { formatRelativeTime } from "../../ui/format.js";
import { useLayoutTier } from "../../ui/layout-tier.js";
import { showMessage } from "../../ui/message.js";
import { AdaptiveMenu, AdaptiveMenuContent, AdaptiveMenuItem, AdaptiveMenuTrigger } from "@/components/ui/adaptive-menu";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { MemoryEditDialog, type MemoryEditTarget } from "./MemoryEditDialog.js";
import { MemoryImportDialog } from "./MemoryImportDialog.js";
import { endedRequirementKeySet, isRequirementEnded, memoryOpeningSummary, memorySourceLabel, openingShownIdSet } from "./logic.js";
import { projectMemoryKeys, projectMemoryQuery } from "./queries.js";

/**
 * 项目设置「记忆」（ADR-0028；需求「项目记忆、知识库与工作方式」4.1.4）：这个项目在这台电脑上的记忆——谁在哪个会话记的、
 * 新建、编辑、删除（可撤销、可恢复）、永久清除，以及两个开关。个人数据，以最后一次写为准，不比对版本（ADR-0004）。
 */
export function ProjectMemorySetting({ projectId, onLeave }: { projectId: string; onLeave?: () => void }) {
  const t = useT();
  const text = t.projectMemory;
  const phone = useLayoutTier() === "phone";
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const memory = useQuery(projectMemoryQuery(projectId));
  const [editing, setEditing] = useState<MemoryEditTarget | null>(null);
  const [purging, setPurging] = useState<ProjectMemoryDto | null>(null);
  const [importing, setImporting] = useState(false);
  const [savingSetting, setSavingSetting] = useState(false);
  const refresh = () => queryClient.invalidateQueries({ queryKey: projectMemoryKeys.project(projectId) });

  const changeSetting = async (patch: Partial<ProjectMemorySettingsDto>) => {
    setSavingSetting(true);
    try {
      await api.updateProjectMemorySettings(projectId, patch);
      await refresh();
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.settings.saveFailed });
    } finally {
      setSavingSetting(false);
    }
  };

  const restore = async (item: ProjectMemoryDto, quiet = false) => {
    try {
      const response = await api.restoreProjectMemory(projectId, item.id);
      if (response.renamedFrom !== null) showMessage(text.renamed(response.renamedFrom, response.item.name), "warning");
      else if (!quiet) showMessage(text.deleted.restored(response.item.name), "success");
      await refresh();
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.deleted.restoreFailed });
    }
  };

  const remove = async (item: ProjectMemoryDto) => {
    try {
      await api.deleteProjectMemory(projectId, item.id);
      await refresh();
      showMessage(text.removed(item.name), "success", { action: { label: text.undo, onClick: () => void restore(item, true) } });
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.removeFailed });
    }
  };

  const purge = async (item: ProjectMemoryDto) => {
    try {
      await api.deleteProjectMemory(projectId, item.id, { purge: true });
      await refresh();
      showMessage(text.deleted.purged(item.name), "success");
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.deleted.purgeFailed });
    }
  };

  const openSession = (sessionId: string) => {
    onLeave?.();
    void navigate({ to: "/sessions/$sessionId", params: { sessionId } });
  };

  const data = memory.data;
  const openingSummary = data === undefined ? null : memoryOpeningSummary(data);
  const shownIds = data === undefined ? new Set<string>() : openingShownIdSet(data);
  const endedKeys = data === undefined ? new Set<string>() : endedRequirementKeySet(data.endedRequirementKeys);
  return (
    <section className="flex max-h-[calc(100dvh-320px)] flex-col gap-3 overflow-y-auto pr-1 max-md:max-h-none max-md:overflow-visible max-md:pr-0" data-testid="project-memory">
      <div className="flex flex-col gap-0.5">
        <h3 className="m-0 text-small font-semibold">{text.title}</h3>
        <p className="m-0 text-caption text-muted-foreground">{text.description}</p>
      </div>
      {memory.isPending ? (
        <p className="m-0 flex items-center gap-2 text-small text-subtle-foreground">
          <Spinner size="sm" />
          {text.loading}
        </p>
      ) : memory.isError || data === undefined ? (
        <InlineError kind={classifyFailure(memory.error).kind}>{text.loadFailed(classifyFailure(memory.error).message)}</InlineError>
      ) : (
        <>
          <div className="flex flex-col gap-2 rounded-md border border-border px-3 py-2.5">
            <SettingRow label={text.settings.enabled} hint={text.settings.enabledHint}>
              <Switch
                className="mt-0.5"
                checked={data.settings.enabled}
                disabled={savingSetting}
                onCheckedChange={(enabled) => void changeSetting({ enabled })}
                aria-label={text.settings.enabled}
                data-testid="project-memory-enabled"
              />
            </SettingRow>
            <SettingRow label={text.settings.autoSave} hint={text.settings.autoSaveHint}>
              <Switch
                className="mt-0.5"
                checked={data.settings.autoSave}
                disabled={savingSetting || !data.settings.enabled}
                onCheckedChange={(autoSave) => void changeSetting({ autoSave })}
                aria-label={text.settings.autoSave}
                data-testid="project-memory-auto-save"
              />
            </SettingRow>
            <p className="m-0 text-caption text-subtle-foreground">{text.newSessionsOnly}</p>
          </div>
          <div className="flex items-center gap-2">
            <span className="flex-1" />
            {/* 导入是人触发的（K2-3）：SuDuo 不会自己去读别的 Agent 的记忆。 */}
            <Button size="sm" variant="ghost" onClick={() => setImporting(true)} data-testid="project-memory-import">
              <DownloadIcon />
              {text.import.button}
            </Button>
            <Button size="sm" variant="secondary" onClick={() => setEditing({ mode: "create" })} data-testid="project-memory-add">
              <PlusIcon />
              {text.add}
            </Button>
          </div>
          {openingSummary === null ? null : (
            <div className="flex flex-col gap-0.5">
              <p className="m-0 text-caption text-muted-foreground" title={text.opening.summaryTitle} data-testid="project-memory-opening-summary">
                {openingSummary.allShown
                  ? text.opening.summaryAll(openingSummary.total)
                  : text.opening.summaryPartial(openingSummary.shown, openingSummary.rest, openingSummary.endedHidden)}
              </p>
              {openingSummary.stableHidden > 0 ? (
                <p className="m-0 text-caption text-subtle-foreground" data-testid="project-memory-opening-hint">
                  {text.opening.stableHint(openingSummary.stableHidden)}
                </p>
              ) : null}
            </div>
          )}
          {data.items.length === 0 ? (
            <p className="m-0 rounded-md border border-dashed border-border px-3 py-6 text-center text-small text-muted-foreground" data-testid="project-memory-empty">
              {data.settings.enabled ? text.empty : text.emptyDisabled}
            </p>
          ) : (
            <ul className="m-0 flex max-h-[360px] list-none flex-col overflow-y-auto rounded-md border border-border p-0 max-md:max-h-none max-md:overflow-visible" data-testid="project-memory-list">
              {data.items.map((item) => (
                <li key={item.id} className="flex flex-col gap-1 border-b border-border px-3 py-2.5 last:border-b-0" data-testid="project-memory-item" data-memory-id={item.id}>
                  <div className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-small font-medium" title={item.name}>
                      {item.name}
                    </span>
                    {item.requirementKey === null ? null : (
                      <Badge variant="outline" title={text.requirementTag(item.requirementKey)} data-testid="project-memory-requirement-tag">
                        {item.requirementKey}
                      </Badge>
                    )}
                    <Badge variant="neutral">{text.types[item.type]}</Badge>
                    {phone ? (
                      <AdaptiveMenu modal={false}>
                        <AdaptiveMenuTrigger asChild>
                          <Button size="icon-sm" variant="ghost" className="size-11" aria-label={t.shell.mobile.moreActions}>
                            <MoreHorizontalIcon />
                          </Button>
                        </AdaptiveMenuTrigger>
                        <AdaptiveMenuContent align="end" title={item.name}>
                          <AdaptiveMenuItem onSelect={() => setEditing({ mode: "edit", item })} data-testid="project-memory-edit">
                            <PencilIcon />
                            {text.edit}
                          </AdaptiveMenuItem>
                          <AdaptiveMenuItem variant="danger" onSelect={() => void remove(item)} data-testid="project-memory-remove">
                            <Trash2Icon />
                            {text.remove}
                          </AdaptiveMenuItem>
                        </AdaptiveMenuContent>
                      </AdaptiveMenu>
                    ) : (
                      <>
                        <Button size="sm" variant="ghost" aria-label={`${text.edit} ${item.name}`} onClick={() => setEditing({ mode: "edit", item })} data-testid="project-memory-edit">
                          <PencilIcon />
                        </Button>
                        <Button size="sm" variant="ghost" aria-label={`${text.remove} ${item.name}`} onClick={() => void remove(item)} data-testid="project-memory-remove">
                          <Trash2Icon />
                        </Button>
                      </>
                    )}
                  </div>
                  <p className="m-0 text-caption text-muted-foreground">{item.description}</p>
                  <p className="m-0 flex flex-wrap items-center gap-x-2 text-caption text-subtle-foreground">
                    <MemorySource item={item} onOpenSession={openSession} />
                    <span>{text.updatedAt(formatRelativeTime(item.updatedAt))}</span>
                    {/* 开场与需求状态放在这一行（能换行）：放标题那行，窄屏上几个标记会把名字挤没。 */}
                    {shownIds.has(item.id) ? (
                      <span title={text.opening.inOpeningTitle} data-testid="project-memory-in-opening">
                        {text.opening.inOpening}
                      </span>
                    ) : null}
                    {item.requirementKey !== null && isRequirementEnded(item.requirementKey, endedKeys) ? (
                      <span title={text.opening.requirementEndedTitle(item.requirementKey)} data-testid="project-memory-requirement-ended">
                        {text.opening.requirementEnded}
                      </span>
                    ) : null}
                  </p>
                  {item.secretHits > 0 ? (
                    <p className="m-0 flex items-center gap-1.5 text-caption text-warning" data-testid="project-memory-secret-hint">
                      <AlertTriangleIcon className="size-3.5 shrink-0" aria-hidden="true" />
                      {text.secretHint(item.secretHits)}
                    </p>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {data.deleted.length > 0 ? (
            <Collapsible>
              <CollapsibleTrigger className="group flex items-center gap-1 text-caption text-muted-foreground hover:text-foreground" data-testid="project-memory-deleted-toggle">
                <ChevronRightIcon className="size-3.5 transition-transform group-data-[state=open]:rotate-90" aria-hidden="true" />
                {text.deleted.title(data.deleted.length)}
              </CollapsibleTrigger>
              <CollapsibleContent>
                <ul className="m-0 mt-2 flex max-h-48 list-none flex-col overflow-y-auto rounded-md border border-border p-0">
                  {data.deleted.map((item) => (
                    <li key={item.id} className="flex items-center gap-2 border-b border-border px-3 py-2 last:border-b-0" data-testid="project-memory-deleted-item">
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-small text-muted-foreground" title={item.name}>
                          {item.name}
                        </span>
                        <span className="text-caption text-subtle-foreground">{item.deletedAt === null ? "" : text.deletedAt(formatRelativeTime(item.deletedAt))}</span>
                      </span>
                      <Button size="sm" variant="ghost" aria-label={`${text.deleted.restore} ${item.name}`} onClick={() => void restore(item)} data-testid="project-memory-restore">
                        <RotateCcwIcon />
                        {text.deleted.restore}
                      </Button>
                      <Button size="sm" variant="ghost" aria-label={`${text.deleted.purge} ${item.name}`} onClick={() => setPurging(item)} data-testid="project-memory-purge">
                        {text.deleted.purge}
                      </Button>
                    </li>
                  ))}
                </ul>
              </CollapsibleContent>
            </Collapsible>
          ) : null}
        </>
      )}
      <MemoryEditDialog projectId={projectId} target={editing} onOpenChange={(open) => (open ? undefined : setEditing(null))} onSaved={() => refresh()} />
      <MemoryImportDialog projectId={projectId} open={importing} onOpenChange={setImporting} onImported={() => refresh()} />
      <ConfirmDialog
        open={purging !== null}
        onOpenChange={(open) => (open ? undefined : setPurging(null))}
        title={purging === null ? "" : text.deleted.purgeTitle(purging.name)}
        description={text.deleted.purgeDescription}
        confirmLabel={text.deleted.purgeConfirm}
        onConfirm={() => {
          const item = purging;
          setPurging(null);
          if (item !== null) void purge(item);
        }}
      />
    </section>
  );
}

/** 一行开关：开关在左，名字与说明在右。 */
function SettingRow({ label, hint, children }: { label: string; hint: string; children: ReactNode }) {
  return (
    <label className="flex cursor-pointer items-start gap-3">
      {children}
      <span className="flex min-w-0 flex-col">
        <span className="text-small">{label}</span>
        <span className="text-caption text-subtle-foreground">{hint}</span>
      </span>
    </label>
  );
}

/** 来源：Agent 记的可以点进那个会话（会话还在时）。 */
function MemorySource({ item, onOpenSession }: { item: ProjectMemoryDto; onOpenSession(sessionId: string): void }) {
  const t = useT();
  const label = memorySourceLabel(item.source, t.projectMemory.source);
  if (item.source.kind !== "agent" || item.source.sessionId === null) return <span>{label}</span>;
  const sessionId = item.source.sessionId;
  return (
    <button
      type="button"
      className="max-w-full cursor-pointer truncate border-0 bg-transparent p-0 text-caption text-subtle-foreground underline-offset-2 hover:text-foreground hover:underline"
      title={t.projectMemory.source.openSession}
      onClick={() => onOpenSession(sessionId)}
      data-testid="project-memory-source-session"
    >
      {label}
    </button>
  );
}
