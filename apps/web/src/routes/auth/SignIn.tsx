// /sign-in: email and password, after Supabase Studio's sign-in page.
// It is also Better Auth's OAuth login page (PAGES.signIn), so this is
// the sign-in step when an AI app connects to the MCP (Better Auth's OAuth
// login page): then the whole query goes to the server, which keeps only the
// signed part, and the answer is the approve page or the app itself.

import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type FormEvent, useEffect, useState } from "react";
import { APP_NAME } from "../../components/shell/brand.tsx";
import { authGet, authPost, go, type Redirect, rawSearch } from "../../lib/auth.ts";
import { AuthSplitLayout } from "./layouts.tsx";
import {
  check,
  emailError,
  Field,
  FormError,
  Logo,
  PasswordField,
  SubmitButton,
  useTitle,
} from "./parts.tsx";

export function SignIn() {
  useTitle("Sign in");
  const navigate = useNavigate();
  const search = new URLSearchParams(rawSearch());
  // Shown only; the server checks the signature.
  const forApp = search.has("sig");
  const setup = useQuery({
    queryKey: ["setup"],
    queryFn: () => authGet<{ needed: boolean }>("/setup"),
    staleTime: 0,
  });
  // A new Pragnatics has no accounts yet: make the first one.
  useEffect(() => {
    if (setup.data?.needed) void navigate({ to: "/setup", replace: true });
  }, [setup.data?.needed, navigate]);

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [forgot, setForgot] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const found = check({
      email: emailError(email),
      password: !password && "Password is required",
    });
    setErrors(found);
    if (Object.keys(found).length) return;
    setBusy(true);
    setFailed(null);
    try {
      const { redirect } = await authPost<Redirect>("/sign-in", {
        email,
        password,
        next: search.get("next") ?? "",
        oauthQuery: forApp ? rawSearch().slice(1) : "",
      });
      go(redirect);
    } catch (error) {
      setFailed((error as Error).message);
      setBusy(false);
    }
  };

  return (
    <AuthSplitLayout
      logo={<Logo />}
      heading={forApp ? "Connect an app" : "Welcome back"}
      subheading={
        forApp
          ? `An app is asking to read your ${APP_NAME} stats. Sign in to choose what it may see.`
          : "Sign in to your account"
      }
    >
      <form noValidate method="POST" className="flex flex-col gap-4" onSubmit={submit}>
        <Field
          label="Email"
          type="email"
          autoComplete="username"
          placeholder="you@example.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          error={errors.email}
          disabled={busy}
          autoFocus
        />
        <PasswordField
          label="Password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          error={errors.password}
          disabled={busy}
          labelAside={
            <button
              type="button"
              className="text-sm text-foreground-lighter hover:text-foreground-light"
              aria-expanded={forgot}
              onClick={() => setForgot((f) => !f)}
            >
              Forgot password?
            </button>
          }
          after={
            forgot ? (
              <p className="text-sm text-foreground-light leading-normal">
                Ask an admin of this {APP_NAME} to set a new password for you. You'll choose your
                own when you next sign in.
              </p>
            ) : null
          }
        />
        <SubmitButton loading={busy}>Sign in</SubmitButton>
        <FormError title="Could not sign in" message={failed} />
      </form>
    </AuthSplitLayout>
  );
}
