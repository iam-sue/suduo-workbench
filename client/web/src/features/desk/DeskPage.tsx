import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  DESK_MANUAL_STATES,
  type DeskItemDto,
  type DeskManualState,
  type ListDeskResponse,
  type SessionMarkDto,
} from "@suduo/client-contracts";
import {
  BellIcon,
  CheckCheckIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleStopIcon,
  ListChecksIcon,
  MoreHorizontalIcon,
  StickyNoteIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "../../api/client.js";
import { useCurrentProject } from "../../app/project-context.js";
import { usePageChrome } from "../../app/shell/mobile/page-chrome.js";
import { reportFailure } from "../../feedback/report.js";
import { InlineError } from "../../feedback/components/index.js";
import type { Messages } from "../../i18n/messages/index.js";
import { useT } from "../../i18n/provider.js";
import { formatRelativeTime } from "../../ui/format.js";
import { showMessage } from "../../ui/message.js";
import { sessionUiStatus } from "../../ui/session-status.js";
import { usePersistentChoice, usePersistentState } from "../../ui/use-persistent-state.js";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Skeleton } from "@/components/ui/skeleton";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuSeparator,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import { cn } from "@/lib/utils";
import { readNotifyPermission, useNotifyState } from "../settings/notify-preference.js";
import { SessionStatusDot } from "../sessions/SessionStatusDot.js";
import { MarkCard, SessionCardContent, type MarkCardHandle } from "../sessions/SessionMarkCard.js";
import { sessionMarkKeys, useSessionMarks } from "../sessions/session-marks.js";
import { formatElapsed } from "../sessions/stream/describe.js";
import { deskKeys, useDesk } from "./DeskProvider.js";
import {
  canManuallyMarkUnread,
  DESK_COLUMNS,
  DESK_FOLDED_GROUPS,
  filterByProject,
  groupDesk,
  lastActivityOf,
  type DeskColumn,
  type DeskFoldedGroup,
} from "./model.js";

const NOTIFY_HINT_DISMISSED_KEY = "suduo.desk.notifyHintDismissed";

/**
 * 「进行中」看板（进行中看板状态手动管理 §3、§5）：所有项目里正在做的会话按 state 分四列（需要我、在跑、完成没看、推进中），
 * 下方折叠区展示「搁置 / 已结束」。数据来自外壳上的 DeskProvider（一条实时流）；这里负责分组、过滤、单张与批量改状态。
 */
export function DeskPage() {
  const t = useT();
  const text = t.desk;
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { project } = useCurrentProject();
  const [scope, setScope] = usePersistentChoice<"all" | "current">("suduo.desk.scope", ["all", "current"], "all");
  const desk = useDesk();
  const [now, setNow] = useState(() => Date.now());
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [batchBusy, setBatchBusy] = useState(false);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  const visible = useMemo(
    () => (desk.items === undefined ? undefined : filterByProject(desk.items, scope === "current" ? (project?.id ?? null) : null)),
    [desk.items, scope, project?.id],
  );
  const columns = useMemo(() => (visible === undefined ? undefined : groupDesk(visible)), [visible]);

  const visibleById = useMemo(() => new Map((visible ?? []).map((item) => [item.session.id, item])), [visible]);
  const activeSelectedIds = useMemo(
    () => [...selectedIds].filter((id) => visibleById.has(id)),
    [selectedIds, visibleById],
  );
  const canBatchUnread = useMemo(
    () => activeSelectedIds.some((id) => {
      const item = visibleById.get(id);
      return item !== undefined && canManuallyMarkUnread(item.state);
    }),
    [activeSelectedIds, visibleById],
  );

  const nameOf = (mark: SessionMarkDto) =>
    mark.kind === "session" ? (desk.items?.find((item) => item.session.id === mark.targetId)?.session.title ?? null) : null;
  const { marks, update: updateMark } = useSessionMarks(nameOf);

  usePageChrome({ title: text.page.title });

  const markAllRead = async () => {
    try {
      const { sessionIds } = await api.markAllSessionsSeen();
      setReadLocally(queryClient, new Set(sessionIds), false);
      showMessage(text.page.markAllReadDone(sessionIds.length), "success");
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.page.markAllReadFailed });
    }
  };

  const setCardState = async (sessionId: string, state: DeskManualState) => {
    const previous = applyDeskStateLocally(queryClient, new Set([sessionId]), state);
    try {
      const result = await api.setDeskState({ sessionIds: [sessionId], state });
      if (result !== undefined && !result.sessionIds.includes(sessionId)) {
        restoreDeskItemsLocally(queryClient, previous);
      }
      void queryClient.invalidateQueries({ queryKey: sessionMarkKeys.list });
    } catch (cause) {
      restoreDeskItemsLocally(queryClient, previous);
      reportFailure(cause, { surface: "action", title: text.card.stateFailed });
    }
  };

  const toggleSelect = (sessionId: string) => {
    setSelectedIds((previous) => {
      const next = new Set(previous);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  };

  const enterSelecting = () => {
    setSelecting(true);
    setSelectedIds(new Set());
  };

  const exitSelecting = () => {
    setSelecting(false);
    setSelectedIds(new Set());
  };

  const applyBatchState = async (state: DeskManualState) => {
    const ids = activeSelectedIds;
    if (ids.length === 0 || batchBusy) return;
    setBatchBusy(true);
    const optimisticIds = state === "unread"
      ? ids.filter((id) => {
          const item = visibleById.get(id);
          return item === undefined || canManuallyMarkUnread(item.state);
        })
      : ids;
    const previous = applyDeskStateLocally(queryClient, new Set(optimisticIds), state);
    try {
      const { sessionIds } = await api.setDeskState({ sessionIds: ids, state });
      const updated = new Set(sessionIds);
      const skipped = new Map<string, DeskItemDto>();
      for (const [id, entry] of previous) {
        if (!updated.has(id)) skipped.set(id, entry);
      }
      restoreDeskItemsLocally(queryClient, skipped);
      void queryClient.invalidateQueries({ queryKey: sessionMarkKeys.list });
      setSelecting(false);
      setSelectedIds(new Set());
      if (sessionIds.length > 0) {
        showMessage(text.batch.done(sessionIds.length, text.states[state]), "success");
      }
    } catch (cause) {
      restoreDeskItemsLocally(queryClient, previous);
      reportFailure(cause, { surface: "action", title: text.batch.failed });
    } finally {
      setBatchBusy(false);
    }
  };

  const counts = columns === undefined ? null : { running: columns.running.length, needs: columns.needs_me.length, unread: columns.unread.length };
  const activeTotal = columns === undefined ? 0 : DESK_COLUMNS.reduce((sum, column) => sum + columns[column].length, 0);
  const foldedTotal = columns === undefined ? 0 : DESK_FOLDED_GROUPS.reduce((sum, group) => sum + columns[group].length, 0);
  const allTotal = activeTotal + foldedTotal;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" data-testid="desk-page">
      <div className="flex w-full flex-col gap-4 px-6 py-5 max-md:gap-3 max-md:px-4 max-md:py-3">
        <header className="flex flex-wrap items-end gap-3">
          <div className="min-w-0 flex-1 max-md:hidden">
            <h1 className="m-0 text-page font-semibold text-foreground">{text.page.title}</h1>
            <p className="m-0 mt-1 text-small text-muted-foreground">
              {counts === null ? text.page.description : text.page.summary(counts.running, counts.needs, counts.unread)}
            </p>
          </div>
          {selecting ? (
            <div className="flex flex-wrap items-center gap-2 max-md:w-full">
              <span className="text-small font-medium text-foreground tabular-nums">
                {text.batch.selected(activeSelectedIds.length)}
              </span>
              <AdaptiveMenu modal={false}>
                <AdaptiveMenuTrigger asChild>
                  <Button
                    size="sm"
                    variant="default"
                    disabled={activeSelectedIds.length === 0 || batchBusy}
                    data-testid="desk-batch-apply"
                  >
                    {text.batch.apply}
                    <ChevronDownIcon />
                  </Button>
                </AdaptiveMenuTrigger>
                <AdaptiveMenuContent align="end" className="w-44" title={text.batch.applyTitle}>
                  {DESK_MANUAL_STATES.filter((targetState) => targetState !== "unread" || canBatchUnread).map((targetState) => (
                    <AdaptiveMenuItem
                      key={targetState}
                      onSelect={() => void applyBatchState(targetState)}
                      data-testid="desk-card-state"
                      data-state={targetState}
                    >
                      {text.states[targetState]}
                    </AdaptiveMenuItem>
                  ))}
                </AdaptiveMenuContent>
              </AdaptiveMenu>
              <Button size="sm" variant="ghost" onClick={exitSelecting} data-testid="desk-select-toggle">
                {text.batch.cancel}
              </Button>
            </div>
          ) : (
            <>
              <SegmentedControl
                size="sm"
                aria-label={text.page.scopeLabel}
                value={scope}
                onValueChange={setScope}
                options={[
                  { value: "all", label: text.page.scopeAll },
                  { value: "current", label: project?.name ?? text.page.scopeAll },
                ]}
                data-testid="desk-scope"
              />
              <Button size="sm" variant="ghost" data-testid="desk-mark-all-read" disabled={(counts?.unread ?? 0) === 0} onClick={() => void markAllRead()}>
                <CheckCheckIcon />
                {text.page.markAllRead}
              </Button>
              <Button size="sm" variant="outline" data-testid="desk-select-toggle" disabled={allTotal === 0} onClick={enterSelecting}>
                <ListChecksIcon />
                {text.batch.toggle}
              </Button>
            </>
          )}
        </header>

        <NotifyHint text={text} onEnable={() => void navigate({ to: "/settings/$section", params: { section: "notifications" } })} />

        {desk.live || desk.items === undefined ? null : (
          <p className="m-0 text-caption text-subtle-foreground" role="status" data-testid="desk-offline">
            {text.page.offline}
          </p>
        )}

        {desk.isError ? (
          <div className="flex flex-col items-start gap-2" data-testid="desk-load-failed">
            <InlineError kind="unknown">{text.page.loadFailed}</InlineError>
            <Button size="sm" variant="outline" onClick={desk.refetch}>
              {text.page.retry}
            </Button>
          </div>
        ) : columns === undefined ? (
          <div className="grid gap-3 min-[1100px]:grid-cols-4">
            {DESK_COLUMNS.map((column) => (
              <Skeleton key={column} className="h-40" />
            ))}
          </div>
        ) : allTotal === 0 ? (
          <div className="flex flex-col items-center gap-2 px-4 py-16 text-center" data-testid="desk-empty">
            <p className="m-0 text-small font-medium text-foreground">{text.page.empty.title}</p>
            <p className="m-0 text-caption text-subtle-foreground">{text.page.empty.body}</p>
            <Button size="sm" variant="outline" className="mt-2" onClick={() => void navigate({ to: "/sessions" })}>
              {text.page.empty.action}
            </Button>
          </div>
        ) : (
          <>
            <div className="grid items-start gap-3 min-[1100px]:grid-cols-4">
              {DESK_COLUMNS.map((column) => (
                <DeskColumnView
                  key={column}
                  column={column}
                  items={columns[column]}
                  now={now}
                  marks={marks}
                  selecting={selecting}
                  selectedIds={selectedIds}
                  onToggleSelect={toggleSelect}
                  onSetState={setCardState}
                  onUpdateMark={(item, change) => updateMark("session", item.session.id, change, item.session.title || text.card.untitled)}
                />
              ))}
            </div>
            {foldedTotal > 0 ? (
              <div className="flex flex-col gap-3">
                {DESK_FOLDED_GROUPS.map((group) =>
                  columns[group].length === 0 ? null : (
                    <DeskFoldedGroupView
                      key={group}
                      group={group}
                      items={columns[group]}
                      now={now}
                      marks={marks}
                      selecting={selecting}
                      selectedIds={selectedIds}
                      onToggleSelect={toggleSelect}
                      onSetState={setCardState}
                      onUpdateMark={(item, change) => updateMark("session", item.session.id, change, item.session.title || text.card.untitled)}
                    />
                  ),
                )}
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

type UpdateMark = (item: DeskItemDto, change: Parameters<ReturnType<typeof useSessionMarks>["update"]>[2]) => ReturnType<ReturnType<typeof useSessionMarks>["update"]>;

function DeskColumnView({
  column,
  items,
  now,
  marks,
  selecting,
  selectedIds,
  onToggleSelect,
  onSetState,
  onUpdateMark,
}: {
  column: DeskColumn;
  items: DeskItemDto[];
  now: number;
  marks: ReadonlyMap<string, SessionMarkDto>;
  selecting: boolean;
  selectedIds: ReadonlySet<string>;
  onToggleSelect(sessionId: string): void;
  onSetState(sessionId: string, state: DeskManualState): Promise<void>;
  onUpdateMark: UpdateMark;
}) {
  const text = useT().desk;
  const label = text.columns[column];
  return (
    <section
      className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-background p-2"
      aria-label={text.column.countLabel(label, items.length)}
      data-testid="desk-column"
      data-column={column}
    >
      <h2 className="m-0 flex items-center gap-2 px-1 text-small font-semibold text-foreground">
        {label}
        <span className="rounded-xs bg-muted px-1.5 text-caption font-medium text-muted-foreground tabular-nums">{items.length}</span>
      </h2>
      {items.length === 0 ? <p className="m-0 px-1 py-2 text-caption text-subtle-foreground">{text.column.empty}</p> : null}
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {items.map((item) => (
          <DeskCard
            key={item.session.id}
            item={item}
            now={now}
            mark={marks.get(`session:${item.session.id}`)}
            selecting={selecting}
            selected={selectedIds.has(item.session.id)}
            onToggleSelect={onToggleSelect}
            onSetState={onSetState}
            onUpdateMark={onUpdateMark}
          />
        ))}
      </ul>
    </section>
  );
}

function DeskFoldedGroupView({
  group,
  items,
  now,
  marks,
  selecting,
  selectedIds,
  onToggleSelect,
  onSetState,
  onUpdateMark,
}: {
  group: DeskFoldedGroup;
  items: DeskItemDto[];
  now: number;
  marks: ReadonlyMap<string, SessionMarkDto>;
  selecting: boolean;
  selectedIds: ReadonlySet<string>;
  onToggleSelect(sessionId: string): void;
  onSetState(sessionId: string, state: DeskManualState): Promise<void>;
  onUpdateMark: UpdateMark;
}) {
  const text = useT().desk;
  const [open, setOpen] = usePersistentState(`suduo.desk.folded.${group}`, false);
  const label = text.states[group];
  return (
    <section
      className="flex min-w-0 flex-col rounded-lg border border-border bg-background p-2"
      aria-label={text.column.countLabel(label, items.length)}
      data-testid="desk-folded-group"
      data-group={group}
    >
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger className="group flex w-full cursor-pointer items-center gap-2 rounded-sm px-1 py-1 text-left text-small font-semibold text-foreground outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring">
          <ChevronRightIcon
            className="size-4 shrink-0 text-subtle-foreground transition-transform group-data-[state=open]:rotate-90"
            aria-hidden="true"
          />
          <span>{label}</span>
          <span className="rounded-xs bg-muted px-1.5 text-caption font-medium text-muted-foreground tabular-nums">{items.length}</span>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <ul className="m-0 mt-2 grid list-none items-start gap-2 p-0 sm:grid-cols-2 min-[1100px]:grid-cols-4">
            {items.map((item) => (
              <DeskCard
                key={item.session.id}
                item={item}
                now={now}
                mark={marks.get(`session:${item.session.id}`)}
                selecting={selecting}
                selected={selectedIds.has(item.session.id)}
                onToggleSelect={onToggleSelect}
                onSetState={onSetState}
                onUpdateMark={onUpdateMark}
              />
            ))}
          </ul>
        </CollapsibleContent>
      </Collapsible>
    </section>
  );
}

function DeskCard({
  item,
  now,
  mark,
  selecting,
  selected,
  onToggleSelect,
  onSetState,
  onUpdateMark,
}: {
  item: DeskItemDto;
  now: number;
  mark: SessionMarkDto | undefined;
  selecting: boolean;
  selected: boolean;
  onToggleSelect(sessionId: string): void;
  onSetState(sessionId: string, state: DeskManualState): Promise<void>;
  onUpdateMark: UpdateMark;
}) {
  const t = useT();
  const text = t.desk;
  const navigate = useNavigate();
  const session = item.session;
  const title = session.title || text.card.untitled;
  const unread = session.readState?.unread === true;
  // 备注以本机标记的最新值为准（在这里刚改过的马上就能看到），没读到时用看板里带的第一行。
  const note = mark === undefined ? item.mark.noteFirstLine : (mark.note?.split("\n")[0]?.trim() || null);
  const selfRunning = session.runStatus.running || (session.runStatus.backgroundTaskCount ?? 0) > 0;
  const status = sessionUiStatus(session, 0, 0, { ...session.runStatus, running: item.treeRunning });
  const open = () => void navigate({ to: "/sessions/$sessionId", params: { sessionId: session.id } });

  const stop = async () => {
    try {
      await api.interrupt(session.id);
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.card.stopFailed });
    }
  };

  const statusLine = (() => {
    if (item.state === "running") {
      const elapsed = formatElapsed(now - (item.treeRunningSince ?? now));
      return session.runStatus.running || !selfRunning ? text.card.running(session.runStatus.activity ?? null, elapsed) : text.card.backgroundOnly(elapsed);
    }
    const finishedAt = session.readState?.finishedAt ?? null;
    if (item.state === "unread" && finishedAt !== null) {
      const time = formatRelativeTime(finishedAt, new Date(now));
      return session.readState?.outcome === "failed" ? text.card.failed(time) : text.card.finished(time);
    }
    return text.card.activity(formatRelativeTime(lastActivityOf(item), new Date(now)));
  })();

  const renderCard = (handle: MarkCardHandle | null) => (
    <li
      className={cn(
        "group/card relative flex flex-col gap-1.5 rounded-md border border-border bg-card p-2.5 shadow-xs",
        unread && "border-primary/40",
        selecting && "cursor-pointer select-none",
        selecting && selected && "border-primary bg-primary/5 ring-1 ring-primary/30",
      )}
      data-testid="desk-card"
      data-session-id={session.id}
      data-unread={unread ? "true" : undefined}
      data-selected={selecting && selected ? "true" : undefined}
      onClick={
        selecting
          ? (event) => {
              const target = event.target as HTMLElement | null;
              if (target?.closest("button, a, input, [role='checkbox'], [role='menuitem']") !== null) return;
              onToggleSelect(session.id);
            }
          : undefined
      }
      {...handle?.anchorProps}
    >
      <div className="flex items-start gap-2 pr-6">
        {selecting ? (
          <Checkbox
            checked={selected}
            onCheckedChange={() => onToggleSelect(session.id)}
            onClick={(event) => event.stopPropagation()}
            aria-label={text.batch.selectCard(title)}
            data-testid="desk-card-select"
            className="mt-0.5"
          />
        ) : null}
        <SessionStatusDot status={status} className="mt-0.5" />
        <button
          type="button"
          className={cn("min-w-0 flex-1 cursor-pointer text-left text-small break-words text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring", unread ? "font-semibold" : "font-medium")}
          onClick={selecting ? () => onToggleSelect(session.id) : open}
          data-testid="desk-card-open"
        >
          {title}
        </button>
        {unread ? (
          <span className="shrink-0 rounded-xs bg-primary/10 px-1 text-caption font-medium text-primary-text" data-testid="desk-card-unread">
            {text.card.unread}
          </span>
        ) : null}
      </div>
      <p className="m-0 truncate text-caption text-subtle-foreground">
        {[session.project.name, session.agent?.displayName ?? session.agentId].filter(Boolean).join(" · ")}
      </p>
      {item.needs.length > 0 ? (
        <div className="flex flex-col gap-1">
          {item.needs.slice(0, 2).map((need) => (
            <p key={need.id} className="m-0 line-clamp-2 text-caption text-foreground">
              <span className="mr-1 rounded-xs bg-warning/15 px-1 font-medium text-warning-foreground">{text.card.needs[need.kind]}</span>
              {need.summary}
            </p>
          ))}
          {item.needs.length > 2 ? <p className="m-0 text-caption text-subtle-foreground">{text.card.moreNeeds(item.needs.length - 2)}</p> : null}
        </div>
      ) : null}
      <p className="m-0 truncate text-caption text-muted-foreground">{statusLine}</p>
      {note === null ? null : (
        <p className="m-0 flex items-start gap-1 text-caption text-foreground" data-testid="desk-card-note">
          <StickyNoteIcon className="mt-0.5 size-3 shrink-0 text-subtle-foreground" aria-hidden="true" />
          <span className="line-clamp-2">{note}</span>
        </p>
      )}
      {selfRunning ? (
        <div className="flex">
          <Button size="sm" variant="ghost" onClick={() => void stop()} data-testid="desk-card-stop">
            <CircleStopIcon />
            {text.card.stop}
          </Button>
        </div>
      ) : null}
      <AdaptiveMenu modal={false}>
        <AdaptiveMenuTrigger asChild>
          <button
            ref={handle?.triggerRef}
            type="button"
            className="absolute top-2 right-2 inline-flex size-6 items-center justify-center rounded-sm text-subtle-foreground outline-none hover:bg-background hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={text.card.actions}
            data-testid="desk-card-menu"
          >
            <MoreHorizontalIcon className="size-4" />
          </button>
        </AdaptiveMenuTrigger>
        <AdaptiveMenuContent align="end" className="w-44" title={title} {...handle?.menuContentProps}>
          <AdaptiveMenuItem onSelect={open}>{text.card.open}</AdaptiveMenuItem>
          <AdaptiveMenuSeparator />
          {DESK_MANUAL_STATES.filter((targetState) => targetState !== "unread" || canManuallyMarkUnread(item.state)).map((targetState) => {
            const current = item.state === targetState;
            return (
              <AdaptiveMenuItem
                key={targetState}
                onSelect={() => void onSetState(session.id, targetState)}
                data-testid="desk-card-state"
                data-state={targetState}
                data-checked={current ? "true" : undefined}
              >
                <CheckIcon className={cn("size-4", current ? "text-primary-text!" : "invisible")} aria-hidden="true" />
                <span>{text.states[targetState]}</span>
              </AdaptiveMenuItem>
            );
          })}
          {handle === null ? null : (
            <>
              <AdaptiveMenuSeparator />
              <AdaptiveMenuItem onSelect={handle.openFromMenu} data-testid="desk-card-note-edit">
                <StickyNoteIcon />
                {text.card.writeNote}
              </AdaptiveMenuItem>
            </>
          )}
        </AdaptiveMenuContent>
      </AdaptiveMenu>
    </li>
  );

  return (
    <MarkCard
      hoverEnabled={false}
      label={t.conversation.list.card.label(title)}
      content={(control) => (
        <SessionCardContent
          item={session}
          mark={mark}
          status={status}
          pending={session.runStatus.pendingApprovals}
          lastActivityAt={lastActivityOf(item)}
          parentLabel={null}
          groupName={null}
          onUpdate={(change) => onUpdateMark(item, change)}
          control={control}
        />
      )}
    >
      {renderCard}
    </MarkCard>
  );
}

/** 系统通知没开时提示一句（可以不再提示）。 */
function NotifyHint({ text, onEnable }: { text: Messages["desk"]; onEnable(): void }) {
  const notify = useNotifyState();
  const [dismissed, setDismissed] = usePersistentState(NOTIFY_HINT_DISMISSED_KEY, false);
  if (dismissed || notify.enabled || readNotifyPermission() === "unsupported") return null;
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-small text-foreground" data-testid="desk-notify-hint">
      <BellIcon className="size-4 text-subtle-foreground" aria-hidden="true" />
      <span className="flex-1">{text.page.notifyHint.text}</span>
      <Button size="sm" variant="outline" onClick={onEnable}>
        {text.page.notifyHint.enable}
      </Button>
      <Button size="icon-sm" variant="ghost" aria-label={text.page.notifyHint.dismiss} onClick={() => setDismissed(true)}>
        <XIcon />
      </Button>
    </div>
  );
}

/** 先在本地改已读 / 没看（流里的更新随后到）。 */
function setReadLocally(queryClient: ReturnType<typeof useQueryClient>, ids: ReadonlySet<string>, unread: boolean): void {
  queryClient.setQueryData<ListDeskResponse>(deskKeys.all, (previous) =>
    previous === undefined
      ? previous
      : {
          items: previous.items.map((item) =>
            ids.has(item.session.id)
              ? {
                  ...item,
                  state: !unread && item.state === "unread" ? "active" : item.state,
                  session: { ...item.session, readState: { ...(item.session.readState ?? { finishedAt: null, outcome: null }), unread } },
                }
              : item,
          ),
        },
  );
}

/** 先在本地乐观改掉选中项的 state（返回改动前的快照用于失败恢复）。 */
function applyDeskStateLocally(
  queryClient: ReturnType<typeof useQueryClient>,
  ids: ReadonlySet<string>,
  state: DeskManualState,
): Map<string, DeskItemDto> {
  const previous = new Map<string, DeskItemDto>();
  queryClient.setQueryData<ListDeskResponse>(deskKeys.all, (current) => {
    if (current === undefined) return current;
    return {
      items: current.items.map((item) => {
        if (!ids.has(item.session.id)) return item;
        previous.set(item.session.id, item);
        const unread = state === "unread";
        return {
          ...item,
          state,
          stateSource: unread ? "system" : "manual",
          mark: { ...item.mark, mark: unread ? null : state },
          session: {
            ...item.session,
            readState: { ...(item.session.readState ?? { finishedAt: null, outcome: null }), unread },
          },
        };
      }),
    };
  });
  return previous;
}

/** 请求失败或部分未写入时把对应卡片恢复成改动前的快照。 */
function restoreDeskItemsLocally(
  queryClient: ReturnType<typeof useQueryClient>,
  previous: ReadonlyMap<string, DeskItemDto>,
): void {
  if (previous.size === 0) return;
  queryClient.setQueryData<ListDeskResponse>(deskKeys.all, (current) =>
    current === undefined
      ? current
      : {
          items: current.items.map((item) => previous.get(item.session.id) ?? item),
        },
  );
}
