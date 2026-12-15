// /setup: the first account on a new Pragnatics, which becomes its admin.
// Only while no account exists (the server checks); it needs the one-time
// setup code from the server log or `pnpm cli setup-code`. After Supabase
// Studio's sign-up page.

import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type FormEvent, useEffect, useState } from "react";
import { APP_NAME } from "../../components/shell/brand.tsx";
import { authGet, authPost, go, PASSWORD, type Redirect } from "../../lib/auth.ts";
import { AuthSplitLayout } from "./layouts.tsx";
import { check, emailError, Field, FormError, Logo, SubmitButton, useTitle } from "./parts.tsx";
import { NewPassword, passwordError } from "./password.tsx";

export function Setup() {
  useTitle("Set up");
  const navigate = useNavigate();
  const setup = useQuery({
    queryKey: ["setup"],
    queryFn: () => authGet<{ needed: boolean }>("/setup"),
    staleTime: 0,
  });
  // Already set up: sign in instead.
  useEffect(() => {
    if (setup.data && !setup.data.needed) void navigate({ to: "/sign-in", replace: true });
  }, [setup.data, navigate]);

  const [form, setForm] = useState({ code: "", name: "", email: "", password: "" });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (name: keyof typeof form) => (e: { target: { value: string } }) =>
    setForm((f) => ({ ...f, [name]: e.target.value }));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const found = check({
      code: !form.code.trim() && "Setup code is required",
      name: !form.name.trim() && "Name is required",
      email: emailError(form.email),
      password: passwordError(form.password),
    });
    setErrors(found);
    if (Object.keys(found).length) return;
    setBusy(true);
    setFailed(null);
    try {
      go((await authPost<Redirect>("/setup", form)).redirect);
    } catch (error) {
      setFailed((error as Error).message);
      setBusy(false);
    }
  };

  return (
    <AuthSplitLayout
      logo={<Logo />}
      heading={`Set up ${APP_NAME}`}
      subheading="Create the first account. It becomes the admin and can see every project."
    >
      <form noValidate method="POST" className="flex flex-col gap-4" onSubmit={submit}>
        <Field
          label="Setup code"
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          className="font-mono"
          value={form.code}
          onChange={set("code")}
          error={errors.code}
          disabled={busy}
          autoFocus
          description={
            <>
              In the server log (Docker:{" "}
              <code className="font-mono text-xs text-foreground-light">
                docker compose logs api | grep "setup code"
              </code>
              ), or run{" "}
              <code className="font-mono text-xs text-foreground-light">pnpm cli setup-code</code>{" "}
              on the server.
            </>
          }
        />
        <Field
          label="Your name"
          autoComplete="name"
          maxLength={100}
          value={form.name}
          onChange={set("name")}
          error={errors.name}
          disabled={busy}
        />
        <Field
          label="Email"
          type="email"
          autoComplete="username"
          placeholder="you@example.com"
          value={form.email}
          onChange={set("email")}
          error={errors.email}
          disabled={busy}
        />
        <NewPassword
          value={form.password}
          onChange={set("password")}
          error={errors.password}
          disabled={busy}
          maxLength={PASSWORD.max}
        />
        <SubmitButton loading={busy}>Create admin account</SubmitButton>
        <FormError title="Could not create the account" message={failed} />
      </form>
    </AuthSplitLayout>
  );
}
