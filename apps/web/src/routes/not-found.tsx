// Not found: any address the app doesn't know, an unknown project slug or
// section, and a step-2 link to a project the person can't see. Signed in, it
// shows inside the shell (of the project in the address when it is one of
// theirs, else the project last open; a plain top bar with no project).
// Signed out, it shows as one card like the approve screen. No redirects.

import { queryOptions, useQuery } from "@tanstack/react-query";
import { Link, useLocation } from "@tanstack/react-router";
import { MapPinOff } from "lucide-react";
import { lazy, Suspense, useEffect } from "react";
import type { Project } from "../lib/api.ts";
import { screenTitle } from "../lib/auth.ts";
import { projectsQuery, useLastProject, useProjects } from "../lib/projects.ts";
import { queryClient } from "../lib/query.ts";
import { Button } from "../ui/supabase/src/components/Button/Button.tsx";
import { EmptyStatePresentational } from "../ui/supabase/ui-patterns/src/EmptyStatePresentational/index.tsx";
import { PageContainer } from "../ui/supabase/ui-patterns/src/PageContainer/index.tsx";
import { AuthCardLayout } from "./auth/layouts.tsx";
import { Logo } from "./auth/parts.tsx";

// The shell loads only for someone signed in; signed out, this page stays as light as sign-in.
const shell = () => import("../components/shell/AppShell.tsx");
const Shell = lazy(() => shell().then((m) => ({ default: m.Shell })));
const SimpleShell = lazy(() => shell().then((m) => ({ default: m.SimpleShell })));

const TITLE = "Page not found";
const LINE = "There's nothing at this address.";

// Whether someone is signed in, without the API helper's jump to the sign-in
// screen on a 401: a Not found page stays where it is. Always asked again (a
// cached project list may outlive the session); a signed-in answer fills the
// project list, so the shell shows at once. A failed call (offline, a bad
// answer) shows the signed-out page, which still has Go home.
const sessionQuery = queryOptions({
  queryKey: ["not-found-session"],
  queryFn: async () => {
    try {
      const response = await fetch("/api/projects", {
        credentials: "same-origin",
        headers: { accept: "application/json" },
      });
      if (!response.ok) return false;
      queryClient.setQueryData(
        projectsQuery.queryKey,
        (await response.json()) as { projects: Project[] },
      );
      return true;
    } catch {
      return false;
    }
  },
  retry: false,
  staleTime: 0,
  gcTime: 0,
});

export function NotFound() {
  useEffect(() => {
    document.title = screenTitle(TITLE);
  }, []);
  const signedIn = useQuery(sessionQuery).data;
  // Blank while it checks (one quick call), like the other screens while their routes load.
  if (signedIn === undefined) return null;
  return signedIn ? <SignedIn /> : <SignedOut />;
}

function SignedIn() {
  const slug = useLocation({ select: (l) => /^\/p\/([^/]+)/.exec(l.pathname)?.[1] });
  const inAddress = useProjects().find((p) => p.slug === slug);
  const last = useLastProject();
  const project = inAddress ?? last;
  const body = (
    <PageContainer
      size="large"
      className="px-4 py-6 md:px-6 md:py-12 xl:px-10 animate-in fade-in-0 duration-150 motion-reduce:animate-none"
    >
      <EmptyStatePresentational icon={MapPinOff} title={TITLE} description={LINE}>
        <Button asChild variant="primary">
          <Link to="/">Go home</Link>
        </Button>
      </EmptyStatePresentational>
    </PageContainer>
  );
  return (
    <Suspense fallback={null}>
      {project ? (
        <Shell project={project} section="">
          {body}
        </Shell>
      ) : (
        <SimpleShell>{body}</SimpleShell>
      )}
    </Suspense>
  );
}

function SignedOut() {
  return (
    <AuthCardLayout heading={TITLE} subheading={LINE} logo={<Logo />}>
      <Button asChild variant="primary" size="large" block>
        <Link to="/">Go home</Link>
      </Button>
    </AuthCardLayout>
  );
}
