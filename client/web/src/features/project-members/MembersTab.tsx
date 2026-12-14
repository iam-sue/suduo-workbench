import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  ProjectInvitationDto,
  ProjectMemberAuditEntryDto,
  ProjectMemberAuditSnapshot,
  ProjectMemberDto,
  ProjectRole,
  UserListItemDto,
  UserSummaryDto,
} from "@suduo/cloud-contracts";
import { CheckIcon, InfoIcon, Link2Icon, LogOutIcon, MoreHorizontalIcon, SendIcon, ShieldIcon, UserMinusIcon, UserPlusIcon, UserRoundIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { api, type RequirementsProjectDto } from "../../api/client.js";
import { queryKeys } from "../../app/queries.js";
import { classifyFailure } from "../../feedback/classify.js";
import { ConfirmDialog, InlineError, RegionError } from "../../feedback/components/index.js";
import type { Failure } from "../../feedback/types.js";
import { useT } from "../../i18n/provider.js";
import type { Messages } from "../../i18n/messages/index.js";
import { formatDate, formatDateTime, formatRelativeTime } from "../../ui/format.js";
import { showMessage } from "../../ui/message.js";
import { usersQuery } from "../requirements/queries.js";
import { UserAvatar } from "../requirements/components/UserAvatar.js";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuSeparator,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Separator } from "@/components/ui/separator";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { lastTouchedAt, memberSecretExposure } from "../ops-accounts/logic.js";
import { opsAccountKeys, opsAccountsQuery } from "../ops-accounts/queries.js";
import { useCloudFeature } from "../requirements/cloud-features.js";
import { isNotFound, isRemoteRouteMissing, projectAccessOf } from "./access.js";
import { InviteLinkDialog } from "./InviteLinkDialog.js";
import {
  consumeLeaving,
  markLeaving,
  memberActivityQuery,
  projectInvitationsQuery,
  projectMemberKeys,
  projectMembersQuery,
  searchUsersQuery,
} from "./queries.js";

/**
 * 项目设置 › 成员（项目成员与角色 4.1、4.8，需求十一节草图）：
 * - 所有成员：名单（显示名、登录名、角色、加入时间、由谁加入）、成员变动记录、退出项目（确认）；
 * - 管理员：添加成员（搜全站已注册的用户、选角色）、改角色、移除（确认）；
 * - 最后一位管理员不能退出、降级、被移除：云端 409，照原样显示云端的说明（需求 R3）；
 * - 较早的云端没有成员与角色：只提示升级云端（K11）。
 */
export function ProjectMembersTab({
  project,
  meId,
  onLeft,
}: {
  project: RequirementsProjectDto;
  meId: string | null;
  /** 自己退出项目之后（对话框据此关上）。 */
  onLeft(): void;
}) {
  const t = useT();
  const text = t.projectMembers.tab;
  const queryClient = useQueryClient();
  const access = projectAccessOf(project);
  const members = useQuery({ ...projectMembersQuery(project.id), enabled: !access.legacyCloud });
  const [failure, setFailure] = useState<Failure | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<ProjectMemberDto | null>(null);
  // 确认框关闭动画期间 confirmRemove 已清空、这一行也可能已移出名单：标题用打开时记下的名字，不闪成空。
  const [removeName, setRemoveName] = useState("");
  const [removeUserId, setRemoveUserId] = useState<string | null>(null);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [confirmDemoteSelf, setConfirmDemoteSelf] = useState<ProjectMemberDto | null>(null);
  const [adding, setAdding] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const invitationsSupported = useCloudFeature("project_invitations_v1");
  // 移出成员时的收回告知（团队运维账号 4.2、技术设计 4.8）：他拿到过哪些账号的当前这版密码。只在确认框打开时读，读不到就不写。
  const opsSupported = useCloudFeature("ops_accounts_v1");
  const opsCheckEnabled = confirmRemove !== null && opsSupported && access.myRole === "admin";
  const opsAccounts = useQuery({ ...opsAccountsQuery(project.id, access.myRole), enabled: opsCheckEnabled });
  // 还在读他拿到过哪些密码：先不让确认（读不到就不拦，照常可以移出）。
  const opsChecking = opsCheckEnabled && opsAccounts.isPending;
  const exposure = removeUserId === null || opsAccounts.data === undefined || opsAccounts.data.legacy ? [] : memberSecretExposure(opsAccounts.data.items, removeUserId);

  if (access.legacyCloud || members.data?.legacy === true) {
    return (
      <p className="m-0 flex items-start gap-2 rounded-md bg-muted px-3 py-2.5 text-small text-muted-foreground" data-testid="project-members-legacy">
        <InfoIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <span>{text.legacy}</span>
      </p>
    );
  }
  if (members.isPending) {
    return (
      <p className="m-0 flex items-center gap-2 py-4 text-small text-subtle-foreground">
        <Spinner size="sm" />
        {text.loading}
      </p>
    );
  }
  if (members.isError) {
    if (isNotFound(members.error)) {
      return (
        <p className="m-0 py-4 text-small text-muted-foreground" data-testid="project-members-not-member">
          {text.notMember}
        </p>
      );
    }
    const loadFailure = classifyFailure(members.error);
    return (
      <RegionError
        kind={loadFailure.kind}
        message={text.loadFailed(loadFailure.message)}
        busy={members.isFetching}
        onRetry={() => void members.refetch()}
      />
    );
  }

  const items = members.data.items;
  const isAdmin = access.myRole === "admin";
  const refresh = async (selfChanged: boolean) => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: projectMemberKeys.project(project.id) }),
      // 自己的角色变了：项目列表里的「我的角色」跟着变（入口置灰与否）。
      selfChanged ? queryClient.invalidateQueries({ queryKey: queryKeys.projects }) : Promise.resolve(),
      // 自己的角色变了：运维账号列表的形状跟着变。
      selfChanged ? queryClient.invalidateQueries({ queryKey: opsAccountKeys.project(project.id) }) : Promise.resolve(),
    ]);
  };
  const run = async (key: string, work: () => Promise<void>) => {
    setBusy(key);
    setFailure(null);
    try {
      await work();
    } catch (cause) {
      setFailure(classifyFailure(cause));
    } finally {
      setBusy(null);
    }
  };
  const changeRole = (member: ProjectMemberDto, role: ProjectRole) =>
    void run(`role:${member.userId}`, async () => {
      await api.updateProjectMember(project.id, member.userId, { role });
      await refresh(member.userId === meId);
      showMessage(text.roleChanged(member.displayName, role), "success");
    });
  const remove = (member: ProjectMemberDto) =>
    void run(`remove:${member.userId}`, async () => {
      await api.removeProjectMember(project.id, member.userId);
      // 他的运维账号分配随之取消（云端同一事务）：账号列表跟着重取。
      void queryClient.invalidateQueries({ queryKey: opsAccountKeys.project(project.id) });
      await refresh(false);
      showMessage(text.removed(member.displayName), "success");
    });
  const leave = () =>
    void run("leave", async () => {
      if (meId === null) return;
      // 先记下再退：推送可能比这次请求的回包先到。没退成（最后一位管理员 409 等）就撤掉记号。
      markLeaving(project.id);
      try {
        await api.removeProjectMember(project.id, meId);
      } catch (cause) {
        consumeLeaving(project.id);
        throw cause;
      }
      showMessage(text.left(project.name), "success");
      onLeft();
      await queryClient.invalidateQueries({ queryKey: queryKeys.projects });
    });

  return (
    <div className="flex flex-col gap-4" data-testid="project-members-tab" data-my-role={access.myRole}>
      <div className="flex items-center gap-2">
        <h3 className="m-0 flex-1 text-small font-semibold">{text.heading(items.length)}</h3>
        {isAdmin && invitationsSupported ? (
          <Button size="sm" variant="secondary" className="max-md:min-h-11" onClick={() => setLinkOpen(true)} data-testid="project-invite-link-open">
            <Link2Icon />
            {t.projectMembers.inviteLink.open}
          </Button>
        ) : null}
        {isAdmin && !adding ? (
          <Button size="sm" variant="secondary" className="max-md:min-h-11" onClick={() => setAdding(true)} data-testid="project-member-add">
            <UserPlusIcon />
            {t.projectMembers.add.open}
          </Button>
        ) : null}
      </div>
      {isAdmin && adding ? (
        <AddMemberPanel
          projectId={project.id}
          memberIds={new Set(items.map((member) => member.userId))}
          invitationsSupported={invitationsSupported}
          onClose={() => setAdding(false)}
          onAdded={async (person, role) => {
            await refresh(false);
            showMessage(t.projectMembers.add.added(person.displayName, role), "success");
          }}
          onInvited={async (person, role) => {
            await queryClient.invalidateQueries({ queryKey: projectMemberKeys.invitations(project.id) });
            showMessage(t.projectMembers.add.invited(person.displayName, role), "success");
          }}
          onAlreadyMember={async (person) => {
            await refresh(false);
            showMessage(t.projectMembers.add.alreadyMember(person.displayName), "info");
          }}
        />
      ) : null}
      {isAdmin ? null : (
        <p className="m-0 text-caption text-muted-foreground" data-testid="project-members-member-note">{text.memberNote}</p>
      )}
      <ul className="m-0 flex list-none flex-col p-0" aria-label={text.heading(items.length)}>
        {items.map((member) => (
          <MemberRow
            key={member.userId}
            member={member}
            isMe={member.userId === meId}
            canManage={isAdmin}
            busy={busy === `role:${member.userId}` || busy === `remove:${member.userId}`}
            onRole={(role) => {
              // 管理员把自己降为成员：之后就管不了成员与项目设置了，先确认（复核低 1）。
              if (member.userId === meId && role === "member") setConfirmDemoteSelf(member);
              else changeRole(member, role);
            }}
            onRemove={() => {
              setRemoveName(member.displayName);
              setRemoveUserId(member.userId);
              setConfirmRemove(member);
            }}
          />
        ))}
      </ul>
      {isAdmin && invitationsSupported ? <PendingInvitations projectId={project.id} /> : null}
      {failure === null ? null : <InlineError kind={failure.kind}>{text.failed(failure.message)}</InlineError>}
      <div>
        <Button size="sm" variant="danger-ghost" className="max-md:min-h-11 max-md:w-full" loading={busy === "leave"} onClick={() => setConfirmLeave(true)} data-testid="project-member-leave">
          <LogOutIcon />
          {text.leave}
        </Button>
      </div>
      <Separator />
      <MemberActivity projectId={project.id} />
      <ConfirmDialog
        open={confirmRemove !== null}
        onOpenChange={(open) => !open && setConfirmRemove(null)}
        title={text.removeConfirmTitle(confirmRemove?.displayName ?? removeName)}
        confirmDisabled={opsChecking}
        description={
          opsChecking ? (
            <span className="flex flex-col gap-2">
              <span>{text.removeConfirmDescription}</span>
              <span className="text-subtle-foreground" data-testid="project-member-ops-checking">{t.opsAccounts.revoke.memberChecking}</span>
            </span>
          ) : exposure.length === 0 ? (
            text.removeConfirmDescription
          ) : (
            <span className="flex flex-col gap-2">
              <span>{text.removeConfirmDescription}</span>
              <span className="flex flex-col gap-0.5 rounded-sm bg-warning-soft px-2 py-1.5 text-foreground" data-testid="project-member-ops-revoke">
                <span className="font-medium">{t.opsAccounts.revoke.memberHeading(confirmRemove?.displayName ?? removeName)}</span>
                {exposure.map(({ account, assignee }) => {
                  const last = lastTouchedAt(assignee);
                  return (
                    <span key={account.id} data-testid="ops-revoke-line" data-account-id={account.id}>
                      {t.opsAccounts.revoke.accountLine(account.name, assignee.revealCount, assignee.useCount, last === null ? null : formatDateTime(last))}
                    </span>
                  );
                })}
                <span>{t.opsAccounts.revoke.memberAdvice}</span>
              </span>
            </span>
          )
        }
        confirmLabel={text.removeConfirm}
        onConfirm={() => {
          if (confirmRemove !== null) remove(confirmRemove);
        }}
      />
      <ConfirmDialog
        open={confirmDemoteSelf !== null}
        onOpenChange={(open) => !open && setConfirmDemoteSelf(null)}
        title={text.demoteSelfConfirmTitle}
        description={text.demoteSelfConfirmDescription}
        confirmLabel={text.demoteSelfConfirm}
        onConfirm={() => {
          if (confirmDemoteSelf !== null) changeRole(confirmDemoteSelf, "member");
        }}
      />
      <ConfirmDialog
        open={confirmLeave}
        onOpenChange={setConfirmLeave}
        title={text.leaveConfirmTitle(project.name)}
        description={text.leaveConfirmDescription}
        confirmLabel={text.leaveConfirm}
        onConfirm={leave}
      />
      {isAdmin && invitationsSupported ? (
        <InviteLinkDialog projectId={project.id} open={linkOpen} onOpenChange={setLinkOpen} />
      ) : null}
    </div>
  );
}

function MemberRow({
  member,
  isMe,
  canManage,
  busy,
  onRole,
  onRemove,
}: {
  member: ProjectMemberDto;
  isMe: boolean;
  canManage: boolean;
  busy: boolean;
  onRole(role: ProjectRole): void;
  onRemove(): void;
}) {
  const t = useT();
  const text = t.projectMembers.tab;
  const user: UserSummaryDto = { id: member.userId, displayName: member.displayName };
  const date = formatDate(member.addedAt);
  return (
    <li
      className="flex items-center gap-3 border-b border-border py-2 last:border-b-0 max-md:min-h-14 max-md:py-3"
      data-testid="project-member-row"
      data-user-id={member.userId}
      data-role={member.role}
    >
      <UserAvatar user={user} size="lg" />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-baseline gap-1.5 text-small">
          <span className="truncate font-medium text-foreground">
            {member.displayName}
            {isMe ? <span className="text-subtle-foreground">{text.you}</span> : null}
          </span>
          <span className="truncate font-mono text-caption text-subtle-foreground">{member.loginName}</span>
        </span>
        <span className="truncate text-caption text-subtle-foreground" title={formatDateTime(member.addedAt)}>
          {memberJoinedText(member, date, text)}
        </span>
      </div>
      <Badge variant={member.role === "admin" ? "primary" : "neutral"} data-testid="project-member-role">
        {member.role === "admin" ? <ShieldIcon aria-hidden="true" /> : <UserRoundIcon aria-hidden="true" />}
        {t.projectMembers.roles[member.role]}
      </Badge>
      {canManage ? <MemberActions member={member} isMe={isMe} busy={busy} onRole={onRole} onRemove={onRemove} /> : null}
    </li>
  );
}

/** 行上的操作（管理员）：设为管理员 / 成员、移出项目（自己这一行没有移出，用「退出项目」）。 */
function MemberActions({
  member,
  isMe,
  busy,
  onRole,
  onRemove,
}: {
  member: ProjectMemberDto;
  isMe: boolean;
  busy: boolean;
  onRole(role: ProjectRole): void;
  onRemove(): void;
}) {
  const t = useT();
  const text = t.projectMembers.tab;
  return (
    <AdaptiveMenu>
      <AdaptiveMenuTrigger asChild>
        <Button
          size="icon-sm"
          variant="ghost"
          className="max-md:size-11"
          aria-label={text.rowMenu(member.displayName)}
          loading={busy}
          data-testid="project-member-more"
        >
          <MoreHorizontalIcon />
        </Button>
      </AdaptiveMenuTrigger>
      <AdaptiveMenuContent align="end" className="w-44" title={member.displayName} data-testid="project-member-actions">
        <AdaptiveMenuItem onSelect={() => onRole("admin")} disabled={member.role === "admin"} data-testid="project-member-make-admin">
          <ShieldIcon />
          <span className="flex-1">{text.makeAdmin}</span>
          {member.role === "admin" ? <CheckIcon className="size-4 text-primary-text!" /> : null}
        </AdaptiveMenuItem>
        <AdaptiveMenuItem onSelect={() => onRole("member")} disabled={member.role === "member"} data-testid="project-member-make-member">
          <UserRoundIcon />
          <span className="flex-1">{text.makeMember}</span>
          {member.role === "member" ? <CheckIcon className="size-4 text-primary-text!" /> : null}
        </AdaptiveMenuItem>
        {isMe ? null : (
          <>
            <AdaptiveMenuSeparator />
            <AdaptiveMenuItem variant="danger" onSelect={onRemove} data-testid="project-member-remove">
              <UserMinusIcon />
              {text.remove}
            </AdaptiveMenuItem>
          </>
        )}
      </AdaptiveMenuContent>
    </AdaptiveMenu>
  );
}

const SEARCH_DEBOUNCE_MS = 250;

/**
 * 添加成员 / 发送邀请（管理员，项目成员与角色 4.1 + 项目邀请 4.1 / 4.4）：
 * - 新云端（project_invitations_v1）：服务端搜索（输入防抖约 250ms、每次 20 条、支持「加载更多」），选角色后可「直接添加」或「发送邀请」；
 * - 旧云端：保持一次拉全量、本地过滤，只显示「直接添加」；
 * - 已是成员的人在结果里标「已是成员」且不能选。
 */
function AddMemberPanel({
  projectId,
  memberIds,
  invitationsSupported,
  onClose,
  onAdded,
  onInvited,
  onAlreadyMember,
}: {
  projectId: string;
  memberIds: ReadonlySet<string>;
  invitationsSupported: boolean;
  onClose(): void;
  onAdded(person: UserSummaryDto, role: ProjectRole): Promise<void>;
  onInvited(person: UserSummaryDto, role: ProjectRole): Promise<void>;
  onAlreadyMember(person: UserSummaryDto): Promise<void>;
}) {
  const t = useT();
  const text = t.projectMembers.add;
  const [searchInput, setSearchInput] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  useEffect(() => {
    if (!invitationsSupported) return undefined;
    const trimmed = searchInput.trim();
    const timer = setTimeout(() => setDebouncedQuery(trimmed), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [invitationsSupported, searchInput]);

  const legacyUsers = useQuery({ ...usersQuery, enabled: !invitationsSupported });
  const searchedUsers = useInfiniteQuery({ ...searchUsersQuery(debouncedQuery), enabled: invitationsSupported });

  const [picked, setPicked] = useState<UserSummaryDto | null>(null);
  const [role, setRole] = useState<ProjectRole>("member");
  const [saving, setSaving] = useState<"add" | "invite" | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);

  const candidates: UserListItemDto[] = invitationsSupported
    ? dedupeUsers(searchedUsers.data?.pages ?? [])
    : (legacyUsers.data?.items ?? []);
  const isPending = invitationsSupported ? searchedUsers.isPending : legacyUsers.isPending;
  const isError = invitationsSupported ? searchedUsers.isError : legacyUsers.isError;
  const loadError = invitationsSupported ? searchedUsers.error : legacyUsers.error;
  const activePicked = picked !== null && !memberIds.has(picked.id) ? picked : null;

  const submitAdd = async () => {
    if (activePicked === null || saving !== null) return;
    setSaving("add");
    setFailure(null);
    try {
      await api.addProjectMember(projectId, { userId: activePicked.id, role });
      await onAdded(activePicked, role);
      onClose();
    } catch (cause) {
      setFailure(classifyFailure(cause));
    } finally {
      setSaving(null);
    }
  };

  const submitInvite = async () => {
    if (activePicked === null || saving !== null) return;
    setSaving("invite");
    setFailure(null);
    try {
      const result = await api.createProjectInvitation(projectId, { userId: activePicked.id, role });
      if (result.alreadyMember) {
        await onAlreadyMember(activePicked);
      } else {
        await onInvited(activePicked, role);
      }
      onClose();
    } catch (cause) {
      setFailure(classifyFailure(cause));
    } finally {
      setSaving(null);
    }
  };

  return (
    <section className="flex flex-col gap-3 rounded-md border border-border p-3" aria-label={text.title} data-testid="project-member-add-panel">
      <Command shouldFilter={!invitationsSupported} className="rounded-sm border border-border">
        <CommandInput
          placeholder={text.search}
          value={searchInput}
          onValueChange={setSearchInput}
          data-testid="project-member-search"
        />
        <CommandList className="max-h-44">
          {isPending ? (
            <div className="flex items-center gap-2 px-3 py-2 text-small text-subtle-foreground">
              <Spinner size="sm" />
              {text.loading}
            </div>
          ) : null}
          {isError ? (
            <div className="px-3 py-2 text-small text-danger">{text.loadFailed(classifyFailure(loadError).message)}</div>
          ) : null}
          {!isPending && !isError ? (
            invitationsSupported ? (
              candidates.length === 0 ? (
                <div className="py-8 text-center text-small text-subtle-foreground" data-testid="project-member-search-empty">
                  {text.empty}
                </div>
              ) : null
            ) : (
              <CommandEmpty>{text.empty}</CommandEmpty>
            )
          ) : null}
          <CommandGroup>
            {candidates.map((user) => {
              // 较早的云端的用户列表不带登录名：那时只能按显示名搜。
              const loginName: unknown = user.loginName;
              const alreadyMember = memberIds.has(user.id);
              const selected = !alreadyMember && activePicked?.id === user.id;
              return (
                <CommandItem
                  key={user.id}
                  value={`${user.displayName} ${typeof loginName === "string" ? loginName : ""} ${user.id}`}
                  disabled={alreadyMember}
                  onSelect={() => {
                    if (!alreadyMember) setPicked(user);
                  }}
                  data-testid="project-member-candidate"
                  data-user-id={user.id}
                  data-already-member={alreadyMember ? "true" : undefined}
                  data-selected-candidate={selected ? "true" : undefined}
                >
                  <UserAvatar user={user} />
                  <span className="flex-1 truncate">{user.displayName}</span>
                  {typeof loginName === "string" ? <span className="font-mono text-caption text-subtle-foreground">{loginName}</span> : null}
                  {alreadyMember ? (
                    <Badge variant="neutral" data-testid="project-member-candidate-already">
                      {text.alreadyMemberBadge}
                    </Badge>
                  ) : selected ? (
                    <CheckIcon className="size-4 text-primary-text!" />
                  ) : null}
                </CommandItem>
              );
            })}
          </CommandGroup>
          {invitationsSupported && searchedUsers.hasNextPage ? (
            <div className="flex justify-center border-t border-border p-1.5">
              <Button
                size="sm"
                variant="ghost"
                loading={searchedUsers.isFetchingNextPage}
                onClick={() => void searchedUsers.fetchNextPage()}
                data-testid="project-member-search-more"
              >
                {text.loadMore}
              </Button>
            </div>
          ) : null}
        </CommandList>
      </Command>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-small font-medium" id={`add-member-role-${projectId}`}>{text.roleLabel}</span>
        <SegmentedControl
          size="sm"
          aria-labelledby={`add-member-role-${projectId}`}
          data-testid="project-member-add-role"
          value={role}
          onValueChange={setRole}
          options={[
            { value: "member", label: t.projectMembers.roles.member },
            { value: "admin", label: t.projectMembers.roles.admin },
          ]}
        />
        <span className={cn("min-w-0 flex-1 truncate text-small", activePicked === null ? "text-subtle-foreground" : "text-foreground")}>
          {activePicked?.displayName ?? ""}
        </span>
        <Button size="sm" variant="ghost" onClick={onClose}>{text.cancel}</Button>
        <Button
          size="sm"
          variant={invitationsSupported ? "secondary" : "primary"}
          loading={saving === "add"}
          disabled={activePicked === null || saving !== null}
          disabledReason={text.pickFirst}
          onClick={() => void submitAdd()}
          data-testid="project-member-add-submit"
        >
          {text.submit}
        </Button>
        {invitationsSupported ? (
          <Button
            size="sm"
            variant="primary"
            loading={saving === "invite"}
            disabled={activePicked === null || saving !== null}
            disabledReason={text.pickFirst}
            onClick={() => void submitInvite()}
            data-testid="project-member-invite-submit"
          >
            <SendIcon />
            {text.sendInvite}
          </Button>
        ) : null}
      </div>
      {failure === null ? null : <InlineError kind={failure.kind}>{failure.message}</InlineError>}
    </section>
  );
}

function dedupeUsers(pages: readonly { items: readonly UserListItemDto[] }[]): UserListItemDto[] {
  const seen = new Set<string>();
  const items: UserListItemDto[] = [];
  for (const page of pages) {
    for (const user of page.items) {
      if (seen.has(user.id)) continue;
      seen.add(user.id);
      items.push(user);
    }
  }
  return items;
}

/** 待接受的邀请（管理员视角，有邀请时才显示；待接受的可直接撤回）。 */
function PendingInvitations({ projectId }: { projectId: string }) {
  const t = useT();
  const text = t.projectMembers.invitations;
  const queryClient = useQueryClient();
  const invitations = useQuery(projectInvitationsQuery(projectId));
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);

  if (invitations.isPending) return null;
  if (invitations.isError) {
    if (isRemoteRouteMissing(invitations.error)) return null;
    return (
      <p className="m-0 text-caption text-muted-foreground">
        {text.loadFailed(classifyFailure(invitations.error).message)}
      </p>
    );
  }
  const items = invitations.data.items;
  if (items.length === 0) return null;

  const revoke = async (invitation: ProjectInvitationDto) => {
    if (revokingId !== null) return;
    setRevokingId(invitation.id);
    setFailure(null);
    try {
      await api.revokeProjectInvitation(projectId, invitation.id);
      await queryClient.invalidateQueries({ queryKey: projectMemberKeys.invitations(projectId) });
      showMessage(text.revoked(invitation.invitee.displayName), "success");
    } catch (cause) {
      setFailure(classifyFailure(cause));
    } finally {
      setRevokingId(null);
    }
  };

  return (
    <section className="flex flex-col gap-2 pt-1" aria-label={text.heading(items.length)} data-testid="project-invitations-section">
      <h4 className="m-0 text-small font-semibold">{text.heading(items.length)}</h4>
      <ul className="m-0 flex list-none flex-col p-0">
        {items.map((invitation) => (
          <li
            key={invitation.id}
            className="flex items-center gap-3 border-b border-border py-2 last:border-b-0 max-md:min-h-14 max-md:flex-wrap max-md:py-3"
            data-testid="project-invitation-row"
            data-invitation-id={invitation.id}
            data-status={invitation.status}
          >
            <UserAvatar user={invitation.invitee} size="lg" />
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="flex min-w-0 items-baseline gap-1.5 text-small">
                <span className="truncate font-medium text-foreground">{invitation.invitee.displayName}</span>
                <span className="truncate font-mono text-caption text-subtle-foreground">{invitation.invitee.loginName}</span>
              </span>
              <span className="truncate text-caption text-subtle-foreground" title={formatDateTime(invitation.updatedAt)}>
                {text.invitedBy(invitation.invitedBy.displayName, formatDate(invitation.updatedAt))}
              </span>
            </div>
            <Badge variant={invitation.role === "admin" ? "primary" : "neutral"}>
              {invitation.role === "admin" ? <ShieldIcon aria-hidden="true" /> : <UserRoundIcon aria-hidden="true" />}
              {t.projectMembers.roles[invitation.role]}
            </Badge>
            <Badge
              variant={invitation.status === "pending" ? "warning" : "neutral"}
              data-testid="project-invitation-status"
            >
              {text.status[invitation.status]}
            </Badge>
            {invitation.status === "pending" ? (
              <Button
                size="sm"
                variant="ghost"
                className="max-md:min-h-11"
                loading={revokingId === invitation.id}
                disabled={revokingId !== null}
                onClick={() => void revoke(invitation)}
                data-testid="project-invitation-revoke"
              >
                {text.revoke}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {failure === null ? null : <InlineError kind={failure.kind}>{failure.message}</InlineError>}
    </section>
  );
}

/** 成员行的加入说明（direct / invitation / link；joinMethod 缺省按 direct）。 */
export function memberJoinedText(
  member: Pick<ProjectMemberDto, "userId" | "addedBy" | "joinMethod">,
  date: string,
  text: Messages["projectMembers"]["tab"],
): string {
  const method = member.joinMethod ?? "direct";
  if (method === "link") return text.joinedByLink(date);
  if (method === "invitation") {
    return member.addedBy !== null && member.addedBy.id !== member.userId
      ? text.joinedByInvitation(date, member.addedBy.displayName)
      : text.joined(date);
  }
  return member.addedBy === null || member.addedBy.id === member.userId
    ? text.joined(date)
    : text.joinedBy(date, member.addedBy.displayName);
}

/** 成员变动记录（需求 4.8）：谁、对谁、何时、改前改后的角色。 */
function MemberActivity({ projectId }: { projectId: string }) {
  const t = useT();
  const text = t.projectMembers.activity;
  const activity = useQuery(memberActivityQuery(projectId));
  return (
    <section className="flex flex-col gap-2" aria-label={text.heading} data-testid="project-member-activity">
      <h3 className="m-0 text-small font-semibold">{text.heading}</h3>
      {activity.isPending ? (
        <p className="m-0 flex items-center gap-2 text-caption text-subtle-foreground">
          <Spinner size="sm" />
        </p>
      ) : activity.isError ? (
        <p className="m-0 text-caption text-muted-foreground">{text.loadFailed(classifyFailure(activity.error).message)}</p>
      ) : activity.data.length === 0 ? (
        <p className="m-0 text-caption text-muted-foreground">{text.empty}</p>
      ) : (
        <ol className="m-0 flex list-none flex-col gap-1 p-0">
          {activity.data.map((entry) => (
            <li key={entry.id} className="flex items-start gap-2 text-caption" data-testid="project-member-activity-entry" data-action={entry.action}>
              <span className="min-w-0 flex-1 text-muted-foreground">{memberActivityText(entry, t)}</span>
              <time dateTime={entry.createdAt} className="shrink-0 text-subtle-foreground" title={formatDateTime(entry.createdAt)}>
                {formatRelativeTime(Date.parse(entry.createdAt))}
              </time>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function snapshot(value: unknown): ProjectMemberAuditSnapshot | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Partial<ProjectMemberAuditSnapshot>;
  return typeof record.displayName === "string" && (record.role === "admin" || record.role === "member")
    ? { userId: typeof record.userId === "string" ? record.userId : "", displayName: record.displayName, role: record.role }
    : null;
}

/** 一条成员变动的文字（项目活动里的成员动作，中英）。 */
export function memberActivityText(entry: Pick<ProjectMemberAuditEntryDto, "action" | "actor" | "before" | "after" | "resourceId">, t: Messages): string {
  const text = t.projectMembers.activity;
  const before = snapshot(entry.before);
  const after = snapshot(entry.after);
  const actor = entry.actor.displayName;
  const target = after?.displayName ?? before?.displayName ?? text.someone;
  switch (entry.action) {
    case "project_member.added":
      // 自己加入（新建项目时创建者成为管理员）：不写「谁把谁加为」。
      return entry.actor.id === entry.resourceId ? text.joined(target, after?.role ?? "member") : text.added(actor, target, after?.role ?? "member");
    case "project_member.removed":
      return text.removed(actor, target);
    case "project_member.left":
      return text.left(target);
    case "project_member.role_changed":
      return text.roleChanged(actor, target, before?.role ?? "member", after?.role ?? "member");
  }
}
