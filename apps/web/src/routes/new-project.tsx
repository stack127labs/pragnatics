// /new: make a project (POST /api/projects). Outside the project shell,
// after Supabase Studio's "new project" page: a small top bar, then one form
// card. Admins and managers can make projects; anyone else sees why not.
// With no projects, / comes here; if the person is added to a project
// meanwhile, they go to it. After Create, step 2 adds a connector
// (connectors/setup.tsx).

import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { FolderPlus, Globe, Lock } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { GitHubIcon } from "../components/brand-icons.tsx";
import { CardCheck, ChoiceGroup, ChoiceItem } from "../components/choice.tsx";
import { BrandMark, Wordmark } from "../components/shell/brand.tsx";
import { TimeZoneField } from "../components/time-zone-field.tsx";
import { api, type Project } from "../lib/api.ts";
import { useCanCreateProject } from "../lib/me.ts";
import { homeSection } from "../lib/nav.ts";
import { projectsQuery } from "../lib/projects.ts";
import { queryClient } from "../lib/query.ts";
import { browserTimeZone } from "../lib/time-zones.ts";
import { Button } from "../ui/supabase/src/components/Button/Button.tsx";
import { Skeleton } from "../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../ui/supabase/src/lib/utils/cn.ts";
import { EmptyStatePresentational } from "../ui/supabase/ui-patterns/src/EmptyStatePresentational/index.tsx";
import { Field, FormError, useTitle } from "./auth/parts.tsx";

type ProjectType = Project["type"];

const TYPES: { value: ProjectType; label: string; line: string; icon: ReactNode }[] = [
  {
    value: "website",
    label: "Website",
    line: "Visitors, pages, sources and search.",
    icon: <Globe size={20} strokeWidth={1.5} />,
  },
  {
    value: "github",
    label: "GitHub",
    line: "Stars, traffic, issues and releases.",
    icon: <GitHubIcon size={18} />,
  },
];

export function NewProject() {
  useTitle("New project");
  const canCreate = useCanCreateProject();
  const projects = useQuery(projectsQuery).data?.projects;
  // Set while this screen makes a project, so it goes to step 2, not the project.
  const creating = useRef(false);
  useFollowFirstProject(projects, creating);

  return (
    <div className="min-h-svh bg-background">
      <TopBar projects={projects ?? []} />
      <main
        className="mx-auto w-full max-w-2xl px-4 pt-4 md:pt-12"
        style={{ paddingBottom: "calc(var(--safe-bottom) + 24px)" }}
      >
        {canCreate === undefined ? (
          <Skeleton className="h-[480px] w-full rounded-lg" />
        ) : canCreate ? (
          <CreateForm creating={creating} />
        ) : (
          <EmptyStatePresentational
            icon={projects?.length ? Lock : FolderPlus}
            title={projects?.length ? "You can't create projects" : "No projects yet"}
            description={
              projects?.length
                ? "Only admins and managers can create projects."
                : "You're not in any project yet. Ask an admin to add you."
            }
          >
            <Link
              to="/account"
              className="text-sm text-foreground-light underline underline-offset-4"
            >
              Account
            </Link>
          </EmptyStatePresentational>
        )}
      </main>
    </div>
  );
}

/**
 * Opened with no projects: once one appears (the list refetches on focus),
 * go to it. Someone who already has projects stays here.
 */
function useFollowFirstProject(
  projects: Project[] | undefined,
  creating: { readonly current: boolean },
) {
  const navigate = useNavigate();
  const startedEmpty = useRef<boolean | null>(null);
  useEffect(() => {
    if (!projects) return;
    if (startedEmpty.current === null) startedEmpty.current = projects.length === 0;
    const [first] = projects;
    if (startedEmpty.current && first && !creating.current) {
      void navigate({
        to: "/p/$slug/$section",
        params: { slug: first.slug, section: homeSection(first.type) },
        replace: true,
      });
    }
  }, [projects, navigate, creating]);
}

function TopBar({ projects }: { projects: Project[] }) {
  const { from } = useSearch({ from: "/new" });
  const back = projects.find((p) => p.slug === from) ?? projects[0];
  return (
    <FlowTopBar>
      {back && (
        <Button asChild variant="default" className="ml-auto">
          <Link
            to="/p/$slug/$section"
            params={{ slug: back.slug, section: homeSection(back.type) }}
          >
            Cancel
          </Link>
        </Button>
      )}
    </FlowTopBar>
  );
}

/** The small top bar of the screens outside the shell: mark, name, and an action on the right. */
export function FlowTopBar({ children }: { children?: ReactNode }) {
  return (
    <header className="border-b bg-dash-sidebar pt-(--safe-top)">
      <div
        className="flex h-12 items-center gap-2"
        style={{
          paddingLeft: "max(16px, var(--safe-left))",
          paddingRight: "max(16px, var(--safe-right))",
        }}
      >
        <BrandMark />
        <Wordmark className="text-sm" />
        {children}
      </div>
    </header>
  );
}

function CreateForm({ creating }: { creating: { current: boolean } }) {
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const [type, setType] = useState<ProjectType>("website");
  const [timeZone, setTimeZone] = useState(browserTimeZone);
  const [nameError, setNameError] = useState<string>();
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    setNameError(trimmed ? undefined : "Name is required");
    if (!trimmed) return;
    setBusy(true);
    setFailed(null);
    creating.current = true;
    try {
      const made = await api<Project>("/projects", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: trimmed, type, timeZone }),
      });
      // The next step checks the list, so it must have the new project first.
      await queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey });
      // Step 2: add a connector (or skip to the project).
      await navigate({ to: "/new/connector", search: { project: made.slug } });
    } catch (error) {
      creating.current = false;
      setFailed((error as Error).message);
      setBusy(false);
    }
  };

  return (
    <form noValidate onSubmit={submit} className="rounded-lg border bg-surface-100 shadow-xs">
      <div className="rounded-t-lg border-b px-4 py-3 md:px-6 md:py-4">
        <h1 className="text-base text-foreground">Create a new project</h1>
        <p className="mt-1 text-sm text-foreground-lighter">
          A project holds the numbers for one website or a set of GitHub repos.
        </p>
      </div>

      <div className="flex flex-col gap-4 px-4 py-4 md:gap-6 md:px-6 md:py-6">
        <FormError title="Could not create the project" message={failed} />

        <Field
          label="Name"
          placeholder="My website"
          maxLength={100}
          value={name}
          onChange={(e) => setName(e.target.value)}
          error={nameError}
          disabled={busy}
          autoFocus
        />

        <fieldset className="flex flex-col gap-2 text-sm" disabled={busy}>
          <legend className="mb-2 text-foreground">Type</legend>
          <ChoiceGroup
            value={type}
            onValueChange={(v) => setType(v as ProjectType)}
            className="grid grid-cols-2 gap-3"
            aria-label="Type"
          >
            {TYPES.map((t) => (
              <TypeCard key={t.value} {...t} />
            ))}
          </ChoiceGroup>
          <p className="text-foreground-lighter">The type can't be changed later.</p>
        </fieldset>

        <TimeZoneField value={timeZone} onChange={setTimeZone} disabled={busy} />
      </div>

      <div className="sticky bottom-0 z-20 flex justify-end rounded-b-lg border-t bg-surface-100/95 px-4 pt-3 pb-[calc(0.75rem+var(--safe-bottom))] backdrop-blur-sm md:px-6 md:py-4">
        <Button
          type="submit"
          variant="primary"
          size="large"
          loading={busy}
          className="w-full md:w-auto"
        >
          Create project
        </Button>
      </div>
    </form>
  );
}

function TypeCard({ value, label, line, icon }: (typeof TYPES)[number]) {
  return (
    <ChoiceItem
      value={value}
      className={cn(
        "group relative flex flex-col items-start gap-2 rounded-md border border-strong bg-surface-200 p-3 text-left shadow-xs md:gap-3 md:p-4",
        "transition-colors hover:border-control-hover hover:bg-surface-300",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-control",
        "data-[state=checked]:border-brand-500 data-[state=checked]:bg-selection",
        "disabled:cursor-not-allowed disabled:opacity-50",
      )}
    >
      <span className="flex size-8 items-center justify-center rounded-md border bg-surface-100 text-foreground-light group-data-[state=checked]:text-foreground md:size-9">
        {icon}
      </span>
      <span className="flex flex-col gap-0.5">
        <span className="text-sm text-foreground">{label}</span>
        <span className="text-xs leading-snug text-foreground-lighter">{line}</span>
      </span>
      <CardCheck />
    </ChoiceItem>
  );
}
