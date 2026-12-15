// /approve?…: an AI app asks to read some of your projects (OAuth consent),
// outside the shell like the sign-in screens. Better Auth sends the browser
// here with a signed query; the screen sends that query on unchanged
// (rawSearch) and keeps the `oauthQuery` it gets back for the decision.
//
//   GET  /api/approve?QUERY  → { app, returnHost, email, projects, oauthQuery }
//   POST /api/approve  { oauthQuery, decision: "approve" | "deny", projects: "all" | [IDs] }
//                            → { redirect }: back to the app, with a code or a refusal
//
// Refusals: 401 → /sign-in with the same
// query; 400 approval_expired → the message, no form; 403
// password_change_required → its `redirect` (GET) or ask GET again (POST);
// 400 "Choose at least one project." → under the projects.
//
// Not api(): its 401 jump to sign-in drops the query this screen must keep.

import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CornerDownLeft, Eye, TriangleAlert } from "lucide-react";
import { type FormEvent, useState } from "react";
import { APP_NAME } from "../../components/shell/brand.tsx";
import { go, rawSearch, safeNext } from "../../lib/auth.ts";
import { Button } from "../../ui/supabase/src/components/Button/Button.tsx";
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "../../ui/supabase/src/components/shadcn/ui/alert.tsx";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { ProjectsField, type Scope } from "../account-parts.tsx";
import { AuthCardLayout } from "./layouts.tsx";
import { FormError, Logo, SubmitButton, useTitle } from "./parts.tsx";

/** GET /api/approve. */
interface ApprovalInfo {
  app: { clientId: string; name: string; uri: string | null };
  /** Where the app sends the person back (from its redirect_uri). The name is the app's own choice. */
  returnHost: string;
  email: string;
  projects: { id: string; name: string; slug: string }[];
  /** The signed part of the query, sent back with the decision. */
  oauthQuery: string;
}

type Loaded =
  | { kind: "ok"; info: ApprovalInfo }
  | { kind: "expired"; message: string }
  /** The browser is going to sign in or to change its password. */
  | { kind: "leaving" };

const CHOOSE = "Choose at least one project.";

async function call(
  method: "GET" | "POST",
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const response = await fetch(method === "GET" ? `/api/approve${rawSearch()}` : "/api/approve", {
    method,
    credentials: "same-origin",
    headers: {
      accept: "application/json",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  return { status: response.status, json };
}

const errorText = (json: Record<string, unknown> | null, status: number) =>
  typeof json?.error === "string"
    ? json.error
    : status >= 500
      ? "The server could not answer. Try again in a minute."
      : `The server answered ${status}.`;

/** Signed out: sign in with this same query, then the app's sign-in comes back here. */
const toSignIn = () => go(`/sign-in${rawSearch()}`);

async function load(): Promise<Loaded> {
  const { status, json } = await call("GET");
  if (status === 401) {
    toSignIn();
    return { kind: "leaving" };
  }
  if (status === 400 && json?.code === "approval_expired")
    return { kind: "expired", message: errorText(json, status) };
  if (status === 403 && json?.code === "password_change_required") {
    go(safeNext(typeof json.redirect === "string" ? json.redirect : "/change-password"));
    return { kind: "leaving" };
  }
  if (status !== 200 || !json) throw new Error(errorText(json, status));
  return { kind: "ok", info: json as unknown as ApprovalInfo };
}

export function Approve() {
  useTitle("Approve an app");
  const approval = useQuery({
    queryKey: ["approve", rawSearch()],
    queryFn: load,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const loaded = approval.data;

  if (loaded?.kind === "ok")
    return <ApproveForm info={loaded.info} onAskAgain={() => void approval.refetch()} />;

  if (loaded?.kind === "expired" || approval.isError)
    return (
      <AuthCardLayout
        logo={<Logo />}
        heading="Approve an app"
        subheading={`An app asked to read your ${APP_NAME} stats.`}
      >
        <div className="flex flex-col gap-4">
          {loaded?.kind === "expired" ? (
            <Alert variant="destructive">
              <TriangleAlert />
              <AlertTitle>This link has expired</AlertTitle>
              <AlertDescription>{loaded.message}</AlertDescription>
            </Alert>
          ) : (
            <>
              <FormError
                title="Could not load the approval"
                message={approval.error?.message ?? null}
                above
              />
              <Button
                type="button"
                variant="default"
                size="large"
                block
                onClick={() => void approval.refetch()}
              >
                Try again
              </Button>
            </>
          )}
        </div>
      </AuthCardLayout>
    );

  // Loading, or on the way to sign in or to change the password.
  return (
    <AuthCardLayout
      logo={<Logo />}
      heading="Connect an app"
      subheading={`An app is asking to read your ${APP_NAME} stats.`}
    >
      <div className="flex flex-col gap-3" aria-busy>
        <Skeleton className="h-20 w-full rounded-md" />
        <Skeleton className="h-16 w-full rounded-md" />
        <Skeleton className="h-10 w-full rounded-md" />
      </div>
    </AuthCardLayout>
  );
}

function ApproveForm({ info, onAskAgain }: { info: ApprovalInfo; onAskAgain: () => void }) {
  const [scope, setScope] = useState<Scope>(info.projects.length ? "some" : "all");
  const [picked, setPicked] = useState<string[]>(() =>
    info.projects.length === 1 && info.projects[0] ? [info.projects[0].id] : [],
  );
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [projectsError, setProjectsError] = useState<string | undefined>();
  const [expired, setExpired] = useState<string | null>(null);

  const decide = async (decision: "approve" | "deny") => {
    if (busy) return;
    setFailed(null);
    setProjectsError(undefined);
    if (decision === "approve" && scope === "some" && !picked.length) {
      setProjectsError(CHOOSE);
      return;
    }
    setBusy(decision);
    try {
      const { status, json } = await call("POST", {
        oauthQuery: info.oauthQuery,
        decision,
        ...(decision === "approve" ? { projects: scope === "all" ? "all" : picked } : {}),
      });
      if (status === 200 && typeof json?.redirect === "string") {
        // Exactly where the API says: back to the app, with a code or the refusal.
        window.location.assign(json.redirect);
        return; // Stays busy while the browser leaves.
      }
      setBusy(null);
      if (status === 401) return toSignIn();
      if (status === 400 && json?.code === "approval_expired")
        return setExpired(errorText(json, status));
      // POST has no redirect for this: GET answers with it, and the screen goes there.
      if (status === 403 && json?.code === "password_change_required") return onAskAgain();
      const message = errorText(json, status);
      if (status === 400 && message === CHOOSE) {
        setScope("some");
        return setProjectsError(message);
      }
      setFailed(message);
    } catch {
      setBusy(null);
      setFailed("Could not reach the server. Check the connection and try again.");
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void decide("approve");
  };

  if (expired)
    return (
      <AuthCardLayout
        logo={<Logo />}
        heading="Approve an app"
        subheading={`Signed in as ${info.email}`}
      >
        <Alert variant="destructive">
          <TriangleAlert />
          <AlertTitle>This link has expired</AlertTitle>
          <AlertDescription>{expired}</AlertDescription>
        </Alert>
      </AuthCardLayout>
    );

  return (
    <AuthCardLayout
      logo={<Logo />}
      heading={`Let ${info.app.name} read your stats?`}
      subheading={`Signed in as ${info.email}`}
      footer={
        <p className="text-xs text-foreground-lighter leading-normal">
          You can change or remove this approval at any time on{" "}
          <Link to="/account" className="underline hover:text-foreground-light">
            your account page
          </Link>
          .
        </p>
      }
    >
      <form noValidate className="flex flex-col gap-5" onSubmit={submit}>
        <ul className="flex flex-col divide-y divide-default rounded-md border border-default bg-surface-100 text-sm">
          <li className="flex items-start gap-3 px-3 py-2.5">
            <Eye size={16} aria-hidden className="mt-0.5 shrink-0 text-foreground-lighter" />
            <span className="text-foreground-light leading-normal">
              It can <span className="text-foreground">only read</span> stats. It can never change
              anything in {APP_NAME}.
            </span>
          </li>
          <li className="flex items-start gap-3 px-3 py-2.5">
            <CornerDownLeft
              size={16}
              aria-hidden
              className="mt-0.5 shrink-0 text-foreground-lighter"
            />
            <span className="min-w-0 text-foreground-light leading-normal">
              Afterwards you go back to{" "}
              <span className="break-all font-mono text-foreground">{info.returnHost}</span>.
              {info.app.uri && (
                <span className="block break-all text-xs text-foreground-lighter">
                  The app gives its site as {info.app.uri}
                </span>
              )}
            </span>
          </li>
        </ul>
        <Alert variant="warning">
          <TriangleAlert />
          <AlertTitle>Only approve apps you started connecting yourself.</AlertTitle>
          <AlertDescription>
            An app picks its own name. If you didn't just add {APP_NAME} to an app, choose Deny.
          </AlertDescription>
        </Alert>
        <ProjectsField
          scope={scope}
          onScope={(s) => {
            setScope(s);
            setProjectsError(undefined);
          }}
          picked={picked}
          onPicked={(p) => {
            setPicked(p);
            setProjectsError(undefined);
          }}
          projects={info.projects}
          error={projectsError}
          disabled={busy !== null}
        />
        {!info.projects.length && (
          <p className="-mt-3 text-sm text-foreground-lighter">
            You aren't in any project yet. It sees the projects you get later.
          </p>
        )}
        <div className="flex flex-col gap-3">
          <SubmitButton loading={busy === "approve"}>Approve</SubmitButton>
          <Button
            type="button"
            variant="default"
            size="large"
            block
            loading={busy === "deny"}
            disabled={busy !== null}
            onClick={() => void decide("deny")}
          >
            Deny
          </Button>
        </div>
        <FormError title="Could not save your answer" message={failed} />
      </form>
    </AuthCardLayout>
  );
}
