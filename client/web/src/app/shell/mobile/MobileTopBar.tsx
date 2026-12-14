import { useNavigate, useRouterState } from "@tanstack/react-router";
import { BellIcon, ChevronLeftIcon, MenuIcon, MoreHorizontalIcon, SearchIcon } from "lucide-react";
import { isValidElement, type ReactNode } from "react";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import { cn } from "@/lib/utils";
import { useT } from "../../../i18n/provider.js";
import { backTargetOf, navigateMobileBack } from "../../mobile-nav.js";
import {
  defaultTitleForPath,
  useCurrentPageChrome,
  type PageChromeAction,
  type PageChromeMenuItem,
} from "./page-chrome.js";

function isChromeAction(value: PageChromeAction | ReactNode): value is PageChromeAction {
  return (
    value !== null &&
    typeof value === "object" &&
    !isValidElement(value) &&
    "label" in value &&
    "onClick" in value
  );
}

/**
 * 手机端顶栏（手机端适配技术设计 §2.2，原型 01 / 05 / 22）：
 * - 高 44px + 顶部安全区 `var(--safe-top)`；
 * - 左：一级页「☰」打开抽屉，二级页「‹」返回；
 * - 中：页面标题（点击滚回顶部）；
 * - 右：可选页面主操作（最多一个）、可选「⋯」菜单、「需要我」铃铛（可选数字）、搜索。
 */
export function MobileTopBar({
  onOpenDrawer,
  onScrollToTop,
  attentionCount,
  onAttentionClick,
  invitationsCount,
}: {
  onOpenDrawer(): void;
  onScrollToTop(): void;
  /** 「需要我」铃铛数字（数字接口在后续分片接入，不传或 0 时不显示角标）。 */
  attentionCount?: number;
  onAttentionClick?: () => void;
  /** 待接受的项目邀请数量：非 0 时在菜单按钮上加提示点，打开抽屉即可处理。 */
  invitationsCount?: number;
}) {
  const t = useT();
  const mobile = t.shell.mobile;
  const navigate = useNavigate();
  const location = useRouterState({
    select: (state) => ({
      pathname: state.location.pathname,
      search: state.location.search as Record<string, unknown>,
      searchStr: state.location.searchStr,
    }),
  });
  const chrome = useCurrentPageChrome();

  if (chrome?.hideTopBar === true) {
    return null;
  }

  const title = chrome?.title ?? defaultTitleForPath(location.pathname, t);
  const routeBackTarget = backTargetOf(location);
  const showBack =
    chrome?.back === false
      ? false
      : chrome?.back === true || typeof chrome?.back === "string" || typeof chrome?.back === "function"
        ? true
        : routeBackTarget !== null;

  const handleBack = () => {
    if (typeof chrome?.back === "function") {
      chrome.back();
      return;
    }
    navigateMobileBack({
      location,
      ...(typeof chrome?.back === "string" ? { overrideTarget: chrome.back } : {}),
      navigateTo: (href) => void navigate({ href }),
    });
  };

  const count = attentionCount !== undefined && attentionCount > 0 ? attentionCount : 0;

  return (
    <header
      data-testid="mobile-topbar"
      className="shrink-0 border-b border-border bg-card pt-(--safe-top)"
    >
      <div className="flex h-11 items-center gap-1 px-1.5 [@media(max-height:480px)]:h-10">
        {showBack ? (
          <button
            type="button"
            aria-label={mobile.back}
            data-testid="mobile-topbar-back"
            onClick={handleBack}
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-sm text-foreground outline-none transition-colors active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronLeftIcon className="size-5" aria-hidden="true" />
          </button>
        ) : (
          <button
            type="button"
            aria-label={mobile.openNav}
            data-testid="mobile-topbar-menu"
            onClick={onOpenDrawer}
            className="relative inline-flex size-11 shrink-0 items-center justify-center rounded-sm text-foreground outline-none transition-colors active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
          >
            <MenuIcon className="size-5" aria-hidden="true" />
            {invitationsCount !== undefined && invitationsCount > 0 ? (
              <span
                aria-hidden="true"
                data-testid="mobile-topbar-invitations-dot"
                className="absolute top-2 right-2 size-2 rounded-full bg-primary"
              />
            ) : null}
          </button>
        )}

        <button
          type="button"
          onClick={onScrollToTop}
          title={mobile.scrollToTop}
          data-testid="mobile-topbar-title"
          className="flex min-h-11 min-w-0 flex-1 flex-col items-start justify-center rounded-sm px-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="w-full truncate text-section font-semibold text-foreground">{title}</span>
          {chrome?.subtitle === undefined ? null : (
            <span className="w-full truncate text-caption text-subtle-foreground">{chrome.subtitle}</span>
          )}
        </button>

        <div className="flex shrink-0 items-center">
          {chrome?.primaryAction === undefined ? null : isChromeAction(chrome.primaryAction) ? (
            <button
              type="button"
              aria-label={chrome.primaryAction.label}
              disabled={chrome.primaryAction.disabled}
              data-testid="mobile-topbar-primary-action"
              onClick={chrome.primaryAction.onClick}
              className="inline-flex min-h-11 min-w-11 items-center justify-center gap-1 rounded-sm px-2 text-small font-medium text-primary-text outline-none transition-colors active:bg-muted disabled:opacity-45 focus-visible:ring-2 focus-visible:ring-ring"
            >
              {chrome.primaryAction.icon}
              {chrome.primaryAction.icon === undefined ? <span>{chrome.primaryAction.label}</span> : null}
            </button>
          ) : (
            chrome.primaryAction
          )}

          {chrome?.menu === undefined ? null : Array.isArray(chrome.menu) ? (
            <TopBarMoreMenu items={chrome.menu} label={mobile.moreActions} title={title} />
          ) : (
            chrome.menu
          )}

          <button
            type="button"
            aria-label={count > 0 ? mobile.attentionCount(count) : mobile.attention}
            data-testid="mobile-topbar-attention"
            onClick={() => {
              if (onAttentionClick !== undefined) onAttentionClick();
              else void navigate({ to: "/attention" });
            }}
            className="relative inline-flex size-11 shrink-0 items-center justify-center rounded-sm text-muted-foreground outline-none transition-colors active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
          >
            <BellIcon className="size-5" aria-hidden="true" />
            {count > 0 ? (
              <span
                aria-hidden="true"
                data-testid="mobile-topbar-attention-count"
                className="absolute top-1.5 right-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] leading-none font-semibold text-primary-foreground"
              >
                {count > 99 ? "99+" : count}
              </span>
            ) : null}
          </button>

          <button
            type="button"
            aria-label={mobile.search}
            data-testid="mobile-topbar-search"
            onClick={() => void navigate({ to: "/search" })}
            className={cn(
              "inline-flex size-11 shrink-0 items-center justify-center rounded-sm text-muted-foreground outline-none transition-colors active:bg-muted focus-visible:ring-2 focus-visible:ring-ring",
            )}
          >
            <SearchIcon className="size-5" aria-hidden="true" />
          </button>
        </div>
      </div>
    </header>
  );
}

function TopBarMoreMenu({
  items,
  label,
  title,
}: {
  items: PageChromeMenuItem[];
  label: string;
  title: string;
}) {
  if (items.length === 0) return null;
  return (
    <AdaptiveMenu>
      <AdaptiveMenuTrigger asChild>
        <button
          type="button"
          aria-label={label}
          data-testid="mobile-topbar-more"
          className="inline-flex size-11 shrink-0 items-center justify-center rounded-sm text-muted-foreground outline-none transition-colors active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
        >
          <MoreHorizontalIcon className="size-5" aria-hidden="true" />
        </button>
      </AdaptiveMenuTrigger>
      <AdaptiveMenuContent align="end" title={title}>
        {items.map((item) => (
          <AdaptiveMenuItem
            key={item.id}
            {...(item.variant === undefined ? {} : { variant: item.variant })}
            {...(item.disabled === undefined ? {} : { disabled: item.disabled })}
            onSelect={item.onSelect}
          >
            {item.icon}
            {item.label}
          </AdaptiveMenuItem>
        ))}
      </AdaptiveMenuContent>
    </AdaptiveMenu>
  );
}
