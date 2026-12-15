// /change-password?next=…: a new password, checked against the current one
// (POST /api/account/password). After signing in with a starting password the
// API sends people here, and until it is changed every other /api call answers
// 403 "password_change_required", which also comes here (lib/api.ts). Anyone
// signed in can open it later to change their password; then it has a Cancel
// link. With a starting password there is also "Keep my current password",
// which turns the fields off and only clears the must-change flag
// ({"keep": true}). On success the browser goes to `next` when it is one of Pragnatics' own
// screens, else the home screen (/). After Supabase Studio's sign-in pages.

import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useId, useState } from "react";
import { api } from "../../lib/api.ts";
import { go, PASSWORD, rawSearch, safeNext } from "../../lib/auth.ts";
import { meQuery } from "../../lib/me.ts";
import { queryClient } from "../../lib/query.ts";
import { Checkbox } from "../../ui/supabase/src/components/shadcn/ui/checkbox.tsx";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { AuthSplitLayout } from "./layouts.tsx";
import {
  check,
  FooterLine,
  FormError,
  Logo,
  PasswordField,
  SubmitButton,
  useTitle,
} from "./parts.tsx";
import { NewPassword, passwordError } from "./password.tsx";

export function ChangePassword() {
  const me = useQuery(meQuery);
  const forced = me.data?.mustChangePassword === true;
  useTitle(forced ? "Set your own password" : "Change password");
  const next = safeNext(new URLSearchParams(rawSearch()).get("next"));

  const [form, setForm] = useState({ currentPassword: "", newPassword: "" });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [keep, setKeep] = useState(false);
  const keepId = useId();
  const keeping = forced && keep;
  const set = (name: keyof typeof form) => (e: { target: { value: string } }) =>
    setForm((f) => ({ ...f, [name]: e.target.value }));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const found = keeping
      ? {}
      : check({
          currentPassword: !form.currentPassword && "Current password is required",
          newPassword:
            passwordError(form.newPassword) ||
            (form.newPassword === form.currentPassword &&
              "Choose a password different from the current one"),
        });
    setErrors(found);
    if (Object.keys(found).length) return;
    setBusy(true);
    setFailed(null);
    try {
      await api<{ ok: true }>("/account/password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(keeping ? { keep: true } : form),
      });
      await queryClient.invalidateQueries({ queryKey: meQuery.queryKey });
      go(next);
    } catch (error) {
      setFailed((error as Error).message);
      setBusy(false);
    }
  };

  if (me.isPending)
    return (
      <AuthSplitLayout logo={<Logo />} heading="Change password" subheading="Loading…">
        <div className="flex flex-col gap-4" aria-busy>
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      </AuthSplitLayout>
    );

  return (
    <AuthSplitLayout
      logo={<Logo />}
      heading={forced ? "Set your own password" : "Change password"}
      subheading={
        forced
          ? "You signed in with a password someone else set for you. Choose your own, or keep this one."
          : `Signed in as ${me.data?.email ?? "you"}. Other devices are signed out after the change.`
      }
    >
      <div className="flex flex-col gap-6">
        <form noValidate method="POST" className="flex flex-col gap-4" onSubmit={submit}>
          {forced && (
            <label
              htmlFor={keepId}
              className="flex cursor-pointer items-start gap-3 rounded-md border border-default bg-surface-100 px-4 py-3"
            >
              <Checkbox
                id={keepId}
                checked={keep}
                onCheckedChange={(v) => {
                  setKeep(v === true);
                  setErrors({});
                }}
                disabled={busy}
                className="mt-0.5"
              />
              <span className="flex flex-col gap-0.5">
                <span className="text-sm text-foreground">Keep my current password</span>
                <span className="text-sm text-foreground-lighter">
                  Continue with the password you just signed in with.
                </span>
              </span>
            </label>
          )}
          <PasswordField
            label="Current password"
            autoComplete="current-password"
            value={form.currentPassword}
            onChange={set("currentPassword")}
            error={errors.currentPassword}
            disabled={busy || keeping}
            autoFocus
          />
          <NewPassword
            label="New password"
            value={form.newPassword}
            onChange={set("newPassword")}
            error={errors.newPassword}
            disabled={busy || keeping}
            maxLength={PASSWORD.max}
          />
          <SubmitButton loading={busy}>
            {keeping
              ? "Continue with this password"
              : forced
                ? "Save and continue"
                : "Save password"}
          </SubmitButton>
          <FormError title="Could not change the password" message={failed} />
        </form>
        {!forced && (
          <FooterLine text="Keep your current password?">
            <a href={next}>Cancel</a>
          </FooterLine>
        )}
      </div>
    </AuthSplitLayout>
  );
}
