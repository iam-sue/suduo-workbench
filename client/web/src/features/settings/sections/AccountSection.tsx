import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { CircleCheckIcon, LogOutIcon } from "lucide-react";
import { useRef, useState } from "react";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { api } from "../../../api/client.js";
import { queryKeys, settingsQuery } from "../../../app/queries.js";
import { useLogout } from "../../../app/shell/use-logout.js";
import { ConfirmDialog, InlineError } from "../../../feedback/components/index.js";
import { needsConfirm } from "../../../feedback/confirm-policy.js";
import type { Failure } from "../../../feedback/types.js";
import { useT } from "../../../i18n/provider.js";
import { classifyAuthError, isPasswordIncorrectError } from "../../project-invitations/errors.js";
import { useCloudFeature } from "../../requirements/cloud-features.js";
import { SettingsRow, SettingsSection } from "../components/kit.js";
import { formatDay } from "../format.js";

const MIN_PASSWORD_LENGTH = 8;

/** 账号：当前登录的是谁、登录到什么时候、修改密码、退出登录。 */
export function AccountSection() {
  const t = useT();
  const text = t.settings.account;
  const settings = useQuery(settingsQuery).data;
  const session = settings?.session ?? null;
  const accountSecuritySupported = useCloudFeature("account_security_v1");
  const logout = useLogout();
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const logoutRef = useRef<HTMLButtonElement>(null);

  const runLogout = async () => {
    setLeaving(true);
    try {
      await logout();
    } finally {
      setLeaving(false);
    }
  };

  return (
    <SettingsSection id="account" description={text.description}>
      <SettingsRow anchor="current-user" title={text.currentTitle} description={text.currentDescription}>
        {session === null ? (
          <div className="flex items-center gap-3 max-md:flex-col max-md:items-stretch">
            <span className="text-small text-muted-foreground">{text.signedOut}</span>
            <Button size="sm" variant="primary" type="button" className="max-md:min-h-11 max-md:w-full" onClick={() => void navigate({ to: "/login" })}>
              {text.signIn}
            </Button>
          </div>
        ) : (
          <div className="flex items-center gap-3 max-md:flex-wrap">
            <Avatar size="lg">
              <AvatarFallback name={session.user.displayName} />
            </Avatar>
            <span className="flex min-w-0 flex-col leading-5">
              <span className="truncate text-body font-medium text-foreground" data-testid="settings-current-user">
                {session.user.displayName}
              </span>
              <span className="truncate text-caption text-subtle-foreground">{session.user.loginName}</span>
            </span>
            <span className="ml-auto text-caption text-subtle-foreground max-md:ml-0 max-md:basis-full">{text.expiresOn(formatDay(session.expiresAt))}</span>
          </div>
        )}
      </SettingsRow>

      {session !== null && accountSecuritySupported ? <ChangePasswordRow /> : null}

      {session === null ? null : (
        <SettingsRow anchor="logout" title={text.logoutTitle} description={text.logoutDescription}>
          <div>
            <Button
              ref={logoutRef}
              variant="danger-ghost"
              type="button"
              className="max-md:min-h-11 max-md:w-full"
              loading={leaving}
              data-testid="settings-logout"
              onClick={() => {
                if (needsConfirm("logout-requirements")) setConfirming(true);
                else void runLogout();
              }}
            >
              <LogOutIcon />
              {text.logout}
            </Button>
          </div>
        </SettingsRow>
      )}

      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        triggerRef={logoutRef}
        title={text.logoutConfirm.title}
        description={text.logoutConfirm.description}
        confirmLabel={text.logoutConfirm.confirm}
        onConfirm={() => void runLogout()}
      />
    </SettingsSection>
  );
}

function ChangePasswordRow() {
  const t = useT();
  const text = t.settings.account.password;
  const queryClient = useQueryClient();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [touched, setTouched] = useState(false);
  const [currentIncorrect, setCurrentIncorrect] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  const [changed, setChanged] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const missingCurrent = currentPassword === "";
  const newTooShort = newPassword.length < MIN_PASSWORD_LENGTH;
  const confirmMismatch = confirmPassword !== newPassword;

  const currentError = currentIncorrect
    ? text.currentIncorrect
    : touched && missingCurrent
      ? text.currentRequired
      : undefined;
  const newError = touched && newTooShort ? text.newTooShort : undefined;
  const confirmError = touched && confirmMismatch ? text.confirmMismatch : undefined;

  const submit = async () => {
    setTouched(true);
    setChanged(false);
    setCurrentIncorrect(false);
    setError(null);
    if (missingCurrent || newTooShort || confirmMismatch || submitting) return;
    setSubmitting(true);
    try {
      await api.changePassword({ currentPassword, newPassword });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setTouched(false);
      setChanged(true);
      await queryClient.invalidateQueries({ queryKey: queryKeys.settings });
    } catch (cause) {
      if (isPasswordIncorrectError(cause)) {
        setCurrentIncorrect(true);
      } else {
        setError(classifyAuthError(cause, t));
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <SettingsRow anchor="change-password" title={text.title} description={text.description}>
      <form
        className="flex max-w-80 flex-col gap-3 max-md:max-w-none"
        noValidate
        data-testid="settings-change-password"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <Field label={text.currentLabel} error={currentError}>
          <Input
            id="settings-current-password"
            type="password"
            autoComplete="current-password"
            data-testid="settings-current-password"
            value={currentPassword}
            onChange={(event) => {
              setCurrentPassword(event.target.value);
              if (currentIncorrect) setCurrentIncorrect(false);
              if (changed) setChanged(false);
              if (error !== null) setError(null);
            }}
          />
        </Field>
        <Field label={text.newLabel} hint={text.newHint} error={newError}>
          <Input
            id="settings-new-password"
            type="password"
            autoComplete="new-password"
            data-testid="settings-new-password"
            value={newPassword}
            onChange={(event) => {
              setNewPassword(event.target.value);
              if (changed) setChanged(false);
              if (error !== null) setError(null);
            }}
          />
        </Field>
        <Field label={text.confirmLabel} error={confirmError}>
          <Input
            id="settings-confirm-password"
            type="password"
            autoComplete="new-password"
            data-testid="settings-confirm-password"
            value={confirmPassword}
            onChange={(event) => {
              setConfirmPassword(event.target.value);
              if (changed) setChanged(false);
              if (error !== null) setError(null);
            }}
          />
        </Field>
        {error === null ? null : <InlineError kind={error.kind}>{error.message}</InlineError>}
        {changed ? (
          <p
            className="m-0 flex items-center gap-1.5 text-small text-success"
            role="status"
            data-testid="settings-password-changed"
          >
            <CircleCheckIcon aria-hidden="true" className="size-4 shrink-0" />
            <span>{text.changed}</span>
          </p>
        ) : null}
        <div>
          <Button
            type="submit"
            size="sm"
            variant="primary"
            className="max-md:min-h-11 max-md:w-full"
            loading={submitting}
            data-testid="settings-change-password-submit"
          >
            {text.submit}
          </Button>
        </div>
      </form>
    </SettingsRow>
  );
}
