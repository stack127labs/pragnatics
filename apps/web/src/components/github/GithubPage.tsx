// The frame every GitHub section page shares (routes/github/*.tsx):
//   GithubPage     the project from the address, the tab's title, and the
//                  same PageContainer as a website's section pages and a
//                  connector's page, so the header sits in the same place
//   GithubSection  the header (title, range, Repo menu, period line, notes)
//                  and, instead of the page's body, one calm card when the
//                  project has no repos (nothing is asked of the API then) or
//                  when its repos didn't load
// The page's body (OverviewBody, ReachBody, …) is the same component a
// repo's own page shows in its tabs (routes/github/repo.tsx); it puts the
// header at its top with `top(meta)`, so the notes come from its answers.

import { useParams } from "@tanstack/react-router";
import { type ComponentType, type ReactNode, useEffect } from "react";
import type { Project } from "../../lib/api.ts";
import type { GithubMeta, GithubRequestParams } from "../../lib/github-page.ts";
import { useProjects } from "../../lib/projects.ts";
import { Card } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { PageContainer } from "../../ui/supabase/ui-patterns/src/PageContainer/index.tsx";
import { Failed } from "../dashboard/Failed.tsx";
import { APP_NAME } from "../shell/brand.tsx";
import { GithubEmptyRepos, GithubHeader } from "./GithubHeader.tsx";
import type { useGithubSection } from "./use-github-section.ts";

export function GithubPage({
  title,
  screen: Screen,
}: {
  title: string;
  screen: ComponentType<{ project: Project }>;
}) {
  const { slug } = useParams({ strict: false });
  const project = useProjects().find((p) => p.slug === slug);
  useEffect(() => {
    if (project) document.title = `${title} · ${project.name} · ${APP_NAME}`;
  }, [project, title]);
  if (!project) return null;
  return (
    <PageContainer
      size="large"
      className="px-4 py-6 md:px-6 md:py-10 xl:px-10 animate-in fade-in-0 duration-150 motion-reduce:animate-none"
    >
      <Screen key={project.id} project={project} />
    </PageContainer>
  );
}

/** Puts the page's header (or nothing, on a repo's page) at the body's top. */
export type GithubTop = (meta: GithubMeta | undefined) => ReactNode;

/** What a GitHub page body needs: whose numbers, which days, how to show them. */
export interface GithubBodyProps {
  project: Project;
  params: Pick<GithubRequestParams, "repo" | "from" | "to">;
  /** One repo in view: unique visitors and cloners can show. */
  singleRepo: boolean;
  /** Two or more repos in view: rows name their repo. */
  multiRepo: boolean;
  /** The current UTC year: dates in it leave the year out. */
  year: string;
  /** owner/name by connector ID. */
  repoNames: Record<string, string>;
  /** Ask the API (false while the project's repos are still unknown). */
  enabled: boolean;
  top: GithubTop;
  /** The period line's words, for screen readers on the top card. */
  periodLabel: string;
}

export const bodyClass = "@container flex flex-col gap-4";

export function GithubSection({
  project,
  title,
  gh,
  children,
}: {
  project: Project;
  title: string;
  gh: ReturnType<typeof useGithubSection>;
  children: (top: GithubTop) => ReactNode;
}) {
  const top: GithubTop = (meta) => (
    <GithubHeader
      title={title}
      range={gh.range}
      repo={gh.repo}
      from={gh.from}
      to={gh.to}
      meta={meta}
      projectSlug={project.slug}
    />
  );
  if (gh.connectors.isError && !gh.loaded)
    return (
      <div className={bodyClass}>
        {top(undefined)}
        <Card className="px-4 py-6">
          <Failed
            what="the project's repos"
            error={gh.connectors.error}
            onRetry={() => void gh.connectors.refetch()}
          />
        </Card>
      </div>
    );
  if (gh.loaded && !gh.repos.length)
    return (
      <div className={bodyClass}>
        {top(undefined)}
        <GithubEmptyRepos project={project} />
      </div>
    );
  return <>{children(top)}</>;
}
