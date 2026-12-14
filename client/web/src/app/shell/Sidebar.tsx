import { useMyWorkData } from "../../features/my-work/queries.js";
import { attentionCount, flattenSessions, sessionListQuery } from "../../features/sessions/session-list.js";
import { useDesk } from "../../features/desk/DeskProvider.js";
import { deskBadgeCount } from "../../features/desk/model.js";
import { totalUnread } from "../../features/rooms/model.js";
import { projectRoomsQuery } from "../../features/rooms/queries.js";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link, useRouterState } from "@tanstack/react-router";
import {
  ActivityIcon,
  ChartColumnIcon,
  InboxIcon,
  LayoutDashboardIcon,
  KanbanSquareIcon,
  LogOutIcon,
  MessageCircleIcon,
  MessagesSquareIcon,
  MonitorIcon,
  MoonIcon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  SearchIcon,
  SettingsIcon,
  SunIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuLabel,
  AdaptiveMenuRadioGroup,
  AdaptiveMenuRadioItem,
  AdaptiveMenuSeparator,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import { BottomSheet, BottomSheetContent, BottomSheetTitle } from "@/components/ui/bottom-sheet";
import { Kbd } from "@/components/ui/kbd";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { RunPanel, schedulerQuery } from "../../features/scheduler/RunPanel.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useT } from "../../i18n/provider.js";
import { applyThemePreference, useThemePreference, type ThemePreference } from "../../ui/theme.js";
import { useCurrentProject } from "../project-context.js";
import { settingsQuery } from "../queries.js";
import { larkAlert, larkConnectionQuery } from "../../features/lark/connection.js";
import { InvitationsInboxEntry, useMyInvitations } from "../../features/project-invitations/index.js";
import { ProjectSwitcher } from "./ProjectSwitcher.js";
import { setCommandPaletteOpen } from "./shell-actions.js";
import { useLogout } from "./use-logout.js";

type Section = "my" | "desk" | "requirements" | "rooms" | "sessions" | "overview" | "settings" | null;

export function sectionOf(pathname: string): Section {
  if (pathname.startsWith("/my")) return "my";
  if (pathname.startsWith("/desk")) return "desk";
  if (/^\/p\/[^/]+\/requirements/.test(pathname)) return "requirements";
  if (/^\/p\/[^/]+\/overview/.test(pathname)) return "overview";
  if (/^\/p\/[^/]+\/rooms/.test(pathname)) return "rooms";
  if (pathname.startsWith("/sessions")) return "sessions";
  if (pathname.startsWith("/settings")) return "settings";
  return null;
}

const itemClass = (active: boolean, collapsed: boolean, mobileDrawer = false) =>
  cn(
    "flex w-full items-center gap-2.5 rounded-sm px-2.5 font-medium no-underline outline-none transition-colors",
    mobileDrawer ? "min-h-11 text-body" : "h-8 text-small",
    "focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-4 [&_svg]:shrink-0",
    active ? "bg-muted-strong text-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground",
    collapsed && "justify-center px-0",
  );

function NavTip({ collapsed, label, children }: { collapsed: boolean; label: string; children: ReactNode }) {
  if (!collapsed) return <>{children}</>;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  );
}

export function Sidebar({
  collapsed,
  onToggleCollapse,
  mobileDrawer = false,
  onNavigate,
}: {
  collapsed: boolean;
  onToggleCollapse(): void;
  /** 手机端导航抽屉复用展开形态：撑满抽屉宽、隐藏 ⌘K 与折叠按钮、导航后自动收起抽屉。 */
  mobileDrawer?: boolean;
  onNavigate?: () => void;
}) {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const section = sectionOf(pathname);
  const { project } = useCurrentProject();
  const settings = useQuery(settingsQuery).data;
  const user = settings?.session?.user ?? null;
  const theme = useThemePreference();
  const [confirmLogout, setConfirmLogout] = useState(false);
  const logout = useLogout();
  const t = useT();
  const nav = t.shell.nav;
  const noProjectReason = nav.noProject;
  // 需要你处理的会话数（等你确认或上一轮失败）：只算当前项目，与会话页共用同一条列表查询；
  // 跨项目的「等你确认 / 上一轮失败」由我的工作汇总。
  const sessions = useInfiniteQuery({
    ...sessionListQuery("active", "normal", project?.id),
    enabled: user !== null && project !== null,
  });
  const attention = attentionCount(flattenSessions(sessions.data), null);
  // 「进行中」看板：需要我 + 完成没看（跨项目，与看板页同一份数据）。
  const deskColumns = useDesk().columns;
  const deskCount = deskColumns === undefined ? 0 : deskBadgeCount(deskColumns);
  // 与我的工作页同一批查询、同一套判定，数字与「需要你处理」一致；侧栏只放宽刷新间隔。
  const onMyWork = section === "my";
  const todo = useMyWorkData({
    enabled: user !== null,
    // 在我的工作页上由页面自己的观察者刷新；侧栏只在别的页面上慢慢刷。
    workbenchInterval: onMyWork ? false : 30_000,
    listInterval: onMyWork ? false : 60_000,
  }).attention.length;
  // 讨论：当前项目各房间的未读合计（实时事件随时写进同一份列表缓存；这里只放宽兜底刷新）。
  const rooms = useQuery({
    ...projectRoomsQuery(project?.id ?? ""),
    enabled: user !== null && project !== null,
    refetchInterval: section === "rooms" ? false : 60_000,
  });
  const unread = totalUnread(rooms.data?.items);
  // 设置 › Lark 需要动作时（需要重新登录、缺权限、应用有问题），「设置」上也带提醒点（需求 11.2 提醒规则）。
  const larkTone = larkAlert(useQuery({ ...larkConnectionQuery, enabled: user !== null }).data);
  // 我收到的待接受项目邀请：旧云端不请求、不显示。
  const myInvitations = useMyInvitations(user !== null);

  const projectLink = (
    to: "/p/$projectId/requirements" | "/p/$projectId/overview" | "/p/$projectId/rooms",
    label: string,
    icon: ReactNode,
    active: boolean,
    /** 只有「讨论」带徽标（未读合计）。 */
    badge?: { count: number; label: string },
  ) =>
    project === null ? (
      <NavTip collapsed={collapsed} label={nav.withNote(label, noProjectReason)}>
        <span
          aria-disabled="true"
          aria-label={nav.withNote(label, noProjectReason)}
          className={cn(itemClass(false, collapsed, mobileDrawer), "cursor-not-allowed opacity-45")}
          title={collapsed ? undefined : noProjectReason}
        >
          {icon}
          {collapsed ? null : label}
        </span>
      </NavTip>
    ) : (
      <NavTip collapsed={collapsed} label={badge !== undefined && badge.count > 0 ? nav.withNote(label, badge.label) : label}>
        <Link
          to={to}
          params={{ projectId: project.id }}
          aria-label={
            badge !== undefined && badge.count > 0 ? nav.withCount(label, badge.label) : collapsed ? label : undefined
          }
          aria-current={active ? "page" : undefined}
          onClick={onNavigate}
          className={cn(itemClass(active, collapsed, mobileDrawer), "relative")}
        >
          {icon}
          {collapsed ? null : <span className="flex-1">{label}</span>}
          {badge === undefined || badge.count === 0 ? null : collapsed ? (
            <span className="absolute top-1 right-1 size-2 rounded-full bg-primary" aria-hidden="true" />
          ) : (
            <span
              className="inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-primary px-1 text-caption leading-none font-semibold text-primary-foreground"
              aria-hidden="true"
              data-testid="rooms-unread"
            >
              {badge.count > 99 ? "99+" : badge.count}
            </span>
          )}
        </Link>
      </NavTip>
    );

  return (
    <nav
      aria-label={nav.label}
      data-testid="app-nav"
      className={cn(
        "flex h-full shrink-0 flex-col gap-0.5 bg-background px-2 pt-2.5 pb-3 transition-[width] duration-(--dur-slow) ease-(--ease-enter)",
        mobileDrawer ? "w-full overflow-y-auto px-3" : collapsed ? "w-14" : "w-60",
      )}
    >
      <ProjectSwitcher collapsed={collapsed} {...(onNavigate === undefined ? {} : { onSelect: onNavigate })} />

      {myInvitations.supported && myInvitations.items.length > 0 ? (
        <InvitationsInboxEntry
          items={myInvitations.items}
          collapsed={collapsed}
          mobileDrawer={mobileDrawer}
          {...(onNavigate === undefined ? {} : { onNavigate })}
          itemClass={itemClass(false, collapsed, mobileDrawer)}
        />
      ) : null}

      {mobileDrawer ? (
        <div className="h-2" />
      ) : (
        <NavTip collapsed={collapsed} label={`${t.shell.commandPalette.title} ⌘K`}>
          <button
            type="button"
            aria-label={collapsed ? t.shell.commandPalette.title : undefined}
            onClick={() => setCommandPaletteOpen(true)}
            className={cn(
              "mt-1.5 mb-2.5 flex h-8 w-full items-center gap-2.5 rounded-sm border border-border bg-card px-2.5 text-small text-subtle-foreground outline-none transition-colors",
              "hover:border-border-strong focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-4",
              collapsed && "justify-center px-0",
            )}
          >
            <SearchIcon />
            {collapsed ? null : (
              <>
                <span className="flex-1 truncate text-left">{t.shell.commandPalette.sidebarLabel}</span>
                <Kbd>⌘K</Kbd>
              </>
            )}
          </button>
        </NavTip>
      )}

      <NavTip collapsed={collapsed} label={todo > 0 ? nav.withNote(nav.myWork, nav.myWorkTodo(todo)) : nav.myWork}>
        <Link
          to="/my"
          aria-label={collapsed || todo > 0 ? (todo > 0 ? nav.withCount(nav.myWork, nav.myWorkTodo(todo)) : nav.myWork) : undefined}
          aria-current={section === "my" ? "page" : undefined}
          onClick={onNavigate}
          className={cn(itemClass(section === "my", collapsed, mobileDrawer), "relative")}
        >
          <InboxIcon />
          {collapsed ? null : <span className="flex-1">{nav.myWork}</span>}
          {todo === 0 ? null : collapsed ? (
            <span className="absolute top-1 right-1 size-2 rounded-full bg-primary" aria-hidden="true" />
          ) : (
            <span
              className="inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-primary px-1 text-caption leading-none font-semibold text-primary-foreground"
              aria-hidden="true"
              data-testid="my-work-attention"
            >
              {todo}
            </span>
          )}
        </Link>
      </NavTip>
      <NavTip collapsed={collapsed} label={deskCount > 0 ? nav.withNote(nav.desk, nav.deskCount(deskCount)) : nav.desk}>
        <Link
          to="/desk"
          aria-label={collapsed || deskCount > 0 ? (deskCount > 0 ? nav.withCount(nav.desk, nav.deskCount(deskCount)) : nav.desk) : undefined}
          aria-current={section === "desk" ? "page" : undefined}
          onClick={onNavigate}
          className={cn(itemClass(section === "desk", collapsed, mobileDrawer), "relative")}
          data-testid="nav-desk"
        >
          <LayoutDashboardIcon />
          {collapsed ? null : <span className="flex-1">{nav.desk}</span>}
          {deskCount === 0 ? null : collapsed ? (
            <span className="absolute top-1 right-1 size-2 rounded-full bg-primary" aria-hidden="true" />
          ) : (
            <span
              className="inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-primary px-1 text-caption leading-none font-semibold text-primary-foreground"
              aria-hidden="true"
              data-testid="desk-count"
            >
              {deskCount > 99 ? "99+" : deskCount}
            </span>
          )}
        </Link>
      </NavTip>
      {projectLink("/p/$projectId/requirements", nav.requirements, <KanbanSquareIcon />, section === "requirements")}
      {projectLink("/p/$projectId/rooms", nav.rooms, <MessageCircleIcon />, section === "rooms", {
        count: unread,
        label: nav.roomsUnread(unread),
      })}
      <NavTip collapsed={collapsed} label={attention > 0 ? nav.withNote(nav.sessions, nav.sessionsAttention(attention)) : nav.sessions}>
        <Link
          to="/sessions"
          aria-label={collapsed || attention > 0 ? (attention > 0 ? nav.withCount(nav.sessions, nav.sessionsAttention(attention)) : nav.sessions) : undefined}
          aria-current={section === "sessions" ? "page" : undefined}
          onClick={onNavigate}
          className={cn(itemClass(section === "sessions", collapsed, mobileDrawer), "relative")}
        >
          <MessagesSquareIcon />
          {collapsed ? null : <span className="flex-1">{nav.sessions}</span>}
          {attention === 0 ? null : collapsed ? (
            <span className="absolute top-1 right-1 size-2 rounded-full bg-warning" aria-hidden="true" />
          ) : (
            <span
              className="inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-warning px-1 text-caption leading-none font-semibold text-background"
              aria-hidden="true"
              data-testid="sessions-attention"
            >
              {attention}
            </span>
          )}
        </Link>
      </NavTip>
      {projectLink("/p/$projectId/overview", nav.overview, <ChartColumnIcon />, section === "overview")}

      <div className="flex-1" />

      <RunPanelEntry
        collapsed={collapsed}
        mobileDrawer={mobileDrawer}
        {...(onNavigate === undefined ? {} : { onNavigate })}
        itemClass={itemClass(false, collapsed, mobileDrawer)}
      />

      <NavTip collapsed={collapsed} label={nav.settings}>
        <Link
          to="/settings"
          aria-label={collapsed ? nav.settings : undefined}
          aria-current={section === "settings" ? "page" : undefined}
          onClick={onNavigate}
          className={cn(itemClass(section === "settings", collapsed, mobileDrawer), "relative")}
        >
          <SettingsIcon />
          {collapsed ? null : <span className="flex-1">{nav.settings}</span>}
          {larkTone === null ? null : (
            <span
              aria-hidden="true"
              data-testid="settings-lark-alert"
              data-alert={larkTone}
              className={cn("size-1.5 shrink-0 rounded-full", larkTone === "danger" ? "bg-danger" : "bg-warning", collapsed && "absolute top-1 right-1")}
            />
          )}
        </Link>
      </NavTip>

      <div className={cn("mt-1 flex items-center gap-1 border-t border-border pt-2.5", collapsed ? "flex-col" : "pl-1")}>
        {/* 非模态：从菜单里打开确认框时不叠两层指针锁，避免路由切换后页面整体无法点击 */}
        <AdaptiveMenu modal={false}>
          <AdaptiveMenuTrigger asChild>
            <button
              type="button"
              aria-label={t.shell.sidebar.accountMenu}
              className={cn(
                "flex min-w-0 items-center gap-2 rounded-sm px-1.5 font-medium text-foreground outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring",
                mobileDrawer ? "min-h-11 text-body" : "h-8 text-small",
                collapsed ? "justify-center" : "flex-1",
              )}
            >
              <Avatar size="lg">
                <AvatarFallback name={user?.displayName ?? "?"} />
              </Avatar>
              {collapsed ? null : <span className="truncate">{user?.displayName ?? t.shell.sidebar.signedOut}</span>}
            </button>
          </AdaptiveMenuTrigger>
          <AdaptiveMenuContent
            align="start"
            side="top"
            className="w-56"
            title={user?.displayName ?? t.shell.sidebar.accountMenu}
            {...(user?.loginName === undefined ? {} : { subtitle: user.loginName })}
          >
            {mobileDrawer ? null : (
              <>
                {user === null ? null : (
                  <AdaptiveMenuLabel className="flex flex-col gap-0.5 pb-2">
                    <span className="text-small font-medium text-foreground">{user.displayName}</span>
                    <span>{user.loginName}</span>
                  </AdaptiveMenuLabel>
                )}
                <AdaptiveMenuSeparator />
              </>
            )}
            <AdaptiveMenuLabel>{t.shell.sidebar.theme.label}</AdaptiveMenuLabel>
            <AdaptiveMenuRadioGroup
              value={theme}
              onValueChange={(value) => {
                const next = value as ThemePreference;
                applyThemePreference(next);
              }}
            >
              <AdaptiveMenuRadioItem value="system"><MonitorIcon />{t.shell.sidebar.theme.system}</AdaptiveMenuRadioItem>
              <AdaptiveMenuRadioItem value="light"><SunIcon />{t.shell.sidebar.theme.light}</AdaptiveMenuRadioItem>
              <AdaptiveMenuRadioItem value="dark"><MoonIcon />{t.shell.sidebar.theme.dark}</AdaptiveMenuRadioItem>
            </AdaptiveMenuRadioGroup>
            <AdaptiveMenuSeparator />
            <AdaptiveMenuItem variant="danger" onSelect={() => setConfirmLogout(true)}>
              <LogOutIcon />
              {t.shell.sidebar.signOut}
            </AdaptiveMenuItem>
          </AdaptiveMenuContent>
        </AdaptiveMenu>
        {mobileDrawer ? null : (
          <NavTip collapsed label={`${collapsed ? t.shell.sidebar.expand : t.shell.sidebar.collapse} ⌘\\`}>
            <button
              type="button"
              aria-label={collapsed ? t.shell.sidebar.expand : t.shell.sidebar.collapse}
              onClick={onToggleCollapse}
              className="flex size-8 shrink-0 items-center justify-center rounded-sm text-subtle-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-4"
            >
              {collapsed ? <PanelLeftOpenIcon /> : <PanelLeftCloseIcon />}
            </button>
          </NavTip>
        )}
      </div>

      <AlertDialog open={confirmLogout} onOpenChange={setConfirmLogout}>
        <AlertDialogContent>
          <AlertDialogTitle>{t.shell.sidebar.signOutConfirm.title}</AlertDialogTitle>
          <AlertDialogDescription>{t.shell.sidebar.signOutConfirm.description}</AlertDialogDescription>
          <AlertDialogFooter>
            <AlertDialogCancel>{t.shell.sidebar.signOutConfirm.cancel}</AlertDialogCancel>
            <AlertDialogAction
              onClick={(event) => {
                // 先关掉确认框、让 Radix 释放焦点与指针锁，再退出并跳转登录页。
                event.preventDefault();
                setConfirmLogout(false);
                window.setTimeout(() => void logout(), 0);
              }}
            >
              {t.shell.sidebar.signOutConfirm.confirm}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </nav>
  );
}

/** 本机运行面板的入口（多 Agent 协作 S8）：有运行中或排队中的回合时显示数字。 */
function RunPanelEntry({
  collapsed,
  mobileDrawer = false,
  onNavigate,
  itemClass: className,
}: {
  collapsed: boolean;
  mobileDrawer?: boolean;
  onNavigate?: () => void;
  itemClass: string;
}) {
  const t = useT();
  const text = t.collab.panel;
  const [open, setOpen] = useState(false);
  const snapshot = useQuery(schedulerQuery(open)).data;
  const running = snapshot?.running.length ?? 0;
  const queued = snapshot?.queued.length ?? 0;
  const label = text.buttonLabel(running, queued);
  const triggerButton = (
    <button
      type="button"
      aria-label={label}
      className={cn(className, "relative")}
      data-testid="run-panel-button"
      onClick={mobileDrawer ? () => setOpen(true) : undefined}
    >
      <ActivityIcon />
      {collapsed ? null : <span className="flex-1 text-left">{text.button}</span>}
      {running + queued === 0 ? null : collapsed ? (
        <span className="absolute top-1 right-1 size-1.5 rounded-full bg-primary" aria-hidden="true" />
      ) : (
        <span className="rounded-full bg-muted px-1.5 text-caption text-muted-foreground" aria-hidden="true" data-testid="run-panel-count">
          {queued > 0 ? `${running}+${queued}` : running}
        </span>
      )}
    </button>
  );

  if (mobileDrawer) {
    return (
      <>
        {triggerButton}
        <BottomSheet open={open} onOpenChange={setOpen}>
          <BottomSheetContent showCloseButton>
            <BottomSheetTitle>{text.button}</BottomSheetTitle>
            <RunPanel
              onNavigate={() => {
                setOpen(false);
                onNavigate?.();
              }}
            />
          </BottomSheetContent>
        </BottomSheet>
      </>
    );
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <NavTip collapsed={collapsed} label={running + queued > 0 ? label : text.button}>
        <PopoverTrigger asChild>{triggerButton}</PopoverTrigger>
      </NavTip>
      <PopoverContent side="right" align="end" className="w-[380px] p-0">
        <RunPanel onNavigate={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  );
}

