import {
  isAlwaysAskToolName,
  isSuDuoLarkRecordWriteToolName,
  LARK_CHANGE_PREVIEW_TEXT_MAX,
  LARK_COMMENT_PREVIEW_TEXT_MAX,
  REQUIREMENT_CREATE_PREVIEW_SUMMARY_MAX,
  toolCallConfirmationOf,
  type ApprovalDecision,
  type ApprovalDto,
  type ApprovalKind,
  type JsonValue,
  type LarkChangePreviewDto,
  type LarkCommentPreviewDto,
  type RequirementCreatePreviewDto,
  type RuntimeApprovalMode,
  type SuDuoToolConfirmationDto,
  type ToolCallConfirmationDto,
} from "@suduo/client-contracts";
import { formatRequirementNumber } from "@suduo/cloud-contracts";
import {
  AlertTriangleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FileDiffIcon,
  HandIcon,
  InfoIcon,
  MessageSquareIcon,
  MoreHorizontalIcon,
  SendIcon,
  Trash2Icon,
  WrenchIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { FileChangeEntry } from "../../event-projection/timeline.js";
import { ConfirmDialog } from "../../feedback/components/index.js";
import { Button } from "@/components/ui/button";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import { Kbd } from "@/components/ui/kbd";
import { cn } from "@/lib/utils";
import { useLayoutTier } from "../../ui/layout-tier.js";
import { useKeyboardOpen } from "../../ui/use-visual-viewport.js";
import { describePermissions } from "../../event-projection/shared.js";
import {
  duplicateNotice,
  suDuoToolConfirmationOf,
  suDuoToolConfirmationTitle,
  toolCallSubject,
} from "../../event-projection/suduo-tools.js";
import { useT } from "../../i18n/provider.js";
import { currentLocale } from "../../i18n/locale.js";
import { messagesFor, type Messages } from "../../i18n/messages/index.js";
import { formatRelativeTime } from "../../ui/format.js";
import { OpsToolCallCard } from "./OpsToolCallCard.js";

/**
 * 审批坞（需求 §4.5）：固定在输入框上方，一次处理一个，多个时显示 1/3。
 * ⏎ 批准、Esc 拒绝只在审批卡获焦（或页面上没有任何焦点）时生效（技术设计 §6.5）：
 * 焦点在任何按钮、链接、输入框上时按键交给那个元素，绝不会把「拒绝」上的回车当成批准。
 * 审批出现时若你没在打字，焦点移到审批卡上；更多里有「本会话都允许」「拒绝并中断」。
 *
 * SuDuo 写工具（发评论、发布确认版）的确认卡也在这里（需求 4.3）：逐字展示评论全文或待发布文件，
 * 按钮是「发出 / 不发」「发布 / 不发布」。它们对外且不能撤回（ADR-0004 红线），所以只能点按钮确认，
 * 回车不会替你发出；Esc 仍是「不发」。
 *
 * 工具调用前确认卡（能力层一期，ADR-0020）：三条通道（Codex / Claude / ACP）与工具服务兜底共用一种卡，写明哪家 Agent、
 * 调用什么、来源（SuDuo / 我的 MCP）、写操作与参数，按钮「拒绝 / 完全同意 / 同意」。同样只能点按钮确认，Esc 是拒绝。
 * Lark 写工具（需求看板接入 Lark X4）的卡按「字段 / 当前 / 写入后」与「以谁的 Lark 身份」显示，原始参数收起；
 * 删除卡用危险样式，只有「拒绝 / 删除这一行」（删除每次都问，「完全同意」不覆盖，K11）。
 * 运维工具（团队运维账号）的卡写明账号、环境、语句或命令（OpsToolCallCard）；生产环境的卡用危险样式，生产写没有「完全同意」。
 */
export type ApprovalDecisionInput = ApprovalDecision;

/** 卡上的一个选项：决策 + Agent 原生的选项 id（决定时带回去；没有选项的老卡为 undefined，按决策回）。 */
export interface ApprovalChoice {
  id: string | undefined;
  decision: ApprovalDecision;
  /** Agent 给这个选项起的名字（ACP 常有，如「按服务器始终允许」）；有就优先显示。 */
  label?: string;
}

/**
 * 审批卡的按钮来自卡上的选项（ADR-0014 中立字段：Codex 四种、Claude 视建议给不给「本会话同意」、ACP 是 Agent 自己的选项）。
 * 主按钮是同意，旁边是拒绝，其余收进更多。没有选项的老卡沿用原来的四种。
 */
export function approvalChoices(request: JsonValue): { accept: ApprovalChoice | null; decline: ApprovalChoice | null; more: ApprovalChoice[] } {
  const payload = request !== null && typeof request === "object" && !Array.isArray(request) ? request : {};
  const raw = Array.isArray(payload["options"]) ? payload["options"] : null;
  const options: ApprovalChoice[] =
    raw === null
      ? LEGACY_CHOICES
      : raw.flatMap((entry) =>
          entry !== null && typeof entry === "object" && !Array.isArray(entry) && typeof entry["id"] === "string" && isDecision(entry["decision"])
            ? [{ id: entry["id"], decision: entry["decision"], ...(typeof entry["label"] === "string" && entry["label"] !== "" ? { label: entry["label"] } : {}) }]
            : [],
        );
  const accept = options.find((option) => option.decision === "accept") ?? null;
  const decline = options.find((option) => option.decision === "decline") ?? null;
  return { accept, decline, more: options.filter((option) => option !== accept && option !== decline) };
}

const LEGACY_CHOICES: ApprovalChoice[] = [
  { id: undefined, decision: "accept" },
  { id: undefined, decision: "acceptForSession" },
  { id: undefined, decision: "decline" },
  { id: undefined, decision: "cancel" },
];

const DECISIONS: readonly ApprovalDecision[] = ["accept", "acceptForSession", "acceptAlways", "decline", "declineAlways", "cancel"];

// 卡片按审批 id 重建，下一项从顶部开始读。同一项执行中刷新时保留滚动位置。
const DOCK_CARD = "group/dock min-h-28 overflow-y-auto";

function isDecision(value: unknown): value is ApprovalDecision {
  return typeof value === "string" && (DECISIONS as readonly string[]).includes(value);
}

export function ApprovalDock({
  approvals,
  onDecide,
  changesFor,
  onViewPatch,
  displayPath = (path) => path,
  agentName = null,
  sessionApprovalMode,
}: {
  approvals: ApprovalDto[];
  /** 这个会话的 Agent 的名字（标题写「Claude Code 想运行命令」）；委派来的审批用来源里的名字。 */
  agentName?: string | null;
  /** 当前会话权限档位：完全访问档下的审批在手机档按危险操作处理并二次确认（技术设计 §三）。 */
  sessionApprovalMode?: RuntimeApprovalMode;
  onDecide(approval: ApprovalDto, decision: ApprovalDecisionInput, optionId?: string): Promise<void>;
  /** 文件改动审批要改的文件（从同一 item 的改动卡取；v2 审批请求本身不带文件列表）。 */
  changesFor?(approval: ApprovalDto): FileChangeEntry[];
  /** 在检查面板查看还没写入的改动。 */
  onViewPatch?(change: FileChangeEntry): void;
  displayPath?(path: string): string;
}) {
  const t = useT();
  const text = t.conversation.approval;
  const mobileText = t.conversation.mobile.approval;
  const phone = useLayoutTier() === "phone";
  const keyboardOpen = useKeyboardOpen();
  const ordered = [...approvals].sort((left, right) => left.requestedAt - right.requestedAt);
  const current = ordered[0];
  const [deciding, setDeciding] = useState<ApprovalDecisionInput | null>(null);
  const [expandedWhileKeyboard, setExpandedWhileKeyboard] = useState(false);
  const [subjectExpanded, setSubjectExpanded] = useState(false);
  const [dangerConfirm, setDangerConfirm] = useState<{
    title: string;
    decision: ApprovalDecisionInput;
    optionId?: string;
  } | null>(null);
  const dockRef = useRef<HTMLElement>(null);

  const decide = (decision: ApprovalDecisionInput, optionId?: string) => {
    // 已经在执行的卡（刷新后看到 deciding）不再接受决定，键盘也一样。
    if (current === undefined || deciding !== null || current.status === "deciding") return;
    setDeciding(decision);
    void (optionId === undefined ? onDecide(current, decision) : onDecide(current, decision, optionId)).finally(() => setDeciding(null));
  };
  const decideRef = useRef(decide);
  decideRef.current = decide;
  const currentId = current?.id ?? null;

  useEffect(() => {
    setSubjectExpanded(false);
    setDangerConfirm(null);
  }, [currentId]);

  useEffect(() => {
    if (!keyboardOpen) setExpandedWhileKeyboard(false);
  }, [keyboardOpen]);

  // 新审批出现时，若焦点不在输入类元素上，把焦点移到审批卡（打字时不抢焦点）。
  useEffect(() => {
    if (currentId === null) return;
    const active = document.activeElement;
    const typing =
      active instanceof HTMLElement && (active.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName));
    if (!typing) dockRef.current?.focus({ preventScroll: true });
  }, [currentId]);

  useEffect(() => {
    if (current === undefined) return undefined;
    const externalWrite = suDuoToolConfirmationOf(current.request) !== null || toolCallConfirmationOf(current.request) !== null;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.isComposing) return;
      if (event.key !== "Enter" && event.key !== "Escape") return;
      const target = event.target;
      const onDock = target === dockRef.current;
      const onNothing = target === document.body || target === document.documentElement;
      if (!onDock && !onNothing) return;
      if (document.querySelector('[role="dialog"][data-state="open"], [role="menu"]') !== null) return;
      const choices = approvalChoices(current.request);
      if (event.key === "Enter") {
        if (externalWrite || choices.accept === null) return;
        event.preventDefault();
        decideRef.current("accept", choices.accept.id);
      } else if (event.key === "Escape") {
        if (choices.decline === null && !externalWrite) return;
        event.preventDefault();
        decideRef.current("decline", choices.decline?.id);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [current]);

  if (current === undefined) return null;

  // 手机档键盘弹起时缩成一行「⚠ 有 N 个待批准，点开处理」；点击收起键盘回到完整卡片（技术设计 §三、原型 11）。
  if (phone && keyboardOpen && !expandedWhileKeyboard) {
    return (
      <button
        type="button"
        data-testid="approval-collapsed-bar"
        onClick={() => {
          const active = document.activeElement;
          if (active instanceof HTMLElement) active.blur();
          setExpandedWhileKeyboard(true);
        }}
        className="mb-2 flex min-h-11 w-full items-center gap-2 rounded-lg border border-warning/50 bg-warning-soft px-3 text-left text-small font-medium text-warning outline-none active:opacity-90 focus-visible:ring-2 focus-visible:ring-ring"
      >
        <AlertTriangleIcon className="size-4 shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{mobileText.collapsedBanner(ordered.length)}</span>
        <ChevronRightIcon className="size-4 shrink-0" aria-hidden="true" />
      </button>
    );
  }

  const dangerDialog = (
    <ConfirmDialog
      open={dangerConfirm !== null}
      onOpenChange={(open) => {
        if (!open) setDangerConfirm(null);
      }}
      title={mobileText.dangerConfirmTitle}
      description={dangerConfirm === null ? "" : mobileText.dangerConfirmDescription(dangerConfirm.title)}
      confirmLabel={mobileText.dangerConfirmAction}
      onConfirm={() => {
        if (dangerConfirm === null) return;
        const target = dangerConfirm;
        setDangerConfirm(null);
        decide(target.decision, target.optionId);
      }}
    />
  );

  const toolConfirmation = suDuoToolConfirmationOf(current.request);
  if (toolConfirmation !== null) {
    const dangerous = phone && sessionApprovalMode === "full";
    const title = suDuoToolConfirmationTitle(toolConfirmation, t);
    return (
      <>
        <section
          key={current.id}
          ref={dockRef}
          tabIndex={-1}
          className={cn(
            DOCK_CARD,
            "mx-auto mb-2 w-full max-w-[760px] rounded-lg border bg-card shadow-2 outline-none focus-visible:ring-2 focus-visible:ring-ring",
            dangerous ? "border-danger/60" : "border-warning/40",
            phone && "rounded-xl",
          )}
          aria-label={text.label}
          data-testid="approval-card"
          data-status={current.status === "deciding" ? "deciding" : "pending"}
          data-variant="suduo-tool"
          data-tool={toolConfirmation.tool}
          data-dangerous={dangerous ? "true" : undefined}
        >
          {current.origin === undefined ? null : (
            <div className="flex px-3.5 pt-3">
              <OriginBadge origin={current.origin} />
            </div>
          )}
          <ToolConfirmationCard
            executing={current.status === "deciding"}
            confirmation={toolConfirmation}
            position={ordered.length > 1 ? ordered.length : null}
            deciding={deciding}
            phone={phone}
            dangerous={dangerous}
            onDecide={(decision) => {
              if (dangerous && (decision === "accept" || decision === "acceptForSession" || decision === "acceptAlways")) {
                setDangerConfirm({ title, decision });
                return;
              }
              decide(decision);
            }}
          />
        </section>
        {dangerDialog}
      </>
    );
  }
  const toolCall = toolCallConfirmationOf(current.request);
  if (toolCall !== null) {
    const larkChange = larkChangeOf(toolCall);
    const requirementCreate = requirementCreateOf(toolCall);
    const larkComment = larkCommentOf(toolCall);
    // 运维工具（团队运维账号 4.4）：卡上带了账号与语句时用专门的卡；补充取不到时退回通用卡（选项是保守的「同意 / 拒绝」）。
    const ops = toolCall.ops ?? null;
    // 危险样式与删除提示按工具名定（不看有没有预览）：出卡前的补充失败时删除卡照样是删除卡。
    const deleting = toolCall.source.kind === "suduo" && isAlwaysAskToolName(`suduo_${toolCall.tool}`);
    // 手机档危险操作（完全访问、运维、生产、删除）：批准按钮用危险样式并二次确认（技术设计 §三）。
    const mobileDangerous = phone && (deleting || ops !== null || sessionApprovalMode === "full");
    // 卡上声明的选项：删除 Lark 的行没有「完全同意」（K11）；运维卡只有本机服务说提供时才有（非生产写，K17）。
    const allowForSession =
      !deleting && (ops === null || ops.fullConsentOffered) && approvalChoices(current.request).more.some((choice) => choice.decision === "acceptForSession");
    const toolTitle =
      ops !== null
        ? `${ops.account.name} · ${ops.tool}`
        : text.toolCall.title(current.origin?.agentName ?? toolCall.agentName ?? agentName, toolCallSubject(toolCall, t));
    const cardProps = {
      card: toolCall,
      agentName: current.origin?.agentName ?? toolCall.agentName ?? agentName,
      executing: current.status === "deciding",
      position: ordered.length > 1 ? ordered.length : null,
      deciding,
      allowForSession,
      phone,
      dangerous: mobileDangerous,
      onDecide: (decision: "accept" | "acceptForSession" | "decline") => {
        if (mobileDangerous && (decision === "accept" || decision === "acceptForSession")) {
          setDangerConfirm({ title: toolTitle, decision, optionId: decision });
          return;
        }
        decide(decision, decision);
      },
    };
    return (
      <>
        <section
          key={current.id}
          ref={dockRef}
          tabIndex={-1}
          className={cn(
            DOCK_CARD,
            "mx-auto mb-2 w-full max-w-[760px] rounded-lg border bg-card shadow-2 outline-none",
            !phone && "focus-visible:ring-2 focus-visible:ring-ring",
            deleting || ops?.account.environment === "prod" || mobileDangerous ? "border-danger/50" : "border-warning/40",
            phone && "rounded-xl",
          )}
          aria-label={text.label}
          data-testid="approval-card"
          data-status={current.status === "deciding" ? "deciding" : "pending"}
          data-variant={
            ops !== null
              ? "ops"
              : requirementCreate !== null
                ? "requirement-create"
                : larkComment !== null
                  ? "lark-comment"
                  : larkChange === null
                    ? "tool-call"
                    : `lark-${larkChange.change.operation}`
          }
          data-card-kind={ops?.cardKind}
          data-tool={toolCall.tool}
          data-dangerous={mobileDangerous ? "true" : undefined}
        >
          {current.origin === undefined ? null : (
            <div className="flex px-3.5 pt-3">
              <OriginBadge origin={current.origin} />
            </div>
          )}
          {ops !== null ? (
            <OpsToolCallCard {...cardProps} ops={ops} />
          ) : requirementCreate !== null ? (
            <RequirementCreateCard {...cardProps} preview={requirementCreate.preview} previewMissing={requirementCreate.missing} />
          ) : larkComment !== null ? (
            <LarkCommentCard {...cardProps} preview={larkComment.preview} previewMissing={larkComment.missing} />
          ) : larkChange === null ? (
            <ToolCallCard {...cardProps} />
          ) : (
            <LarkChangeCard {...cardProps} change={larkChange.change} previewMissing={larkChange.missing} deleting={deleting} />
          )}
        </section>
        {dangerDialog}
      </>
    );
  }
  const subject = current.kind === "file-change" ? "" : approvalSubject(current.request, t);
  const reason = approvalReason(current.request);
  const cwd = approvalCwd(current.request);
  const pending = current.kind === "file-change" ? (changesFor?.(current) ?? []) : [];
  const legacyFiles = current.kind === "file-change" && pending.length === 0 ? approvalFiles(current.request) : [];
  const busy = deciding !== null;
  const choices = approvalChoices(current.request);
  const questionTitle =
    current.kind === "file-change" && pending.length > 0
      ? text.editFiles(pending.length, current.origin?.agentName ?? agentName)
      : approvalQuestion(current.kind, current.request, t, current.origin?.agentName ?? agentName);
  // 手机档危险操作（完全访问、权限变更）：批准用危险样式并二次确认（技术设计 §三）。
  const mobileDangerous = phone && (sessionApprovalMode === "full" || current.kind === "permissions");
  const isLongSubject = subject.split("\n").length > 3 || subject.length > 160;
  const requestDecision = (decision: ApprovalDecisionInput, optionId?: string) => {
    if (mobileDangerous && (decision === "accept" || decision === "acceptForSession" || decision === "acceptAlways")) {
      setDangerConfirm({ title: subject !== "" ? `${questionTitle} · ${subject.slice(0, 80)}` : questionTitle, decision, ...(optionId === undefined ? {} : { optionId }) });
      return;
    }
    decide(decision, optionId);
  };

  if (phone) {
    return (
      <>
        <section
          key={current.id}
          ref={dockRef}
          tabIndex={-1}
          className={cn(
            DOCK_CARD,
            "mb-2 w-full rounded-xl border bg-card shadow-2 outline-none",
            mobileDangerous ? "border-danger/60" : "border-warning/50",
          )}
          aria-label={text.label}
          data-testid="approval-card"
          data-status="pending"
          data-dangerous={mobileDangerous ? "true" : undefined}
        >
          <header className="flex items-center gap-2 px-3.5 pt-3 text-body">
            <AlertTriangleIcon className={cn("size-4.5 shrink-0", mobileDangerous ? "text-danger" : "text-warning")} aria-hidden="true" />
            <span className="min-w-0 flex-1 font-semibold text-foreground">{questionTitle}</span>
            {ordered.length > 1 ? (
              <span
                className="shrink-0 rounded-xs bg-warning-soft px-1.5 py-0.5 text-caption font-medium text-warning"
                aria-label={text.position(ordered.length)}
                data-testid="approval-position"
              >
                1/{ordered.length}
              </span>
            ) : null}
            {choices.more.length === 0 ? null : (
              <AdaptiveMenu modal={false}>
                <AdaptiveMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label={text.moreOptions}
                    disabled={busy}
                    data-testid="approval-more"
                    className="-mr-2 inline-flex size-11 shrink-0 items-center justify-center rounded-sm text-muted-foreground outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-45"
                  >
                    <MoreHorizontalIcon className="size-5" aria-hidden="true" />
                  </button>
                </AdaptiveMenuTrigger>
                <AdaptiveMenuContent align="end" title={questionTitle}>
                  {choices.more.map((choice) => {
                    const fallback = choiceLabel(choice.decision, t);
                    const label = { title: choice.label ?? fallback.title, description: fallback.description };
                    return (
                      <AdaptiveMenuItem
                        key={choice.id ?? choice.decision}
                        data-testid={CHOICE_TEST_ID[choice.decision]}
                        {...(choice.decision === "cancel" || choice.decision === "declineAlways" ? { variant: "danger" as const } : {})}
                        onSelect={() => requestDecision(choice.decision, choice.id)}
                      >
                        <span className="flex flex-col">
                          <span>{label.title}</span>
                          {label.description === "" ? null : (
                            <span className="text-caption text-subtle-foreground">{label.description}</span>
                          )}
                        </span>
                      </AdaptiveMenuItem>
                    );
                  })}
                </AdaptiveMenuContent>
              </AdaptiveMenu>
            )}
          </header>
          <div className="flex flex-col gap-2 px-3.5 pt-2">
            {current.origin === undefined ? null : <OriginBadge origin={current.origin} />}
            {subject === "" ? null : (
              <div className="flex flex-col gap-1">
                <pre
                  className={cn(
                    "m-0 overflow-x-auto rounded-md border border-border bg-code-bg px-3 py-2 font-mono text-caption text-foreground",
                    isLongSubject && !subjectExpanded ? "max-h-20 overflow-hidden whitespace-pre-wrap" : "max-h-48 overflow-y-auto whitespace-pre-wrap",
                  )}
                >
                  {current.kind === "command" ? `$ ${subject}` : subject}
                </pre>
                {isLongSubject ? (
                  <button
                    type="button"
                    data-testid="approval-expand-toggle"
                    onClick={() => setSubjectExpanded((value) => !value)}
                    className="self-start rounded-xs px-1 py-0.5 text-caption font-medium text-primary-text"
                  >
                    {subjectExpanded ? mobileText.collapse : mobileText.expand}
                  </button>
                ) : null}
              </div>
            )}
            {reason === null ? null : <p className="m-0 text-small text-muted-foreground">{reason}</p>}
            {cwd === null ? null : <p className="m-0 truncate font-mono text-caption text-subtle-foreground">{text.cwd(cwd)}</p>}
            {pending.length > 0 ? (
              <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {pending.map((change) => (
                  <li key={change.path}>
                    <button
                      type="button"
                      className="flex min-h-11 w-full items-center gap-2 rounded-md border border-border bg-muted/40 px-2.5 text-left text-small outline-none active:bg-muted"
                      disabled={onViewPatch === undefined}
                      onClick={() => onViewPatch?.(change)}
                      title={text.viewPatch(displayPath(change.path))}
                    >
                      <FileDiffIcon className="size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate text-left font-mono text-caption text-foreground" dir="rtl">
                        <bdi>{displayPath(change.path)}</bdi>
                      </span>
                      <span className="shrink-0 font-mono text-caption">
                        <span className="text-diff-add-fg">+{change.additions}</span> <span className="text-diff-del-fg">−{change.deletions}</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
            {legacyFiles.length > 0 ? (
              <pre className="m-0 max-h-32 overflow-auto rounded-md bg-code-bg px-3 py-2 font-mono text-caption whitespace-pre-wrap text-foreground">
                {legacyFiles.map(displayPath).join("\n")}
              </pre>
            ) : null}
          </div>
          <footer className="flex items-center gap-2.5 px-3.5 py-3">
            {choices.decline === null ? null : (
              <Button
                variant="secondary"
                size="md"
                className="h-11 flex-1 text-body font-medium"
                loading={deciding === "decline"}
                disabled={busy}
                data-testid="approval-decline"
                onClick={() => decide("decline", choices.decline?.id)}
              >
                {text.decline}
              </Button>
            )}
            {choices.accept === null ? null : (
              <Button
                variant={mobileDangerous ? "danger" : "primary"}
                size="md"
                className="h-11 flex-1 text-body font-medium"
                loading={deciding === "accept" || deciding === "acceptForSession" || deciding === "acceptAlways"}
                disabled={busy}
                data-testid="approval-accept"
                onClick={() => requestDecision("accept", choices.accept?.id)}
              >
                {text.approve}
              </Button>
            )}
          </footer>
        </section>
        {dangerDialog}
      </>
    );
  }

  return (
    <section
      key={current.id}
      ref={dockRef}
      tabIndex={-1}
      className={cn(DOCK_CARD, "mx-auto mb-2 w-full max-w-[760px] rounded-lg border border-warning/40 bg-card shadow-2 outline-none focus-visible:ring-2 focus-visible:ring-ring")}
      aria-label={text.label}
      data-testid="approval-card"
      data-status="pending"
    >
      <header className="flex items-center gap-2 px-3.5 pt-3 text-small">
        <HandIcon className="size-4 text-warning" aria-hidden="true" />
        <span className="font-medium text-foreground">{questionTitle}</span>
        {current.origin === undefined ? null : <OriginBadge origin={current.origin} />}
        {ordered.length > 1 ? (
          <span className="ml-auto text-caption text-subtle-foreground" aria-label={text.position(ordered.length)}>
            1/{ordered.length}
          </span>
        ) : null}
      </header>
      <div className="flex flex-col gap-1.5 px-3.5 pt-2">
        {subject === "" ? null : (
          <pre className="m-0 max-h-32 overflow-auto rounded-sm bg-code-bg px-2.5 py-2 font-mono text-caption whitespace-pre-wrap text-foreground">
            {subject}
          </pre>
        )}
        {reason === null ? null : <p className="m-0 text-small text-muted-foreground">{reason}</p>}
        {cwd === null ? null : <p className="m-0 truncate font-mono text-caption text-subtle-foreground">{text.cwd(cwd)}</p>}
        {pending.length > 0 ? (
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
            {pending.map((change) => (
              <li key={change.path}>
                <button
                  type="button"
                  className="flex h-7 w-full items-center gap-2 rounded-sm px-1.5 text-left text-small outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring disabled:hover:bg-transparent"
                  disabled={onViewPatch === undefined}
                  onClick={() => onViewPatch?.(change)}
                  title={text.viewPatch(displayPath(change.path))}
                >
                  <FileDiffIcon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate text-left font-mono text-caption text-foreground" dir="rtl">
                    <bdi>{displayPath(change.path)}</bdi>
                  </span>
                  <span className="shrink-0 font-mono text-caption">
                    <span className="text-diff-add-fg">+{change.additions}</span> <span className="text-diff-del-fg">−{change.deletions}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {legacyFiles.length > 0 ? (
          <pre className="m-0 max-h-32 overflow-auto rounded-sm bg-code-bg px-2.5 py-2 font-mono text-caption whitespace-pre-wrap text-foreground">
            {legacyFiles.map(displayPath).join("\n")}
          </pre>
        ) : null}
      </div>
      <footer className="flex items-center gap-2 px-3.5 py-3">
        {choices.accept === null || choices.decline === null ? null : (
          <span className="invisible text-caption text-subtle-foreground group-focus/dock:visible" aria-hidden="true">
            {text.keyHint({ approve: <Kbd key="approve">⏎</Kbd>, decline: <Kbd key="decline">Esc</Kbd> })}
          </span>
        )}
        <div className="flex-1" />
        {choices.decline === null ? null : (
          <Button variant="secondary" size="sm" loading={deciding === "decline"} disabled={busy} data-testid="approval-decline" onClick={() => decide("decline", choices.decline?.id)}>
            {text.decline}
          </Button>
        )}
        <div className="flex">
          {choices.accept === null ? null : (
            <Button
              variant="primary"
              size="sm"
              className={choices.more.length === 0 ? undefined : "rounded-r-none"}
              loading={deciding === "accept" || deciding === "acceptForSession" || deciding === "acceptAlways"}
              disabled={busy}
              data-testid="approval-accept"
              onClick={() => decide("accept", choices.accept?.id)}
            >
              {text.approve}
            </Button>
          )}
          {choices.more.length === 0 ? null : (
            <AdaptiveMenu modal={false}>
              <AdaptiveMenuTrigger asChild>
                <Button
                  variant="primary"
                  size="sm"
                  className={choices.accept === null ? "px-1.5" : "rounded-l-none border-l border-primary-foreground/25 px-1.5"}
                  aria-label={text.moreOptions}
                  disabled={busy}
                  data-testid="approval-more"
                >
                  <ChevronDownIcon />
                </Button>
              </AdaptiveMenuTrigger>
              <AdaptiveMenuContent align="end" className="w-64">
                {choices.more.map((choice) => {
                  const fallback = choiceLabel(choice.decision, t);
                  const label = { title: choice.label ?? fallback.title, description: fallback.description };
                  return (
                    <AdaptiveMenuItem
                      key={choice.id ?? choice.decision}
                      data-testid={CHOICE_TEST_ID[choice.decision]}
                      {...(choice.decision === "cancel" || choice.decision === "declineAlways" ? { variant: "danger" as const } : {})}
                      onSelect={() => decide(choice.decision, choice.id)}
                    >
                      <span className="flex flex-col">
                        <span>{label.title}</span>
                        <span className="text-caption text-subtle-foreground">{label.description}</span>
                      </span>
                    </AdaptiveMenuItem>
                  );
                })}
              </AdaptiveMenuContent>
            </AdaptiveMenu>
          )}
        </div>
      </footer>
    </section>
  );
}

/**
 * SuDuo 写工具的确认卡：标题说清发到哪条需求，正文逐字展示要发出去的东西，底部说清后果。
 * 加载 / 失败反馈与普通审批一致（按钮转圈；失败由会话页的 onDecide 报错）。
 */
function ToolConfirmationCard({
  confirmation,
  executing,
  position,
  deciding,
  phone = false,
  dangerous = false,
  onDecide,
}: {
  confirmation: SuDuoToolConfirmationDto;
  /** 已经点了「发出」、本机服务正在执行（刷新页面后看到的就是这个状态）。 */
  executing: boolean;
  /** 多个待确认时显示「1/N」。 */
  position: number | null;
  deciding: ApprovalDecisionInput | null;
  phone?: boolean;
  dangerous?: boolean;
  onDecide(decision: ApprovalDecisionInput): void;
}) {
  const t = useT();
  const text = t.conversation.approval;
  const tool = text.tool;
  const duplicate = duplicateNotice(confirmation, t);
  // 卡片刚出现的一小会儿按钮不可点：前一张卡上的双击不会落到这张不可撤回的卡上。
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setArmed(true), TOOL_CARD_ARM_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, []);
  const busy = deciding !== null || executing || !armed;
  return (
    <>
      <header className="flex items-center gap-2 px-3.5 pt-3 text-small">
        <SendIcon className="size-4 shrink-0 text-warning" aria-hidden="true" />
        <span className="min-w-0 font-medium text-foreground" data-testid="tool-confirm-title">{suDuoToolConfirmationTitle(confirmation, t)}</span>
        {position === null ? null : (
          <span className="ml-auto shrink-0 text-caption text-subtle-foreground" aria-label={text.position(position)}>
            1/{position}
          </span>
        )}
      </header>
      <div className="flex flex-col gap-1.5 px-3.5 pt-2">
        <div
          className="max-h-60 overflow-auto rounded-sm bg-code-bg px-2.5 py-2 text-small break-words whitespace-pre-wrap text-foreground"
          data-testid="tool-confirm-comment"
        >
          {confirmation.comment?.body ?? ""}
        </div>
        {duplicate === null ? null : (
          <p className="m-0 flex items-center gap-1.5 text-small text-foreground" role="note" data-testid="tool-confirm-duplicate">
            <InfoIcon className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
            {duplicate}
          </p>
        )}
      </div>
      <footer className={cn("flex items-center gap-2 px-3.5 py-3", phone && "flex-wrap")}>
        <span className={cn("min-w-0 flex-1 text-caption text-subtle-foreground", phone && "basis-full")}>
          {executing ? tool.sending : tool.sendWarning}
          {phone ? null : (
            <span className="invisible group-focus/dock:visible" aria-hidden="true">
              {" "}· <Kbd>Esc</Kbd> {tool.dontSend}
            </span>
          )}
        </span>
        <Button variant="secondary" size={phone ? "md" : "sm"} className={phone ? "h-11 flex-1" : undefined} loading={deciding === "decline"} disabled={busy} data-testid="approval-decline" onClick={() => onDecide("decline")}>
          {tool.dontSend}
        </Button>
        <Button variant={dangerous ? "danger" : "primary"} size={phone ? "md" : "sm"} className={phone ? "h-11 flex-1" : undefined} loading={deciding === "accept" || executing} disabled={busy} data-testid="approval-accept" onClick={() => onDecide("accept")}>
          {tool.send}
        </Button>
      </footer>
    </>
  );
}

/**
 * 工具调用前确认卡（能力层一期，ADR-0020）：标题「Claude Code 想调用 我的 MCP jira · create_issue」，写明写操作与来源、
 * 参数原样；「完全同意」= 本会话之后的写操作都不再询问（SuDuo 记住，不交给 Agent）。
 */
function ToolCallCard({
  card,
  agentName,
  executing,
  position,
  deciding,
  allowForSession = true,
  phone = false,
  dangerous = false,
  onDecide,
}: {
  card: ToolCallConfirmationDto;
  agentName: string | null;
  executing: boolean;
  position: number | null;
  deciding: ApprovalDecisionInput | null;
  /** 卡上有没有「完全同意」（删除 Lark 的行没有，K11）。 */
  allowForSession?: boolean;
  phone?: boolean;
  dangerous?: boolean;
  onDecide(decision: "accept" | "acceptForSession" | "decline"): void;
}) {
  const t = useT();
  const text = t.conversation.approval.toolCall;
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setArmed(true), TOOL_CARD_ARM_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, []);
  const busy = deciding !== null || executing || !armed;
  const params = toolCallParams(card.arguments);
  const duplicate = card.comment === undefined ? null : duplicateNotice(card.comment, t);
  return (
    <>
      <header className="flex items-center gap-2 px-3.5 pt-3 text-small">
        <WrenchIcon className="size-4 shrink-0 text-warning" aria-hidden="true" />
        <span className="min-w-0 font-medium break-words text-foreground" data-testid="tool-call-title">
          {text.title(agentName, toolCallSubject(card, t))}
        </span>
        {position === null ? null : (
          <span className="ml-auto shrink-0 text-caption text-subtle-foreground" aria-label={t.conversation.approval.position(position)}>
            1/{position}
          </span>
        )}
      </header>
      <div className="flex flex-col gap-1.5 px-3.5 pt-2">
        <p className="m-0 text-small text-muted-foreground" data-testid="tool-call-meta">
          <span className="font-medium text-warning">{text.risk}</span>
          {" · "}
          {card.source.kind === "capability" ? text.sourceCapability(card.source.name) : text.sourceSuDuo}
        </p>
        <pre
          className="m-0 max-h-48 overflow-auto rounded-sm bg-code-bg px-2.5 py-2 font-mono text-caption break-words whitespace-pre-wrap text-foreground"
          data-testid="tool-call-params"
        >
          {params === "" ? text.noParams : params}
        </pre>
        {duplicate === null ? null : (
          <p className="m-0 flex items-center gap-1.5 text-small text-foreground" role="note" data-testid="tool-call-duplicate">
            <InfoIcon className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
            {duplicate}
          </p>
        )}
        {card.channel === "fallback" ? (
          <p className="m-0 flex items-center gap-1.5 text-small text-foreground" role="note" data-testid="tool-call-fallback">
            <InfoIcon className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
            {text.fallback}
          </p>
        ) : null}
      </div>
      <footer className="flex flex-wrap items-center gap-2 px-3.5 py-3">
        <span className={cn("min-w-0 flex-1 basis-40 text-caption text-subtle-foreground", phone && "basis-full")}>
          {text.warning}
          {phone ? null : (
            <span className="invisible group-focus/dock:visible" aria-hidden="true">
              {" "}· <Kbd>Esc</Kbd> {text.decline}
            </span>
          )}
        </span>
        <Button variant="secondary" size={phone ? "md" : "sm"} className={phone ? "h-11 flex-1" : undefined} loading={deciding === "decline"} disabled={busy} data-testid="approval-decline" onClick={() => onDecide("decline")}>
          {text.decline}
        </Button>
        {allowForSession ? (
          <Button
            variant="secondary"
            size={phone ? "md" : "sm"}
            // 手机上做成拒绝 / 批准下面的一整行（对齐电脑的「完全同意」，手机端对等修复 F2）。
            className={phone ? "order-last h-11 basis-full" : undefined}
            loading={deciding === "acceptForSession"}
            disabled={busy}
            title={text.acceptForSessionHint}
            data-testid="approval-accept-session"
            onClick={() => onDecide("acceptForSession")}
          >
            {text.acceptForSession}
          </Button>
        ) : null}
        <Button variant={dangerous ? "danger" : "primary"} size={phone ? "md" : "sm"} className={phone ? "h-11 flex-1" : undefined} loading={deciding === "accept" || executing} disabled={busy} data-testid="approval-accept" onClick={() => onDecide("accept")}>
          {text.accept}
        </Button>
      </footer>
    </>
  );
}

/**
 * Lark 写工具的确认卡（需求看板接入 Lark X4；需求 11.3「会话确认卡（修改 / 删除）」；技术设计 K10、K11）：
 * 标题「Codex 想写入 Lark」，副行「注册流程简化（LK-12） · 以 小苏 的 Lark 身份写入」；改字段是「字段 / 当前 / 写入后」三列
 * （文字追加时写入后显示原内容加「+ 追加的那段」），新建只列字段与值；读不到当前值时写明。原始参数收在「原始参数」里。
 * 删除用危险样式，只说明「Lark 里删除后可能无法恢复。删除每次都要确认。」，按钮只有「拒绝 / 删除这一行」。
 */
function LarkChangeCard({
  card,
  change,
  previewMissing,
  deleting,
  agentName,
  executing,
  position,
  deciding,
  allowForSession,
  phone = false,
  dangerous = false,
  onDecide,
}: {
  card: ToolCallConfirmationDto;
  change: LarkChangePreviewDto;
  /** 卡上没带预览（出卡前的补充失败），change 是按原始参数拼的：不显示以谁的身份写。 */
  previewMissing: boolean;
  /** 删除卡（按工具名定，K11）：危险样式、删除提示、按钮「删除这一行」。 */
  deleting: boolean;
  agentName: string | null;
  executing: boolean;
  position: number | null;
  deciding: ApprovalDecisionInput | null;
  allowForSession: boolean;
  phone?: boolean;
  dangerous?: boolean;
  onDecide(decision: "accept" | "acceptForSession" | "decline"): void;
}) {
  const t = useT();
  const text = t.conversation.approval.toolCall;
  const lark = t.conversation.approval.lark;
  const [armed, setArmed] = useState(false);
  const [rawOpen, setRawOpen] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setArmed(true), TOOL_CARD_ARM_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, []);
  const busy = deciding !== null || executing || !armed;
  const creating = !deleting && change.operation === "create";
  const params = toolCallParams(card.arguments);
  const title = deleting ? lark.titleDelete(agentName) : creating ? lark.titleCreate(agentName) : lark.titleWrite(agentName);
  const recordTitle = larkRecordLabel(change, creating, lark);
  const identity = previewMissing
    ? null
    : change.identity === null
      ? lark.noIdentity
      : deleting
        ? lark.asDelete(change.identity.name)
        : lark.asWrite(change.identity.name);
  const Icon = deleting ? Trash2Icon : WrenchIcon;
  return (
    <>
      <header className="flex items-center gap-2 px-3.5 pt-3 text-small">
        <Icon className={cn("size-4 shrink-0", deleting ? "text-danger" : "text-warning")} aria-hidden="true" />
        <span className="min-w-0 font-medium break-words text-foreground" data-testid="tool-call-title">
          {title}
        </span>
        {position === null ? null : (
          <span className="ml-auto shrink-0 text-caption text-subtle-foreground" aria-label={t.conversation.approval.position(position)}>
            1/{position}
          </span>
        )}
      </header>
      <div className="flex flex-col gap-2 px-3.5 pt-1.5">
        <p className="m-0 text-small text-muted-foreground" data-testid="lark-change-target">
          <span className="font-medium text-foreground">{recordTitle}</span>
          {identity === null ? null : (
            <>
              {" · "}
              {identity}
            </>
          )}
        </p>
        {deleting ? (
          <p className="m-0 flex items-start gap-1.5 text-small text-danger" role="note" data-testid="lark-change-delete-warning">
            <InfoIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            {lark.deleteWarning}
          </p>
        ) : (
          <LarkChangeTable change={change} creating={creating} scrollFields={!phone} />
        )}
        {previewMissing || change.previewError !== undefined ? (
          <p className="m-0 flex items-center gap-1.5 text-small text-foreground" role="note" data-testid="lark-change-preview-error">
            <InfoIcon className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
            {previewMissing ? lark.previewMissing : change.previewError === "timeout" ? lark.previewTimeout : lark.previewUnreadable}
          </p>
        ) : null}
        {card.channel === "fallback" ? (
          <p className="m-0 flex items-center gap-1.5 text-small text-foreground" role="note" data-testid="tool-call-fallback">
            <InfoIcon className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
            {text.fallback}
          </p>
        ) : null}
        <div>
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded-xs text-caption text-subtle-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            aria-expanded={rawOpen}
            data-testid="lark-change-raw-toggle"
            onClick={() => setRawOpen((open) => !open)}
          >
            <ChevronRightIcon className={cn("size-3.5 transition-transform", rawOpen && "rotate-90")} aria-hidden="true" />
            {lark.rawParams}
          </button>
          {rawOpen ? (
            <pre
              className="m-0 mt-1 max-h-40 overflow-auto rounded-sm bg-code-bg px-2.5 py-2 font-mono text-caption break-words whitespace-pre-wrap text-foreground"
              data-testid="tool-call-params"
            >
              {params === "" ? text.noParams : params}
            </pre>
          ) : null}
        </div>
      </div>
      <footer className="flex flex-wrap items-center gap-2 px-3.5 py-3">
        <span className={cn("min-w-0 flex-1 basis-40 text-caption text-subtle-foreground", phone && "basis-full")}>
          {deleting ? null : text.warning}
          {phone ? null : (
            <span className="invisible group-focus/dock:visible" aria-hidden="true">
              {deleting ? "" : " · "}
              <Kbd>Esc</Kbd> {text.decline}
            </span>
          )}
        </span>
        <Button variant="secondary" size={phone ? "md" : "sm"} className={phone ? "h-11 flex-1" : undefined} loading={deciding === "decline"} disabled={busy} data-testid="approval-decline" onClick={() => onDecide("decline")}>
          {text.decline}
        </Button>
        {!deleting && allowForSession ? (
          <Button
            variant="secondary"
            size={phone ? "md" : "sm"}
            // 手机上做成拒绝 / 批准下面的一整行（对齐电脑的「完全同意」，手机端对等修复 F2）。
            className={phone ? "order-last h-11 basis-full" : undefined}
            loading={deciding === "acceptForSession"}
            disabled={busy}
            title={text.acceptForSessionHint}
            data-testid="approval-accept-session"
            onClick={() => onDecide("acceptForSession")}
          >
            {text.acceptForSession}
          </Button>
        ) : null}
        <Button
          variant={deleting || dangerous ? "danger" : "primary"}
          size={phone ? "md" : "sm"}
          className={phone ? "h-11 flex-1" : undefined}
          loading={deciding === "accept" || executing}
          disabled={busy}
          data-testid="approval-accept"
          onClick={() => onDecide("accept")}
        >
          {deleting ? lark.deleteAction : text.accept}
        </Button>
      </footer>
    </>
  );
}

/**
 * 建需求的确认卡（会话里查需求与建需求 4.3）：标题「Codex 想在 SuDuo 需求看板新建需求」，副行「项目 电商后台 · 以 小苏 的身份创建」；
 * 下面列标题、状态、优先级、负责人、描述；项目里已有标题相同的需求时写明（只告知，R7）。原始参数收在「原始参数」里。
 */
function RequirementCreateCard({
  card,
  preview,
  previewMissing,
  agentName,
  executing,
  position,
  deciding,
  allowForSession,
  phone = false,
  dangerous = false,
  onDecide,
}: {
  card: ToolCallConfirmationDto;
  preview: RequirementCreatePreviewDto;
  /** 卡上没带预览（出卡前的补充失败），preview 是按原始参数拼的：不写项目、创建人与同名提示。 */
  previewMissing: boolean;
  agentName: string | null;
  executing: boolean;
  position: number | null;
  deciding: ApprovalDecisionInput | null;
  allowForSession: boolean;
  phone?: boolean;
  dangerous?: boolean;
  onDecide(decision: "accept" | "acceptForSession" | "decline"): void;
}) {
  const t = useT();
  const text = t.conversation.approval.toolCall;
  const create = t.conversation.approval.requirementCreate;
  const lark = t.conversation.approval.lark;
  const [armed, setArmed] = useState(false);
  const [rawOpen, setRawOpen] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setArmed(true), TOOL_CARD_ARM_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, []);
  const busy = deciding !== null || executing || !armed;
  const params = toolCallParams(card.arguments);
  const statusLabels: Readonly<Record<string, string>> = t.common.requirementStatus;
  const priorityLabels: Readonly<Record<string, string>> = t.common.requirementPriority;
  const target = [
    preview.project === null ? null : create.project(preview.project.name),
    preview.creator === null ? null : create.asCreator(preview.creator.name),
  ].filter((part): part is string => part !== null);
  const rows: Array<{ name: string; value: string; multiline?: boolean }> = [
    { name: create.field.title, value: preview.title },
    { name: create.field.status, value: statusLabels[preview.status] ?? preview.status },
    { name: create.field.priority, value: preview.priority === null ? t.common.noPriority : (priorityLabels[preview.priority] ?? preview.priority) },
    {
      name: create.field.assignee,
      // 没带预览时负责人照参数原样写；参数是 me 时写「你自己」（复核 L5）。
      value: preview.assignee === null ? create.unassigned : previewMissing && preview.assignee.name.toLowerCase() === "me" ? create.assigneeMe : preview.assignee.name,
    },
    { name: create.field.summary, value: preview.summary === "" ? create.empty : preview.summary, multiline: true },
  ];
  const sameTitle = preview.sameTitle.map((item) => create.sameTitleItem(formatRequirementNumber(item.number), item.title)).join(create.sameTitleJoin);
  const cell = "px-2 py-1.5 align-top break-words whitespace-pre-wrap";
  return (
    <>
      <header className="flex items-center gap-2 px-3.5 pt-3 text-small">
        <WrenchIcon className="size-4 shrink-0 text-warning" aria-hidden="true" />
        <span className="min-w-0 font-medium break-words text-foreground" data-testid="tool-call-title">
          {create.title(agentName)}
        </span>
        {position === null ? null : (
          <span className="ml-auto shrink-0 text-caption text-subtle-foreground" aria-label={t.conversation.approval.position(position)}>
            1/{position}
          </span>
        )}
      </header>
      <div className="flex flex-col gap-2 px-3.5 pt-1.5">
        {target.length === 0 ? null : (
          <p className="m-0 text-small text-muted-foreground" data-testid="requirement-create-target">
            {target.join(" · ")}
          </p>
        )}
        <div className="overflow-hidden rounded-sm border border-border">
          <table className="w-full table-fixed border-collapse text-small" aria-label={create.tableLabel} data-testid="requirement-create-table">
            <tbody>
              {rows.map((row, index) => (
                <tr key={row.name} className={cn(index > 0 && "border-t border-border")} data-testid="requirement-create-row">
                  <th scope="row" className="w-[22%] bg-muted px-2 py-1.5 text-left align-top font-medium text-subtle-foreground">{row.name}</th>
                  <td className={cn(cell, "text-foreground")}>
                    {row.multiline === true ? <div className="max-h-32 overflow-auto">{row.value}</div> : row.value}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {preview.summaryClipped === true ? (
            <p className="m-0 border-t border-border px-2 py-1 text-caption text-subtle-foreground" role="note" data-testid="requirement-create-clipped">
              {create.summaryClipped(REQUIREMENT_CREATE_PREVIEW_SUMMARY_MAX)}
            </p>
          ) : null}
        </div>
        {sameTitle === "" ? null : (
          <p className="m-0 flex items-start gap-1.5 text-small text-foreground" role="note" data-testid="requirement-create-same-title">
            <InfoIcon className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />
            {create.sameTitle(sameTitle)}
          </p>
        )}
        {previewMissing || preview.sameTitleUnchecked === true ? (
          <p className="m-0 flex items-center gap-1.5 text-small text-foreground" role="note" data-testid="requirement-create-preview-note">
            <InfoIcon className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
            {previewMissing ? create.previewMissing : create.sameTitleUnchecked}
          </p>
        ) : null}
        {card.channel === "fallback" ? (
          <p className="m-0 flex items-center gap-1.5 text-small text-foreground" role="note" data-testid="tool-call-fallback">
            <InfoIcon className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
            {text.fallback}
          </p>
        ) : null}
        <div>
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded-xs text-caption text-subtle-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            aria-expanded={rawOpen}
            data-testid="requirement-create-raw-toggle"
            onClick={() => setRawOpen((open) => !open)}
          >
            <ChevronRightIcon className={cn("size-3.5 transition-transform", rawOpen && "rotate-90")} aria-hidden="true" />
            {lark.rawParams}
          </button>
          {rawOpen ? (
            <pre
              className="m-0 mt-1 max-h-40 overflow-auto rounded-sm bg-code-bg px-2.5 py-2 font-mono text-caption break-words whitespace-pre-wrap text-foreground"
              data-testid="tool-call-params"
            >
              {params === "" ? text.noParams : params}
            </pre>
          ) : null}
        </div>
      </div>
      <footer className="flex flex-wrap items-center gap-2 px-3.5 py-3">
        <span className={cn("min-w-0 flex-1 basis-40 text-caption text-subtle-foreground", phone && "basis-full")}>
          {create.warning}
          {phone ? null : (
            <span className="invisible group-focus/dock:visible" aria-hidden="true">
              {" "}· <Kbd>Esc</Kbd> {text.decline}
            </span>
          )}
        </span>
        <Button variant="secondary" size={phone ? "md" : "sm"} className={phone ? "h-11 flex-1" : undefined} loading={deciding === "decline"} disabled={busy} data-testid="approval-decline" onClick={() => onDecide("decline")}>
          {text.decline}
        </Button>
        {allowForSession ? (
          <Button
            variant="secondary"
            size={phone ? "md" : "sm"}
            // 手机上做成拒绝 / 批准下面的一整行（对齐电脑的「完全同意」，手机端对等修复 F2）。
            className={phone ? "order-last h-11 basis-full" : undefined}
            loading={deciding === "acceptForSession"}
            disabled={busy}
            title={text.acceptForSessionHint}
            data-testid="approval-accept-session"
            onClick={() => onDecide("acceptForSession")}
          >
            {text.acceptForSession}
          </Button>
        ) : null}
        <Button variant={dangerous ? "danger" : "primary"} size={phone ? "md" : "sm"} className={phone ? "h-11 flex-1" : undefined} loading={deciding === "accept" || executing} disabled={busy} data-testid="approval-accept" onClick={() => onDecide("accept")}>
          {text.accept}
        </Button>
      </footer>
    </>
  );
}

/**
 * Lark 发评论的确认卡（Lark 行评论需求 4.2）：标题「Codex 想在 Lark 里发评论 / 回复评论」，副行「哪一行 · 以 小苏 的 Lark 身份发出」；
 * 回复时引用被回复评论的作者、时间与开头一段（读不到时写明）；正文原样显示。原始参数收在「原始参数」里。
 */
function LarkCommentCard({
  card,
  preview,
  previewMissing,
  agentName,
  executing,
  position,
  deciding,
  allowForSession,
  phone = false,
  dangerous = false,
  onDecide,
}: {
  card: ToolCallConfirmationDto;
  preview: LarkCommentPreviewDto;
  /** 卡上没带预览（出卡前的补充失败），preview 是按原始参数拼的。 */
  previewMissing: boolean;
  agentName: string | null;
  executing: boolean;
  position: number | null;
  deciding: ApprovalDecisionInput | null;
  allowForSession: boolean;
  phone?: boolean;
  dangerous?: boolean;
  onDecide(decision: "accept" | "acceptForSession" | "decline"): void;
}) {
  const t = useT();
  const text = t.conversation.approval.toolCall;
  const comment = t.conversation.approval.larkComment;
  const lark = t.conversation.approval.lark;
  const [armed, setArmed] = useState(false);
  const [rawOpen, setRawOpen] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setArmed(true), TOOL_CARD_ARM_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, []);
  const busy = deciding !== null || executing || !armed;
  const params = toolCallParams(card.arguments);
  const id = preview.record.code ?? (preview.record.recordId === "" ? null : preview.record.recordId);
  const record = preview.record.title.trim() === "" ? (id === null ? lark.untitledRecord : lark.recordIdOnly(id)) : lark.recordLabel(preview.record.title, id);
  const target = [record, preview.identity === null ? (previewMissing ? null : lark.noIdentity) : comment.asIdentity(preview.identity.name)].filter(
    (part): part is string => part !== null,
  );
  const reply = preview.replyTo;
  return (
    <>
      <header className="flex items-center gap-2 px-3.5 pt-3 text-small">
        <MessageSquareIcon className="size-4 shrink-0 text-warning" aria-hidden="true" />
        <span className="min-w-0 font-medium break-words text-foreground" data-testid="tool-call-title">
          {reply === null ? comment.titleCreate(agentName) : comment.titleReply(agentName)}
        </span>
        {position === null ? null : (
          <span className="ml-auto shrink-0 text-caption text-subtle-foreground" aria-label={t.conversation.approval.position(position)}>
            1/{position}
          </span>
        )}
      </header>
      <div className="flex flex-col gap-2 px-3.5 pt-1.5">
        <p className="m-0 text-small text-muted-foreground" data-testid="lark-comment-target">
          {target.join(" · ")}
        </p>
        {reply === null ? (
          <p className="m-0 text-small text-muted-foreground" data-testid="lark-comment-new">{comment.newComment}</p>
        ) : (
          <blockquote className="m-0 border-l-2 border-border pl-2.5 text-small text-muted-foreground" data-testid="lark-comment-reply-to">
            <span className="block font-medium text-foreground">
              {comment.replyTo(reply.author ?? comment.someone, reply.createdAt === null ? null : formatRelativeTime(reply.createdAt))}
            </span>
            {reply.unreadable === true || reply.excerpt === "" ? (
              <span className="block italic">{comment.replyUnreadable}</span>
            ) : (
              <span className="block break-words whitespace-pre-wrap">{reply.excerpt}</span>
            )}
          </blockquote>
        )}
        {/* 回复的评论不在这一行上、或认不出在哪一行：只告知，照样可以同意（ADR-0004）。 */}
        {reply?.location === undefined ? null : (
          <p className="m-0 flex items-center gap-1.5 text-small text-foreground" role="note" data-testid="lark-comment-location">
            <InfoIcon className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
            {reply.location === "other" ? comment.replyOtherRow(reply.otherRecordId ?? "") : comment.replyUnknownRow}
          </p>
        )}
        {preview.scopeMissing === true ? (
          <p className="m-0 flex items-center gap-1.5 text-small text-foreground" role="note" data-testid="lark-comment-scope">
            <InfoIcon className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
            {comment.scopeMissing}
          </p>
        ) : null}
        <div className="overflow-hidden rounded-sm border border-border">
          <div className="bg-muted px-2 py-1 text-caption font-medium text-subtle-foreground">{comment.textLabel}</div>
          <div className="max-h-40 overflow-auto border-t border-border px-2 py-1.5 text-small break-words whitespace-pre-wrap text-foreground" data-testid="lark-comment-text">
            {preview.text}
          </div>
          {preview.textClipped === true ? (
            <p className="m-0 border-t border-border px-2 py-1 text-caption text-subtle-foreground" role="note">
              {comment.clipped(LARK_COMMENT_PREVIEW_TEXT_MAX)}
            </p>
          ) : null}
        </div>
        {card.channel === "fallback" ? (
          <p className="m-0 flex items-center gap-1.5 text-small text-foreground" role="note" data-testid="tool-call-fallback">
            <InfoIcon className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
            {text.fallback}
          </p>
        ) : null}
        <div>
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded-xs text-caption text-subtle-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            aria-expanded={rawOpen}
            data-testid="lark-comment-raw-toggle"
            onClick={() => setRawOpen((open) => !open)}
          >
            <ChevronRightIcon className={cn("size-3.5 transition-transform", rawOpen && "rotate-90")} aria-hidden="true" />
            {lark.rawParams}
          </button>
          {rawOpen ? (
            <pre
              className="m-0 mt-1 max-h-40 overflow-auto rounded-sm bg-code-bg px-2.5 py-2 font-mono text-caption break-words whitespace-pre-wrap text-foreground"
              data-testid="tool-call-params"
            >
              {params === "" ? text.noParams : params}
            </pre>
          ) : null}
        </div>
      </div>
      <footer className="flex flex-wrap items-center gap-2 px-3.5 py-3">
        <span className={cn("min-w-0 flex-1 basis-40 text-caption text-subtle-foreground", phone && "basis-full")}>
          {comment.warning}
          {phone ? null : (
            <span className="invisible group-focus/dock:visible" aria-hidden="true">
              {" "}· <Kbd>Esc</Kbd> {text.decline}
            </span>
          )}
        </span>
        <Button variant="secondary" size={phone ? "md" : "sm"} className={phone ? "h-11 flex-1" : undefined} loading={deciding === "decline"} disabled={busy} data-testid="approval-decline" onClick={() => onDecide("decline")}>
          {text.decline}
        </Button>
        {allowForSession ? (
          <Button
            variant="secondary"
            size={phone ? "md" : "sm"}
            // 手机上做成拒绝 / 批准下面的一整行（对齐电脑的「完全同意」，手机端对等修复 F2）。
            className={phone ? "order-last h-11 basis-full" : undefined}
            loading={deciding === "acceptForSession"}
            disabled={busy}
            title={text.acceptForSessionHint}
            data-testid="approval-accept-session"
            onClick={() => onDecide("acceptForSession")}
          >
            {text.acceptForSession}
          </Button>
        ) : null}
        <Button variant={dangerous ? "danger" : "primary"} size={phone ? "md" : "sm"} className={phone ? "h-11 flex-1" : undefined} loading={deciding === "accept" || executing} disabled={busy} data-testid="approval-accept" onClick={() => onDecide("accept")}>
          {text.accept}
        </Button>
      </footer>
    </>
  );
}

/**
 * Lark 发评论的卡要显示的内容：卡上带了预览就用它；没带（出卡前的补充失败或超时）时按原始参数拼一份。其他工具为 null。
 */
export function larkCommentOf(card: ToolCallConfirmationDto): { preview: LarkCommentPreviewDto; missing: boolean } | null {
  if (card.larkComment !== undefined) return { preview: card.larkComment, missing: false };
  if (card.source.kind !== "suduo" || card.tool !== "lark_comment_create") return null;
  const args = card.arguments !== null && typeof card.arguments === "object" && !Array.isArray(card.arguments) ? card.arguments : {};
  const value = (key: string): string => (typeof args[key] === "string" ? (args[key] as string).trim() : "");
  const body = value("text");
  const chars = [...body];
  const clipped = chars.length > LARK_COMMENT_PREVIEW_TEXT_MAX;
  const replyTo = value("reply_to");
  return {
    preview: {
      record: { recordId: value("record_id"), title: "", code: null },
      replyTo: replyTo === "" ? null : { commentId: replyTo, author: null, createdAt: null, excerpt: "", unreadable: true },
      text: clipped ? chars.slice(0, LARK_COMMENT_PREVIEW_TEXT_MAX).join("") : body,
      ...(clipped ? { textClipped: true as const } : {}),
      identity: null,
    },
    missing: true,
  };
}

/**
 * 建需求的卡要显示的内容：卡上带了预览就用它；没带（出卡前的补充失败或超时）时按原始参数拼一份（负责人照参数原样写）。
 * 其他工具为 null。
 */
export function requirementCreateOf(card: ToolCallConfirmationDto): { preview: RequirementCreatePreviewDto; missing: boolean } | null {
  if (card.requirementCreate !== undefined) return { preview: card.requirementCreate, missing: false };
  if (card.source.kind !== "suduo" || card.tool !== "requirement_create") return null;
  const args = card.arguments !== null && typeof card.arguments === "object" && !Array.isArray(card.arguments) ? card.arguments : {};
  const text = (value: JsonValue | undefined): string => (typeof value === "string" ? value.trim() : "");
  const summary = text(args["summary"]);
  const clipped = summary.length > REQUIREMENT_CREATE_PREVIEW_SUMMARY_MAX;
  const priority = text(args["priority"]);
  const assignee = text(args["assignee"]);
  return {
    preview: {
      project: null,
      title: text(args["title"]),
      summary: clipped ? summary.slice(0, REQUIREMENT_CREATE_PREVIEW_SUMMARY_MAX) : summary,
      ...(clipped ? { summaryClipped: true as const } : {}),
      status: (text(args["status"]) || "draft") as RequirementCreatePreviewDto["status"],
      priority: priority === "" || priority === "none" ? null : (priority as RequirementCreatePreviewDto["priority"]),
      assignee: assignee === "" || assignee === "none" ? null : { name: assignee },
      creator: null,
      sameTitle: [],
    },
    missing: true,
  };
}

/** 「字段 / 当前 / 写入后」（新建时没有「当前」一列）。值很长时在格子里滚动；被截断的（clipped）在表下写明只显示了前 N 字。 */
export function LarkChangeTable({ change, creating, scrollFields = true }: { change: LarkChangePreviewDto; creating: boolean; scrollFields?: boolean }) {
  const t = useT();
  const lark = t.conversation.approval.lark;
  const cell = "px-2 py-1.5 align-top break-words whitespace-pre-wrap";
  const clipped = change.fields.some((field) => field.clipped === true);
  // 手机卡片只有 300px 左右，三列表格每格太窄：改成每个字段一块，「当前」「写入后」上下排（手机端对等修复 F5）。
  const phone = useLayoutTier() === "phone";
  const nextValue = (field: LarkChangePreviewDto["fields"][number]) =>
    field.appended === undefined ? (
      field.next === "" ? lark.empty : field.next
    ) : (
      <>
        {field.current === null || field.current === "" ? null : <span className="text-muted-foreground">{field.current}</span>}
        <span className="block text-diff-add-fg" data-testid="lark-change-appended">+ {field.appended}</span>
      </>
    );
  const clippedNote = clipped ? (
    <p className="m-0 border-t border-border px-2 py-1 text-caption text-subtle-foreground" role="note" data-testid="lark-change-clipped">
      {lark.clipped(LARK_CHANGE_PREVIEW_TEXT_MAX)}
    </p>
  ) : null;
  if (phone) {
    // 会话审批卡整体滚动，避免手指在长字段里滑动时被内层滚动区截住。讨论里的提案仍按字段限高。
    const valueClass = cn("break-words whitespace-pre-wrap", scrollFields && "max-h-40 overflow-auto");
    return (
      <div className="overflow-hidden rounded-sm border border-border">
        <dl className="m-0 flex flex-col text-small" aria-label={lark.tableLabel} data-testid="lark-change-table" data-layout="stacked">
          {change.fields.map((field, index) => (
            <div key={field.name} className={cn("flex flex-col gap-1 px-3 py-2", index > 0 && "border-t border-border")} data-testid="lark-change-row">
              <dt className="font-medium text-foreground">{field.name}</dt>
              {creating ? null : (
                <dd className="m-0 flex flex-col gap-0.5">
                  <span className="text-caption text-subtle-foreground">{lark.current}</span>
                  <div className={cn(valueClass, "text-muted-foreground")}>
                    {field.current === null || field.current === "" ? lark.empty : field.current}
                  </div>
                </dd>
              )}
              <dd className="m-0 flex flex-col gap-0.5">
                <span className="text-caption text-subtle-foreground">{lark.next}</span>
                <div className={cn(valueClass, "text-foreground")}>{nextValue(field)}</div>
              </dd>
            </div>
          ))}
        </dl>
        {clippedNote}
      </div>
    );
  }
  return (
    <div className="overflow-hidden rounded-sm border border-border">
      <table className="w-full table-fixed border-collapse text-small" aria-label={lark.tableLabel} data-testid="lark-change-table">
        <thead className="bg-muted text-left text-caption text-subtle-foreground">
          <tr>
            <th scope="col" className="w-[22%] px-2 py-1 font-medium">{lark.field}</th>
            {creating ? null : <th scope="col" className="px-2 py-1 font-medium">{lark.current}</th>}
            <th scope="col" className="px-2 py-1 font-medium">{lark.next}</th>
          </tr>
        </thead>
        <tbody>
          {change.fields.map((field) => (
            <tr key={field.name} className="border-t border-border" data-testid="lark-change-row">
              <th scope="row" className="px-2 py-1.5 text-left align-top font-medium text-foreground">{field.name}</th>
              {creating ? null : (
                <td className={cn(cell, "text-muted-foreground")}>
                  <div className="max-h-24 overflow-auto">{field.current === null || field.current === "" ? lark.empty : field.current}</div>
                </td>
              )}
              <td className={cn(cell, "text-foreground")}>
                <div className="max-h-24 overflow-auto">{nextValue(field)}</div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {clippedNote}
    </div>
  );
}

/**
 * 卡上写的是哪一行：一定带上能认出这一行的东西（锚点代号 LK-12，没有锚点时是行 id）；读不到标题时只写行 id。
 * 新建且还没有标题时是「新的一行」。
 */
function larkRecordLabel(change: LarkChangePreviewDto, creating: boolean, lark: Messages["conversation"]["approval"]["lark"]): string {
  const id = change.record.code ?? change.record.recordId;
  if (change.record.title === "") {
    if (creating) return lark.newRecord;
    return id === null ? lark.untitledRecord : lark.recordIdOnly(id);
  }
  return lark.recordLabel(change.record.title, id);
}

/**
 * Lark 写工具的卡要显示的改动：卡上带了预览就用它；没带（出卡前的补充失败或超时）时按原始参数拼一份，
 * 只列行 id 与要写的字段——删除卡、写入卡都照样认得出来（审查 X4 MEDIUM C）。其他工具为 null。
 */
export function larkChangeOf(card: ToolCallConfirmationDto): { change: LarkChangePreviewDto; missing: boolean } | null {
  if (card.larkChange !== undefined) return { change: card.larkChange, missing: false };
  if (card.source.kind !== "suduo") return null;
  const tool = `suduo_${card.tool}`;
  if (!isSuDuoLarkRecordWriteToolName(tool)) return null;
  const operation = tool === "suduo_lark_record_delete" ? "delete" : tool === "suduo_lark_record_create" ? "create" : "update";
  const args = card.arguments !== null && typeof card.arguments === "object" && !Array.isArray(card.arguments) ? card.arguments : {};
  const recordId = typeof args["record_id"] === "string" && args["record_id"] !== "" ? args["record_id"] : null;
  const rawFields = args["fields"];
  const fields =
    operation === "delete" || rawFields === null || rawFields === undefined || typeof rawFields !== "object" || Array.isArray(rawFields)
      ? []
      : Object.entries(rawFields).map(([name, value]) => {
          const appended = appendedArg(value);
          return appended === null ? { name, current: null, next: argText(value) } : { name, current: null, next: appended, appended };
        });
  return { change: { operation, record: { recordId, title: "", code: null }, fields, identity: null }, missing: true };
}

/** 参数里的「追加」（`{ "append": "…" }`）：追加的那段；不是追加为 null。 */
function appendedArg(value: JsonValue | undefined): string | null {
  if (value === null || value === undefined || typeof value !== "object" || Array.isArray(value)) return null;
  const appended = value["append"];
  return typeof appended === "string" ? appended : null;
}

/** 参数里一个字段值的文字：字符串原样，其余按 JSON。 */
function argText(value: JsonValue | undefined): string {
  if (value === null || value === undefined) return "";
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** 确认卡上的参数：对象按缩进的 JSON 显示，太长的截断（完整参数在审批记录里）。 */
function toolCallParams(args: JsonValue): string {
  if (args === null) return "";
  if (typeof args === "string") return args.length > TOOL_CALL_PARAMS_CHARS ? `${args.slice(0, TOOL_CALL_PARAMS_CHARS)}…` : args;
  if (typeof args === "object" && !Array.isArray(args) && Object.keys(args).length === 0) return "";
  const text = JSON.stringify(args, null, 2);
  return text.length > TOOL_CALL_PARAMS_CHARS ? `${text.slice(0, TOOL_CALL_PARAMS_CHARS)}…` : text;
}

const TOOL_CALL_PARAMS_CHARS = 4_000;

/** 工具确认卡出现后多久才能点（防止上一张卡的连击落到这张不可撤回的卡上）。 */
const TOOL_CARD_ARM_DELAY_MS = 400;

function requestOf(payload: JsonValue): Record<string, JsonValue> {
  const outer = payload !== null && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
  const inner = outer["request"];
  return inner !== null && inner !== undefined && typeof inner === "object" && !Array.isArray(inner) ? inner : {};
}

/** 审批卡的标题。命令审批里 kind=writeStdin 是向已在运行的命令（终端）输入内容，不是运行新命令。 */
export function approvalQuestion(kind: ApprovalKind, payload: JsonValue, t: Messages = messagesFor(currentLocale()), agent: string | null = null): string {
  const question = t.conversation.approval.question;
  if (kind === "command" && requestOf(payload)["kind"] === "writeStdin") return question.stdin(agent);
  // Claude Code 自动档的沙箱里，命令要联网（按主机问，ADR-0031）。
  if (requestOf(payload)["toolName"] === "SandboxNetworkAccess" && typeof requestOf(payload)["host"] === "string") return question.network(agent);
  switch (kind) {
    case "command":
      return question.command(agent);
    case "file-change":
      return question.fileChange(agent);
    case "permissions":
      return question.permissions(agent);
    case "other":
      return question.other(agent);
  }
}

/** 审批要确认的对象：命令原文，或要改的文件。 */
export function approvalSubject(payload: JsonValue, t: Messages = messagesFor(currentLocale())): string {
  const request = requestOf(payload);
  const command = request["command"];
  if (typeof command === "string") return command;
  if (Array.isArray(command)) return command.map(String).join(" ");
  if (typeof request["path"] === "string") return request["path"];
  const permissions = describePermissions(request["permissions"], t);
  if (permissions !== "") return permissions;
  const files = approvalFiles(payload);
  return files.length === 0 ? "" : files.join("\n");
}

function approvalFiles(payload: JsonValue): string[] {
  const request = requestOf(payload);
  const changes = request["changes"];
  if (changes !== null && changes !== undefined && typeof changes === "object" && !Array.isArray(changes)) return Object.keys(changes);
  return typeof request["path"] === "string" ? [request["path"]] : [];
}

function approvalReason(payload: JsonValue): string | null {
  const reason = requestOf(payload)["reason"];
  return typeof reason === "string" && reason.trim() !== "" ? reason : null;
}

function approvalCwd(payload: JsonValue): string | null {
  const cwd = requestOf(payload)["cwd"];
  return typeof cwd === "string" && cwd !== "" ? cwd : null;
}

const CHOICE_TEST_ID: Record<ApprovalDecision, string> = {
  accept: "approval-accept",
  acceptForSession: "approval-accept-session",
  acceptAlways: "approval-accept-always",
  decline: "approval-decline",
  declineAlways: "approval-decline-always",
  cancel: "approval-cancel",
};

/** 更多菜单里各选项的说法（Codex 原有两种沿用会话页字典，ACP 的两种在 agents 字典）。 */
function choiceLabel(decision: ApprovalDecision, t: Messages): { title: string; description: string } {
  const text = t.conversation.approval;
  switch (decision) {
    case "acceptForSession":
      return text.acceptForSession;
    case "acceptAlways":
      return t.agents.approval.acceptAlways;
    case "declineAlways":
      return t.agents.approval.declineAlways;
    case "cancel":
      return text.cancel;
    case "accept":
      return { title: text.approve, description: "" };
    case "decline":
      return { title: text.decline, description: "" };
  }
}

/** 来自委派出来的子会话（多 Agent 协作 S8，R6「标明来源」）。 */
function OriginBadge({ origin }: { origin: NonNullable<ApprovalDto["origin"]> }) {
  const t = useT();
  return (
    <span className="min-w-0 truncate rounded-xs bg-muted px-1.5 text-caption text-muted-foreground" data-testid="approval-origin" title={origin.sessionTitle}>
      {t.collab.approval.origin(origin.agentName, origin.task)}
    </span>
  );
}
