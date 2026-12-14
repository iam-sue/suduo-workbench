import {
  MEMORY_IMPORT_LIMITS,
  PROJECT_MEMORY_LIMITS,
  type MemoryImportCandidateDto,
  type MemoryImportDestination,
  type MemoryImportPreviewResponse,
  type MemoryImportResponse,
} from "@suduo/client-contracts";
import { useQuery } from "@tanstack/react-query";
import { CopyIcon } from "lucide-react";
import { useState } from "react";
import { api } from "../../api/client.js";
import { classifyFailure } from "../../feedback/classify.js";
import { FormDialog, InlineError } from "../../feedback/components/index.js";
import type { Failure } from "../../feedback/types.js";
import { useT } from "../../i18n/provider.js";
import { showMessage } from "../../ui/message.js";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Spinner } from "@/components/ui/spinner";
import { hasImportedIntoSuDuo, importAllowed, importChoiceError, importChoicesOf, importCounts, importRequestOf, importSummaryOf, type ImportChoice } from "./logic.js";
import { projectMemoryKeys } from "./queries.js";

type Filter = "all" | MemoryImportDestination;

/**
 * 从 Claude Code 自带的项目记忆导入（需求「项目记忆、知识库与工作方式」K2-3，KI1–KI9）。由人点开：先看预览——每条建议的去向
 * 与原因，逐条可改（项目记忆 / 某条需求的结论笔记 / 不导入）；确认后导入，逐条给结果，一条没成不影响其余。
 * 只读来源；重复导入不会重复（本机服务保证），所以这里不拦「已经导过」的。
 */
export function MemoryImportDialog({
  projectId,
  open,
  onOpenChange,
  onImported,
}: {
  projectId: string;
  open: boolean;
  onOpenChange(open: boolean): void;
  onImported(): void | Promise<void>;
}) {
  const t = useT();
  const text = t.projectMemory.import;
  const preview = useQuery({
    queryKey: projectMemoryKeys.importPreview(projectId),
    queryFn: ({ signal }) => api.previewMemoryImport(projectId, { signal }),
    enabled: open,
    staleTime: 0,
    gcTime: 0,
    // 只在人点开的这一次读来源（KI1）：切回窗口、网络恢复时不自己重读。
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const [shownFor, setShownFor] = useState(open);
  // 这一次打开看到的预览：选择都基于它。导入后记忆列表会重新取，预览即使跟着变了，这里的选择与结果页也不动。
  const [data, setData] = useState<MemoryImportPreviewResponse | undefined>(undefined);
  const [choices, setChoices] = useState<Record<string, ImportChoice>>({});
  const [filter, setFilter] = useState<Filter>("all");
  const [running, setRunning] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [outcome, setOutcome] = useState<MemoryImportResponse | null>(null);
  if (shownFor !== open) {
    // 每次打开都重新读来源、按建议重填；上一次的选择与结果不留。
    setShownFor(open);
    setData(undefined);
    setChoices({});
    setFilter("all");
    setFailure(null);
    setOutcome(null);
  } else if (open && data === undefined && preview.data !== undefined && !preview.isFetching && !preview.isError) {
    // 这一次读成了才用：重新打开时读失败的话显示失败，不拿上一次的旧预览顶上。
    setData(preview.data);
    setChoices(importChoicesOf(preview.data.items));
  }
  const items = data?.items ?? [];
  const counts = importCounts(items, choices);
  const selected = counts.memory + counts.notes;
  const hasError = (item: MemoryImportCandidateDto): boolean => {
    const choice = choices[item.file];
    return choice !== undefined && importChoiceError(choice, text) !== null;
  };
  const invalidCount = items.filter(hasError).length;
  const invalid = invalidCount > 0;
  // 会盖掉 SuDuo 里内容不同的同名记忆的有几条（只告知：旧内容在历史版本里）。
  const overwriting = items.filter((item) => item.existingDiffers && choices[item.file]?.destination === "memory").length;
  const suggested = importChoicesOf(items);
  const dirty =
    outcome === null &&
    items.some((item) => choices[item.file]?.destination !== suggested[item.file]?.destination || choices[item.file]?.requirementKey !== suggested[item.file]?.requirementKey);
  const choose = (file: string, patch: Partial<ImportChoice>) =>
    setChoices((current) => ({ ...current, [file]: { ...(current[file] ?? { destination: "skip", requirementKey: "" }), ...patch } }));

  const run = async () => {
    if (invalid || selected === 0) return;
    setRunning(true);
    setFailure(null);
    try {
      const response = await api.runMemoryImport(projectId, importRequestOf(items, choices));
      setOutcome(response);
      await onImported();
    } catch (cause) {
      setFailure(classifyFailure(cause));
    } finally {
      setRunning(false);
    }
  };

  // 有问题的条目不管筛到哪一类都留在列表里：不然改了去向它就从眼前消失，导入按钮灰着却看不出为什么。
  const shown = filter === "all" ? items : items.filter((item) => (choices[item.file]?.destination ?? "skip") === filter || hasError(item));
  // 导入进行中不让关：关了导入照常做完，结果却看不到了。
  const changeOpen = (next: boolean) => {
    if (next || !running) onOpenChange(next);
  };
  return (
    <FormDialog open={open} onOpenChange={changeOpen} title={outcome === null ? text.title : text.done.title} description={outcome === null ? text.description : undefined} hasUnsavedChanges={dirty} size="lg">
      <div className="flex flex-col gap-3" data-testid="memory-import-dialog">
        {outcome !== null ? (
          <ImportOutcome outcome={outcome} directory={data?.directory ?? null} onClose={() => onOpenChange(false)} />
        ) : data === undefined && !preview.isError ? (
          <p className="m-0 flex items-center gap-2 text-small text-subtle-foreground">
            <Spinner size="sm" />
            {text.loading}
          </p>
        ) : data === undefined ? (
          <InlineError kind={classifyFailure(preview.error).kind}>{text.loadFailed(classifyFailure(preview.error).message)}</InlineError>
        ) : data.state === "unmapped" ? (
          <p className="m-0 rounded-md border border-dashed border-border px-3 py-6 text-center text-small text-muted-foreground" data-testid="memory-import-unmapped">
            {text.unmapped}
          </p>
        ) : data.state === "missing" ? (
          <div className="flex flex-col gap-1.5 rounded-md border border-dashed border-border px-3 py-4 text-small text-muted-foreground" data-testid="memory-import-missing">
            <p className="m-0">{text.missing}</p>
            <p className="m-0 text-caption text-subtle-foreground">{text.missingHint}</p>
            {data.searched.length === 0 ? null : (
              <>
                <p className="m-0 text-caption text-subtle-foreground">{text.searched}</p>
                <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                  {data.searched.map((path) => (
                    <li key={path} className="font-mono text-caption break-all text-subtle-foreground">
                      {path}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        ) : items.length === 0 ? (
          <p className="m-0 rounded-md border border-dashed border-border px-3 py-6 text-center text-small text-muted-foreground" data-testid="memory-import-empty">
            {text.empty}
          </p>
        ) : (
          <>
            <p className="m-0 text-caption break-all text-muted-foreground" data-testid="memory-import-found">
              {text.found(items.length, data.directory ?? "")}
            </p>
            {data.truncated ? <Banner tone="warning">{text.truncated(MEMORY_IMPORT_LIMITS.files)}</Banner> : null}
            {overwriting > 0 ? (
              <p className="m-0 text-caption text-warning" data-testid="memory-import-overwrite">
                {text.willOverwrite(overwriting)}
              </p>
            ) : null}
            <SegmentedControl
              aria-label={text.filter.label}
              size="sm"
              value={filter}
              onValueChange={setFilter}
              options={[
                { value: "all", label: text.filter.all(items.length) },
                { value: "memory", label: text.filter.memory(counts.memory) },
                { value: "notes", label: text.filter.notes(counts.notes) },
                { value: "skip", label: text.filter.skip(counts.skip) },
              ]}
              className="self-start"
              data-testid="memory-import-filter"
            />
            {shown.length === 0 ? (
              <p className="m-0 rounded-md border border-dashed border-border px-3 py-6 text-center text-small text-muted-foreground">{text.filterEmpty}</p>
            ) : (
              <ul className="m-0 flex max-h-[min(420px,calc(100dvh-420px))] min-h-24 list-none flex-col overflow-y-auto rounded-md border border-border p-0" data-testid="memory-import-list">
                {shown.map((item) => (
                  <ImportRow key={item.file} item={item} choice={choices[item.file] ?? { destination: "skip", requirementKey: "" }} onChange={(patch) => choose(item.file, patch)} />
                ))}
              </ul>
            )}
            {failure === null ? null : <InlineError kind={failure.kind}>{text.runFailed(failure.message)}</InlineError>}
            {/* 手机上两行：「恢复建议 / 都不导入」一行，提示与「取消 / 导入」一行（手机端对等修复 F6）。 */}
            <div className="flex items-center gap-2 max-md:flex-wrap" data-testid="memory-import-footer">
              <Button type="button" size="sm" variant="ghost" className="max-md:min-h-11" disabled={!dirty} onClick={() => setChoices(suggested)} data-testid="memory-import-reset">
                {text.reset}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="max-md:min-h-11"
                disabled={selected === 0}
                onClick={() => setChoices((current) => Object.fromEntries(items.map((item) => [item.file, { destination: "skip" as const, requirementKey: current[item.file]?.requirementKey ?? "" }])))}
                data-testid="memory-import-skip-all"
              >
                {text.skipAll}
              </Button>
              <span className="flex-1 max-md:basis-full max-md:h-0" />
              {invalid ? (
                <span className="text-caption text-danger max-md:basis-full" data-testid="memory-import-invalid">
                  {text.invalidCount(invalidCount)}
                </span>
              ) : null}
              <Button type="button" variant="secondary" className="max-md:min-h-11 max-md:flex-1" disabled={running} onClick={() => onOpenChange(false)} data-testid="memory-import-cancel">
                {text.cancel}
              </Button>
              <Button type="button" className="max-md:min-h-11 max-md:flex-1" loading={running} disabled={invalid || selected === 0} onClick={() => void run()} data-testid="memory-import-run">
                {text.run(selected)}
              </Button>
            </div>
          </>
        )}
      </div>
    </FormDialog>
  );
}

/** 一条：名字、类型、字数、说明、建议的原因；去向可改；进记忆 / 进笔记时可以带需求编号（进笔记必填）。 */
function ImportRow({ item, choice, onChange }: { item: MemoryImportCandidateDto; choice: ImportChoice; onChange(patch: Partial<ImportChoice>): void }) {
  const t = useT();
  const text = t.projectMemory.import;
  const allowed = importAllowed(item);
  const error = importChoiceError(choice, text);
  const reason =
    item.reason === "progress"
      ? text.reason.progress(item.requirementKey ?? "")
      : item.reason === "too_long_requirement"
        ? text.reason.too_long_requirement(item.requirementKey ?? "", PROJECT_MEMORY_LIMITS.content)
        : item.reason === "too_long"
          ? text.reason.too_long(PROJECT_MEMORY_LIMITS.content)
          : text.reason[item.reason];
  return (
    <li className="flex flex-col gap-1 border-b border-border px-3 py-2.5 last:border-b-0" data-testid="memory-import-item" data-file={item.file} data-destination={choice.destination}>
      {/* 手机上去向选择独占一行全宽，名字、类型、字数在上一行（手机端对等修复 F6）。 */}
      <div className="flex items-center gap-2 max-md:flex-wrap" data-testid="memory-import-item-head">
        <span className="min-w-0 flex-1 truncate text-small font-medium" title={item.file}>
          {item.name}
        </span>
        <Badge variant="neutral">{t.projectMemory.types[item.type]}</Badge>
        <span className="shrink-0 text-caption text-subtle-foreground">{text.chars(item.chars)}</span>
        <SegmentedControl
          aria-label={text.destination.label(item.name)}
          size="sm"
          value={choice.destination}
          onValueChange={(destination) => onChange({ destination })}
          options={(["memory", "notes", "skip"] as const).map((destination) => ({ value: destination, label: text.destination[destination], disabled: !allowed[destination] }))}
          className="shrink-0 max-md:w-full max-md:basis-full"
          data-testid="memory-import-destination"
        />
      </div>
      {item.description === "" ? null : (
        <p className="m-0 truncate text-caption text-muted-foreground" title={item.description}>
          {item.description}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-subtle-foreground">
        {choice.destination === "skip" ? null : (
          <Input
            value={choice.requirementKey}
            placeholder={text.requirementPlaceholder}
            aria-label={text.requirement(item.name)}
            aria-invalid={error !== null}
            onChange={(event) => onChange({ requirementKey: event.target.value })}
            className="h-6 w-24 px-2 text-caption"
            data-testid="memory-import-requirement"
          />
        )}
        {error !== null ? (
          <span className="text-danger" data-testid="memory-import-error">
            {error}
          </span>
        ) : choice.destination === "memory" && item.duplicateOf !== null ? (
          <span className="text-warning" data-testid="memory-import-duplicate">
            {text.duplicate(item.duplicateOf)}
          </span>
        ) : choice.destination === "memory" && item.existing ? (
          <span className={item.existingDiffers ? "text-warning" : undefined} data-testid="memory-import-existing">
            {item.existingDiffers ? text.existing : text.existingSame}
          </span>
        ) : choice.destination === "notes" && item.alreadyInNotes && choice.requirementKey.trim().toUpperCase() === item.requirementKey ? (
          <span data-testid="memory-import-already">{text.alreadyInNotes}</span>
        ) : (
          <span>{reason}</span>
        )}
      </div>
    </li>
  );
}

/** 结果页最多列几个笔记文件。 */
const NOTE_FILES_SHOWN = 6;

/** 导入之后：各种结果各几条、笔记写到了哪些文件；没成的逐条给文件名与原因。 */
function ImportOutcome({ outcome, directory, onClose }: { outcome: MemoryImportResponse; directory: string | null; onClose(): void }) {
  const t = useT();
  const text = t.projectMemory.import.done;
  const summary = importSummaryOf(outcome.results);
  const memory = summary.created + summary.updated + summary.unchanged;
  const notes = summary.appended + summary.already;
  const imported = hasImportedIntoSuDuo(outcome.results);
  // 笔记写到了哪些文件（相对项目目录）：人要知道东西去了哪。
  // 成了、但有话要告诉人的（追加的那一刻笔记刚被别处改过）。
  const notices = outcome.results.filter((result) => result.outcome !== "failed" && result.reason !== null);
  const noteFiles = [...new Set(outcome.results.flatMap((result) => (result.destination === "notes" && result.outcome !== "failed" && result.target !== null ? [result.target] : [])))];

  const copy = (value: string) => {
    const clipboard = navigator.clipboard;
    if (clipboard === undefined) {
      showMessage(text.sourceNote.copyFailed, "warning");
      return;
    }
    void clipboard
      .writeText(value)
      .then(() => showMessage(text.sourceNote.copied, "success"))
      .catch(() => showMessage(text.sourceNote.copyFailed, "warning"));
  };

  return (
    <div className="flex flex-col gap-3" data-testid="memory-import-outcome">
      <div className="flex flex-col gap-1 text-small">
        {memory > 0 ? <p className="m-0">{text.memory(summary.created, summary.updated, summary.unchanged)}</p> : null}
        {notes > 0 ? <p className="m-0">{text.notes(summary.appended, summary.already)}</p> : null}
        {noteFiles.length === 0 ? null : (
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0" data-testid="memory-import-note-files">
            {noteFiles.slice(0, NOTE_FILES_SHOWN).map((path) => (
              <li key={path} className="font-mono text-caption break-all text-subtle-foreground">
                {path}
              </li>
            ))}
            {noteFiles.length > NOTE_FILES_SHOWN ? <li className="text-caption text-subtle-foreground">{text.moreFiles(noteFiles.length - NOTE_FILES_SHOWN)}</li> : null}
          </ul>
        )}
        {!imported ? <p className="m-0 text-muted-foreground">{text.nothing}</p> : null}
      </div>
      {notices.length === 0 ? null : (
        <ul className="m-0 flex max-h-32 list-none flex-col gap-0.5 overflow-y-auto p-0" data-testid="memory-import-notices">
          {notices.map((result) => (
            <li key={result.file} className="text-caption break-all text-warning">
              {text.failedItem(result.file, result.reason ?? "")}
            </li>
          ))}
        </ul>
      )}
      {summary.failed.length === 0 ? null : (
        <div className="flex flex-col gap-1" data-testid="memory-import-failed">
          <p className="m-0 text-small text-danger">{text.failed(summary.failed.length)}</p>
          <ul className="m-0 flex max-h-48 list-none flex-col gap-0.5 overflow-y-auto p-0">
            {summary.failed.map((result) => (
              <li key={result.file} className="text-caption break-all text-muted-foreground">
                {text.failedItem(result.file, result.reason ?? "")}
              </li>
            ))}
          </ul>
        </div>
      )}
      {imported ? (
        <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/30 px-3 py-2.5" data-testid="memory-import-source-note">
          <p className="m-0 text-small text-foreground">{text.sourceNote.stillThere}</p>
          {directory === null ? null : (
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1 font-mono text-caption break-all text-subtle-foreground">{text.sourceNote.sourceFolder(directory)}</span>
              <Button type="button" size="sm" variant="secondary" onClick={() => copy(directory)} data-testid="memory-import-copy-path">
                <CopyIcon />
                {text.sourceNote.copyPath}
              </Button>
            </div>
          )}
          <p className="m-0 text-caption text-muted-foreground">{text.sourceNote.guide}</p>
          <div className="flex items-start gap-2 rounded-md border border-border bg-background px-2.5 py-2">
            <p className="m-0 min-w-0 flex-1 select-text text-caption text-foreground">{text.sourceNote.prompt}</p>
            <Button type="button" size="sm" variant="secondary" className="shrink-0" onClick={() => copy(text.sourceNote.prompt)} data-testid="memory-import-copy-prompt">
              <CopyIcon />
              {text.sourceNote.copyPrompt}
            </Button>
          </div>
        </div>
      ) : null}
      <div className="flex items-center">
        <span className="flex-1" />
        <Button type="button" onClick={onClose} data-testid="memory-import-close">
          {text.close}
        </Button>
      </div>
    </div>
  );
}
