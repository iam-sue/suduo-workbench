import {
  SESSION_MARK_VALUES,
  SESSION_NOTE_MAX_LENGTH,
  type SessionListItemDto,
  type SessionMarkDto,
  type SessionMarkValue,
  type UpdateSessionMarkRequest,
  type UpdateSessionMarkResponse,
} from "@suduo/client-contracts";
import { useQuery } from "@tanstack/react-query";
import { CirclePauseIcon, CirclePlayIcon, ExternalLinkIcon, SquareCheckIcon, StickyNoteIcon, type LucideIcon } from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent, type ReactElement, type ReactNode } from "react";
import { useT } from "../../i18n/provider.js";
import { formatDateTime, formatRelativeTime } from "../../ui/format.js";
import type { SessionUiStatus } from "../../ui/session-status.js";
import { Button } from "@/components/ui/button";
import { BottomSheet, BottomSheetContent, BottomSheetTitle } from "@/components/ui/bottom-sheet";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { useLayoutTier } from "../../ui/layout-tier.js";
import { larkRecordQuery } from "../lark/board/queries.js";
import { requirementQuery } from "../requirements/queries.js";
import type { GroupMarkCounts, SourceGroup } from "./session-list.js";

/**
 * 会话列表的标记与备注卡片（会话列表标记与备注卡片 4.2、4.5、4.6）：
 * 行与组头上的小标签与便签图标；停在名字上弹出、或从「…」菜单打开的卡片；卡片里改标记、写备注；组卡片只读显示看板状态。
 */

const MARK_ICONS: Record<SessionMarkValue, LucideIcon> = {
  active: CirclePlayIcon,
  parked: CirclePauseIcon,
  done: SquareCheckIcon,
};

const MARK_TONES: Record<SessionMarkValue, string> = {
  active: "bg-primary-soft text-primary-text",
  parked: "bg-muted text-status-hold",
  done: "bg-success-soft text-success",
};

/** 标题后面的小标签：图标 + 字（列表太窄时只留图标，读屏读全称，4.2）；再加便签图标表示有备注。 */
export function MarkBadges({ mark, showDone = false }: { mark: SessionMarkDto | undefined; showDone?: boolean }) {
  const text = useT().conversation.list.marks;
  if (mark === undefined) return null;
  const value = mark.mark === "done" && !showDone ? null : mark.mark;
  if (value === null && mark.note === null) return null;
  const Icon = value === null ? null : MARK_ICONS[value];
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      {value === null || Icon === null ? null : (
        <span
          className={cn("inline-flex items-center gap-0.5 rounded-xs px-1 text-caption font-medium", MARK_TONES[value])}
          title={text.badge(text[value])}
          data-testid="session-mark-badge"
          data-mark={value}
        >
          <Icon className="size-3 shrink-0" aria-hidden="true" />
          <span className="hidden @[15rem]/rail:inline" aria-hidden="true">
            {text[value]}
          </span>
          <span className="sr-only">{text.badge(text[value])}</span>
        </span>
      )}
      {mark.note === null ? null : (
        <span className="inline-flex text-subtle-foreground" title={text.hasNote} data-testid="session-note-indicator">
          <StickyNoteIcon className="size-3" aria-hidden="true" />
          <span className="sr-only">{text.hasNote}</span>
        </span>
      )}
    </span>
  );
}

/** 卡片的开关：停在名字上半秒弹出（R7），或从「…」菜单打开（焦点进卡片，按 Esc 关了回到「…」）。 */
export interface MarkCardHandle {
  /** 放在名字文字上：鼠标停留半秒弹出。 */
  hoverProps: { onPointerEnter(event: PointerEvent): void; onPointerLeave(event: PointerEvent): void };
  /** 放在锚点（整行 / 整个组头）上：鼠标离开整行稍等再收起，移向卡片的路上不收（复核 M6）。 */
  anchorProps: { onPointerEnter(): void; onPointerLeave(): void };
  /** 「…」菜单里「备注与标记…」。 */
  openFromMenu(): void;
  /** 放在那个「…」菜单的内容上：从菜单打开卡片时不把焦点还给「…」（还回去会让卡片以为焦点出去了而关掉）。 */
  menuContentProps: { onCloseAutoFocus(event: Event): void };
  /** 放在「…」按钮上：从菜单打开的卡片按 Esc 关了，焦点回到它。 */
  triggerRef(node: HTMLButtonElement | null): void;
}

/** 卡片里的内容告诉卡片：留着别随鼠标移开收起（编辑备注、有「恢复成那一版」时），以及 Esc 先交给谁（取消编辑）。 */
export interface MarkCardControl {
  setSticky(sticky: boolean): void;
  setEscapeHandler(handler: (() => void) | null): void;
}

/** 停多久弹出、离开多久收起（毫秒，4.5）。 */
const HOVER_OPEN_DELAY = 500;
const HOVER_CLOSE_DELAY = 300;

/**
 * 同一时间只留一张「定住」的卡（从菜单打开的、正在编辑的）：它开着时，停在别的名字上不再弹第二张（复核 L6）。
 * 列表里各行各自一张卡，用模块里的一个记号协调。
 */
let pinnedCard: symbol | null = null;

/**
 * 卡片的锚点与弹层：children 拿到开关后返回锚点元素（整行 / 整个组头，卡片弹在它右边、不挡列表）。
 * hoverEnabled：带标记或备注、没在拖动或改名时才自动弹（R7）。编辑备注时鼠标移开不收起。
 */
export function MarkCard({
  hoverEnabled,
  label,
  children,
  content,
}: {
  hoverEnabled: boolean;
  /** 卡片的读屏名。 */
  label: string;
  children(handle: MarkCardHandle): ReactElement;
  content(control: MarkCardControl): ReactNode;
}) {
  const phone = useLayoutTier() === "phone";
  const [open, setOpen] = useState<"hover" | "menu" | null>(null);
  const [me] = useState(() => Symbol("mark-card"));
  // 卡片的几个开关量放在同一个对象里：卸载时清掉的就是之后改过的计时器。
  const state = useRef({
    openTimer: 0,
    closeTimer: 0,
    sticky: false,
    escape: null as (() => void) | null,
    fromMenu: false,
    interactedOutside: false,
    trigger: null as HTMLButtonElement | null,
  });
  const release = () => {
    if (pinnedCard === me) pinnedCard = null;
  };
  useEffect(() => {
    const current = state.current;
    return () => {
      window.clearTimeout(current.openTimer);
      window.clearTimeout(current.closeTimer);
      if (pinnedCard === me) pinnedCard = null;
    };
  }, [me]);
  const close = () => {
    const current = state.current;
    window.clearTimeout(current.openTimer);
    window.clearTimeout(current.closeTimer);
    current.sticky = false;
    current.escape = null;
    release();
    setOpen(null);
  };
  const cancelClose = () => window.clearTimeout(state.current.closeTimer);
  const scheduleClose = () => {
    const current = state.current;
    window.clearTimeout(current.openTimer);
    if (open !== "hover" || current.sticky) return;
    window.clearTimeout(current.closeTimer);
    current.closeTimer = window.setTimeout(close, HOVER_CLOSE_DELAY);
  };
  const handle: MarkCardHandle = {
    hoverProps: {
      onPointerEnter: (event) => {
        if (event.pointerType === "touch") return;
        cancelClose();
        if (!hoverEnabled || open !== null || (pinnedCard !== null && pinnedCard !== me)) return;
        window.clearTimeout(state.current.openTimer);
        state.current.openTimer = window.setTimeout(() => {
          if (pinnedCard === null || pinnedCard === me) setOpen((current) => current ?? "hover");
        }, HOVER_OPEN_DELAY);
      },
      // 还没弹出就移开了名字：不弹；弹出之后由离开整行来收（anchorProps）。
      onPointerLeave: () => window.clearTimeout(state.current.openTimer),
    },
    anchorProps: { onPointerEnter: cancelClose, onPointerLeave: scheduleClose },
    openFromMenu: () => {
      const current = state.current;
      window.clearTimeout(current.openTimer);
      window.clearTimeout(current.closeTimer);
      current.fromMenu = true;
      current.interactedOutside = false;
      pinnedCard = me;
      setOpen("menu");
    },
    menuContentProps: {
      onCloseAutoFocus: (event) => {
        if (state.current.fromMenu) event.preventDefault();
      },
    },
    triggerRef: (node) => {
      state.current.trigger = node;
    },
  };
  const control: MarkCardControl = {
    setSticky: (sticky) => {
      state.current.sticky = sticky;
      if (sticky) {
        cancelClose();
        if (pinnedCard === null) pinnedCard = me;
      } else if (open !== "menu") release();
    },
    setEscapeHandler: (handler) => {
      state.current.escape = handler;
    },
  };
  if (phone) {
    return (
      <>
        {children(handle)}
        <BottomSheet
          open={open !== null}
          onOpenChange={(next) => {
            if (!next) close();
          }}
        >
          <BottomSheetContent showCloseButton aria-label={label} data-testid="session-mark-card">
            <BottomSheetTitle className="sr-only">{label}</BottomSheetTitle>
            {open === null ? null : content(control)}
          </BottomSheetContent>
        </BottomSheet>
      </>
    );
  }
  return (
    <Popover
      open={open !== null}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <PopoverAnchor asChild>{children(handle)}</PopoverAnchor>
      {open === null ? null : (
        <PopoverContent
          side="right"
          align="start"
          sideOffset={8}
          collisionPadding={8}
          className="w-80 p-0"
          role="dialog"
          aria-label={label}
          data-testid="session-mark-card"
          // 停在名字上弹出的不抢焦点（键盘还在列表里）；从菜单打开的焦点进卡片。
          onOpenAutoFocus={(event) => {
            if (open !== "menu") event.preventDefault();
          }}
          // 点了卡片外面：焦点留在点的地方，不抢回「…」（复核 M2）；按 Esc 关的才回到「…」。
          onInteractOutside={() => {
            state.current.interactedOutside = true;
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const current = state.current;
            if (current.fromMenu && !current.interactedOutside && current.trigger?.isConnected === true) current.trigger.focus();
            current.fromMenu = false;
            current.interactedOutside = false;
          }}
          // 编辑备注时 Esc 只取消编辑，卡片不关（复核 L5：焦点在「保存 / 取消」上也一样）。
          onEscapeKeyDown={(event) => {
            const escape = state.current.escape;
            if (escape === null) return;
            event.preventDefault();
            escape();
          }}
          onPointerEnter={cancelClose}
          onPointerLeave={scheduleClose}
        >
          {content(control)}
        </PopoverContent>
      )}
    </Popover>
  );
}

/** 卡片里改标记（4.5「标记切换」）：点一种就换成这一种，再点当前那种或「清除」就去掉。 */
function MarkSwitcher({ mark, onChange }: { mark: SessionMarkValue | null; onChange(next: SessionMarkValue | null): void }) {
  const text = useT().conversation.list;
  return (
    <div className="flex flex-wrap items-center gap-1" role="group" aria-label={text.card.markHeading}>
      <span className="mr-1 text-caption text-subtle-foreground">{text.card.markHeading}</span>
      {SESSION_MARK_VALUES.map((value) => {
        const Icon = MARK_ICONS[value];
        const active = mark === value;
        return (
          <button
            key={value}
            type="button"
            aria-pressed={active}
            className={cn(
              "inline-flex h-6 items-center gap-1 rounded-sm border px-1.5 text-caption outline-none focus-visible:ring-2 focus-visible:ring-ring",
              active ? cn("border-transparent font-medium", MARK_TONES[value]) : "border-border text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
            onClick={() => onChange(active ? null : value)}
            data-testid="session-mark-option"
            data-mark={value}
          >
            <Icon className="size-3" aria-hidden="true" />
            {text.marks[value]}
          </button>
        );
      })}
      {mark === null ? null : (
        <button
          type="button"
          className="inline-flex h-6 items-center rounded-sm px-1.5 text-caption text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => onChange(null)}
          data-testid="session-mark-clear"
        >
          {text.card.clearMark}
        </button>
      )}
    </div>
  );
}

/** 标记与标记时间（卡片第二行）。 */
function MarkLine({ mark }: { mark: SessionMarkDto | undefined }) {
  const text = useT().conversation.list;
  const value = mark?.mark ?? null;
  if (value === null || mark === undefined) return <p className="m-0 text-caption text-subtle-foreground">{text.card.noMark}</p>;
  const Icon = MARK_ICONS[value];
  const at = mark.markedAt;
  return (
    <p className="m-0 flex items-center gap-1 text-caption text-muted-foreground" data-testid="session-mark-line">
      <span className={cn("inline-flex items-center gap-0.5 rounded-xs px-1 font-medium", MARK_TONES[value])}>
        <Icon className="size-3" aria-hidden="true" />
        {text.marks[value]}
      </span>
      {at === null ? null : (
        <time dateTime={new Date(at).toISOString()} title={formatDateTime(at)}>
          {text.card.markedTime(formatRelativeTime(at))}
        </time>
      )}
    </p>
  );
}

/** 网址末尾跟着的标点不算网址（句末的句点、逗号；没配对的右括号）。 */
const URL_PATTERN = /https?:\/\/[^\s<>"'，。；、）】」』]+/gu;

function trimUrl(raw: string): string {
  let url = raw.replace(/[.,;:!?'"]+$/u, "");
  while (url.endsWith(")") && (url.match(/\(/gu)?.length ?? 0) < (url.match(/\)/gu)?.length ?? 0)) url = url.slice(0, -1);
  return url;
}

/** 备注里的网址可点（4.6），其余原样（保留换行）。 */
function NoteText({ note }: { note: string }) {
  const parts: ReactNode[] = [];
  let at = 0;
  for (const match of note.matchAll(URL_PATTERN)) {
    const url = trimUrl(match[0]);
    const start = match.index;
    if (start > at) parts.push(note.slice(at, start));
    parts.push(
      <a key={start} href={url} target="_blank" rel="noreferrer noopener" className="text-primary-text underline underline-offset-2">
        {url}
      </a>,
    );
    at = start + url.length;
  }
  if (at < note.length) parts.push(note.slice(at));
  return (
    <p className="m-0 text-small whitespace-pre-wrap break-words text-foreground" data-testid="session-note-text">
      {parts}
    </p>
  );
}

// ── 留在这台电脑浏览器里的（丢了无害）：没保存的备注草稿（4.6）、被别处盖掉的那一版（R11） ──

function readStored<T>(key: string, valid: (value: unknown) => value is T): T | null {
  try {
    const raw = window.localStorage.getItem(key);
    const parsed: unknown = raw === null ? null : JSON.parse(raw);
    return valid(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeStored(key: string, value: unknown): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // 记不住不影响使用。
  }
}

/** 草稿连同开始编辑时看到的备注时间一起记（复核 M5：带回草稿再保存时，照样能发现这期间别处改过）。 */
export interface NoteDraft {
  text: string;
  basis: number | null;
}

const isNoteDraft = (value: unknown): value is NoteDraft =>
  typeof value === "object" && value !== null && typeof (value as NoteDraft).text === "string" && ((value as NoteDraft).basis === null || typeof (value as NoteDraft).basis === "number");

export function readNoteDraft(key: string): NoteDraft | null {
  return readStored(`suduo.sessions.noteDraft.${key}`, isNoteDraft);
}

export function writeNoteDraft(key: string, draft: NoteDraft | null): void {
  writeStored(`suduo.sessions.noteDraft.${key}`, draft);
}

/** 被盖掉的那一版：卡片关了、换页面回来也还能恢复，直到恢复或点「知道了」（复核 M4）。 */
interface OverwrittenNote {
  note: string;
  updatedAt: number;
}

const isOverwrittenNote = (value: unknown): value is OverwrittenNote =>
  typeof value === "object" && value !== null && typeof (value as OverwrittenNote).note === "string" && typeof (value as OverwrittenNote).updatedAt === "number";

function readOverwritten(key: string): OverwrittenNote | null {
  return readStored(`suduo.sessions.noteOverwritten.${key}`, isOverwrittenNote);
}

function writeOverwritten(key: string, value: OverwrittenNote | null): void {
  writeStored(`suduo.sessions.noteOverwritten.${key}`, value);
}

/** 备注：看、编辑（草稿、⌘ / Ctrl + Enter 保存、Esc 取消）、被别处改过时告知并可恢复（4.6、R11）。 */
function NoteSection({
  markKey,
  mark,
  onSave,
  control,
}: {
  /** 草稿按它记（`session:<id>` / 组键）。 */
  markKey: string;
  mark: SessionMarkDto | undefined;
  /** 保存；失败返回 null（页面已提示），留在编辑里。 */
  onSave(note: string | null, basis: number | null): Promise<UpdateSessionMarkResponse | null>;
  control: MarkCardControl;
}) {
  const t = useT();
  const text = t.conversation.list.card;
  const note = mark?.note ?? null;
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [fromDraft, setFromDraft] = useState(false);
  const [basis, setBasis] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [overwritten, setOverwrittenState] = useState<OverwrittenNote | null>(() => readOverwritten(markKey));
  const setOverwritten = (next: OverwrittenNote | null) => {
    writeOverwritten(markKey, next);
    setOverwrittenState(next);
  };
  const cancel = () => {
    writeNoteDraft(markKey, null);
    setEditing(false);
  };
  // 编辑中、有「恢复成那一版」时卡片别随鼠标移开收起；编辑中 Esc 先取消编辑（复核 L5）。
  useEffect(() => {
    control.setSticky(editing || overwritten !== null);
    control.setEscapeHandler(editing ? cancel : null);
  });
  const start = () => {
    const draft = readNoteDraft(markKey);
    const restored = draft !== null && draft.text !== (note ?? "");
    setValue(restored ? draft.text : (note ?? ""));
    setFromDraft(restored);
    setBasis(restored ? draft.basis : (mark?.noteUpdatedAt ?? null));
    setEditing(true);
  };
  const save = async () => {
    if (saving) return;
    setSaving(true);
    const response = await onSave(value.trim() === "" ? null : value, basis);
    setSaving(false);
    if (response === null) return;
    writeNoteDraft(markKey, null);
    setEditing(false);
    if (response.overwrittenNote !== null) setOverwritten(response.overwrittenNote);
  };
  const restore = async () => {
    if (overwritten === null) return;
    const response = await onSave(overwritten.note, mark?.noteUpdatedAt ?? null);
    if (response !== null) setOverwritten(null);
  };
  if (editing) {
    return (
      <div className="flex flex-col gap-1.5">
        {fromDraft ? (
          <p className="m-0 flex items-center gap-1 text-caption text-muted-foreground" data-testid="session-note-draft">
            {text.draftRestored}
            <button
              type="button"
              className="rounded-xs px-1 text-primary-text outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => {
                writeNoteDraft(markKey, null);
                setValue(note ?? "");
                setBasis(mark?.noteUpdatedAt ?? null);
                setFromDraft(false);
              }}
            >
              {text.discardDraft}
            </button>
          </p>
        ) : null}
        <label className="sr-only" htmlFor={`note-${markKey}`}>
          {text.noteHeading}
        </label>
        <Textarea
          id={`note-${markKey}`}
          className="min-h-24 text-small max-md:text-[16px]"
          value={value}
          maxLength={SESSION_NOTE_MAX_LENGTH}
          placeholder={text.notePlaceholder}
          autoFocus
          onChange={(event) => {
            setValue(event.target.value);
            writeNoteDraft(markKey, { text: event.target.value, basis });
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              void save();
            }
          }}
          data-testid="session-note-input"
        />
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-caption text-subtle-foreground" title={text.saveHint}>
            {text.saveHint}
          </span>
          <span className="shrink-0 text-caption text-subtle-foreground">{text.noteLength(value.length, SESSION_NOTE_MAX_LENGTH)}</span>
          <Button size="sm" variant="ghost" type="button" onClick={cancel}>
            {text.cancel}
          </Button>
          <Button size="sm" variant="primary" type="button" loading={saving} onClick={() => void save()} data-testid="session-note-save">
            {text.save}
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1">
      {note === null ? (
        <p className="m-0 flex items-center gap-1 text-small text-subtle-foreground">
          {text.noNote}
          <button
            type="button"
            className="rounded-xs px-1 text-primary-text outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            onClick={start}
            data-testid="session-note-add"
          >
            {text.addNote}
          </button>
        </p>
      ) : (
        <>
          <NoteText note={note} />
          <div className="flex items-center gap-2">
            {mark?.noteUpdatedAt == null ? null : (
              <time className="min-w-0 flex-1 text-caption text-subtle-foreground" dateTime={new Date(mark.noteUpdatedAt).toISOString()} title={formatDateTime(mark.noteUpdatedAt)}>
                {text.noteWrittenAt(formatRelativeTime(mark.noteUpdatedAt))}
              </time>
            )}
            <Button size="sm" variant="ghost" type="button" className="ml-auto" onClick={start} data-testid="session-note-edit">
              {text.edit}
            </Button>
          </div>
        </>
      )}
      {overwritten === null ? null : (
        <div className="flex flex-col gap-1 rounded-sm bg-warning-soft px-2 py-1.5 text-caption text-foreground" role="status" data-testid="session-note-overwritten">
          <span>{text.overwritten(formatRelativeTime(overwritten.updatedAt))}</span>
          <span className="line-clamp-3 whitespace-pre-wrap text-muted-foreground">{overwritten.note}</span>
          <span className="flex items-center gap-3">
            <button
              type="button"
              className="rounded-xs text-primary-text outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => void restore()}
              data-testid="session-note-restore"
            >
              {text.restoreOverwritten}
            </button>
            <button
              type="button"
              className="rounded-xs text-muted-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setOverwritten(null)}
              data-testid="session-note-dismiss-overwritten"
            >
              {text.dismissOverwritten}
            </button>
          </span>
        </div>
      )}
    </div>
  );
}

/** 改标记或备注：返回保存后的结果，失败返回 null（页面已提示）。 */
export type MarkUpdater = (change: UpdateSessionMarkRequest) => Promise<UpdateSessionMarkResponse | null>;

/** 卡片的骨架：头、标记、备注、补充信息、标记切换。 */
function CardBody({
  header,
  markKey,
  mark,
  details,
  onUpdate,
  control,
}: {
  header: ReactNode;
  markKey: string;
  mark: SessionMarkDto | undefined;
  details: ReactNode;
  onUpdate: MarkUpdater;
  control: MarkCardControl;
}) {
  return (
    <div className="flex flex-col">
      <div className="flex flex-col gap-1 px-3 pt-3 pb-2">
        {header}
        <MarkLine mark={mark} />
      </div>
      <div className="border-t border-border px-3 py-2">
        <NoteSection
          markKey={markKey}
          mark={mark}
          onSave={(note, basis) => onUpdate({ note, noteBasis: basis })}
          control={control}
        />
      </div>
      <div className="flex flex-col gap-1 border-t border-border px-3 py-2 text-caption text-muted-foreground">{details}</div>
      <div className="border-t border-border px-3 py-2">
        <MarkSwitcher mark={mark?.mark ?? null} onChange={(next) => void onUpdate({ mark: next })} />
      </div>
    </div>
  );
}

/** 会话卡片（4.5）。 */
export function SessionCardContent({
  item,
  mark,
  status,
  pending,
  lastActivityAt,
  parentLabel,
  groupName,
  onUpdate,
  control,
}: {
  item: SessionListItemDto;
  mark: SessionMarkDto | undefined;
  status: SessionUiStatus;
  pending: number;
  lastActivityAt: number;
  parentLabel: string | null;
  /** 属于哪条需求（「REQ-12 标题」）；普通会话为 null。 */
  groupName: string | null;
  onUpdate: MarkUpdater;
  control: MarkCardControl;
}) {
  const t = useT();
  const text = t.conversation.list;
  const agentName = item.agent?.displayName ?? item.agentId ?? "";
  const statusLabel = status === "approval" ? text.row.awaitingApproval(pending) : text.card.status[status];
  const preview = item.preview === null ? null : `${item.preview.role === "user" ? text.row.previewFromYou : ""}${item.preview.text}`;
  return (
    <CardBody
      header={
        <div className="flex items-start gap-2">
          <p className="m-0 min-w-0 flex-1 text-small font-semibold break-words text-foreground">{item.title || t.conversation.untitled}</p>
          {agentName === "" ? null : <span className="shrink-0 rounded-xs bg-muted px-1 text-caption text-muted-foreground">{agentName}</span>}
        </div>
      }
      markKey={`session:${item.id}`}
      mark={mark}
      onUpdate={onUpdate}
      control={control}
      details={
        <>
          <p className="m-0">
            {statusLabel} · <time dateTime={new Date(lastActivityAt).toISOString()}>{formatRelativeTime(lastActivityAt)}</time>
          </p>
          {preview === null ? null : <p className="m-0 line-clamp-2">{text.card.lastLine(preview)}</p>}
          {parentLabel === null ? null : <p className="m-0 truncate">{parentLabel}</p>}
          {groupName === null ? null : <p className="m-0 truncate">{text.card.belongsTo(groupName)}</p>}
        </>
      }
    />
  );
}

/** 组卡片（4.5）：组里会话的计数、看板上的状态（只读）、打开需求。 */
export function GroupCardContent({
  group,
  number,
  title,
  mark,
  counts,
  boardProjectId,
  onOpenRequirement,
  onUpdate,
  control,
}: {
  group: SourceGroup;
  number: string | null;
  title: string | null;
  mark: SessionMarkDto | undefined;
  counts: GroupMarkCounts;
  /** Lark 行读详情要用的项目（远程项目 id）；没有时不显示 Lark 行的看板状态。 */
  boardProjectId: string | undefined;
  onOpenRequirement?(): void;
  onUpdate: MarkUpdater;
  control: MarkCardControl;
}) {
  const text = useT().conversation.list.card;
  const parts = (["running", "approval", "error", "active", "parked", "done"] as const)
    .filter((key) => counts[key] > 0)
    .map((key) => text.counts[key](counts[key]));
  return (
    <CardBody
      header={
        <div className="flex items-start gap-1.5">
          {number === null ? null : <span className="shrink-0 rounded-xs bg-muted px-1 font-mono text-caption text-muted-foreground">{number}</span>}
          {title === null ? null : <p className="m-0 min-w-0 flex-1 text-small font-semibold break-words text-foreground">{title}</p>}
        </div>
      }
      markKey={group.key}
      mark={mark}
      onUpdate={onUpdate}
      control={control}
      details={
        <>
          <p className="m-0" data-testid="session-group-card-counts">
            {[text.counts.total(counts.total), ...parts].join(parts.length > 0 ? " · " : "")}
          </p>
          <div className="flex items-center gap-2">
            <BoardStatus group={group} projectId={boardProjectId} />
            {onOpenRequirement === undefined ? null : (
              <Button size="sm" variant="ghost" type="button" className="ml-auto" onClick={onOpenRequirement}>
                <ExternalLinkIcon />
                {text.openRequirement}
              </Button>
            )}
          </div>
        </>
      }
    />
  );
}

/** 看板上的状态（4.5）：卡片打开时才读；读不到只告知，不报错。 */
function BoardStatus({ group, projectId }: { group: SourceGroup; projectId: string | undefined }) {
  if (group.kind === "requirement" && group.targetId !== null) return <RequirementBoardStatus requirementId={group.targetId} />;
  const row = group.externalItem;
  if (group.kind === "external_item" && row !== null && projectId !== undefined) return <LarkBoardStatus projectId={projectId} row={row} />;
  return <BoardStatusLine state="unavailable" />;
}

function RequirementBoardStatus({ requirementId }: { requirementId: string }) {
  const t = useT();
  const query = useQuery({ ...requirementQuery(requirementId), retry: false, refetchOnWindowFocus: false });
  if (query.isPending) return <BoardStatusLine state="loading" />;
  return query.data === undefined ? <BoardStatusLine state="unavailable" /> : <BoardStatusLine state="ready" label={t.common.requirementStatus[query.data.status]} />;
}

function LarkBoardStatus({ projectId, row }: { projectId: string; row: NonNullable<SourceGroup["externalItem"]> }) {
  const query = useQuery({ ...larkRecordQuery(projectId, row.recordId, { baseToken: row.baseToken, tableId: row.tableId }), refetchOnWindowFocus: false });
  if (query.isPending) return <BoardStatusLine state="loading" />;
  const column = query.data?.column?.name ?? null;
  return column === null ? <BoardStatusLine state="unavailable" /> : <BoardStatusLine state="ready" label={column} />;
}

function BoardStatusLine({ state, label }: { state: "loading" | "ready" | "unavailable"; label?: string }) {
  const text = useT().conversation.list.card.board;
  return (
    <p className="m-0 min-w-0 flex-1 truncate" data-testid="session-group-board-status" data-state={state}>
      {state === "ready" ? text.value(label ?? "") : state === "loading" ? text.loading : text.unavailable}
    </p>
  );
}
