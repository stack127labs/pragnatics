// A connector's own data (/p/SLUG/connectors/ID). Website analytics
// connectors (Umami, GA4, the Pragnatics script) get their page (routes/analytics/page.tsx), Bing
// and Search Console their own (routes/bing/page.tsx, routes/gsc/page.tsx),
// ad networks theirs (routes/ads/page.tsx), GitHub repos theirs
// (routes/github/repo.tsx), each loaded with the chart code only when needed.
// Any other type keeps a placeholder. The route has already checked the
// project uses the connector.

import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { Unplug } from "lucide-react";
import { lazy, Suspense, useEffect } from "react";
import { ConnectorIcon } from "../components/brand-icons.tsx";
import { APP_NAME } from "../components/shell/brand.tsx";
import { connectorsQuery, isAd, isAnalytics, serviceName } from "../lib/connectors.ts";
import { findSection, homeSection } from "../lib/nav.ts";
import {
  loadAdsPage,
  loadAnalyticsPage,
  loadBingPage,
  loadGithubRepoPage,
  loadGscPage,
} from "../lib/preload.ts";
import { useProjects } from "../lib/projects.ts";
import { Button } from "../ui/supabase/src/components/Button/Button.tsx";
import { Card } from "../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Skeleton } from "../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { EmptyStatePresentational } from "../ui/supabase/ui-patterns/src/EmptyStatePresentational/index.tsx";
import { PageContainer } from "../ui/supabase/ui-patterns/src/PageContainer/index.tsx";

const AnalyticsPage = lazy(() => loadAnalyticsPage().then((m) => ({ default: m.AnalyticsPage })));
const BingPage = lazy(() => loadBingPage().then((m) => ({ default: m.BingPage })));
const GscPage = lazy(() => loadGscPage().then((m) => ({ default: m.GscPage })));
const AdsPage = lazy(() => loadAdsPage().then((m) => ({ default: m.AdsPage })));
const GithubRepoPage = lazy(() =>
  loadGithubRepoPage().then((m) => ({ default: m.GithubRepoPage })),
);

/** Instant skeleton shown while a connector screen chunk or connector metadata loads. */
function ConnectorPageSkeleton({ title }: { title?: string }) {
  return (
    <div className="@container flex flex-col gap-4" aria-busy>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1.5">
          {title ? (
            <h1 className="text-2xl tracking-tight text-foreground">{title}</h1>
          ) : (
            <Skeleton className="h-8 w-44" />
          )}
          <Skeleton className="h-4 w-36" />
        </div>
        <div className="flex items-center gap-2">
          <Skeleton className="h-8 w-44" />
          <Skeleton className="h-8 w-28" />
        </div>
      </div>
      <Card>
        <div className="grid grid-cols-2 gap-px border-b bg-border @min-[560px]:grid-cols-4">
          {Array.from({ length: 4 }, (_, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: skeleton placeholders have no identity
            <div key={i} className="flex flex-col gap-2 bg-surface-100 p-3">
              <Skeleton className="h-3 w-20" />
              <Skeleton className="h-6 w-24" />
              <Skeleton className="h-3 w-16" />
            </div>
          ))}
        </div>
        <div className="p-3">
          <Skeleton className="h-[260px] w-full" />
        </div>
      </Card>
      <div className="grid grid-cols-1 gap-4 @min-[680px]:grid-cols-2">
        <Card className="p-4">
          <Skeleton className="mb-3 h-4 w-28" />
          <div className="flex flex-col gap-2">
            {Array.from({ length: 6 }, (_, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: skeleton placeholders have no identity
              <Skeleton key={i} className="h-7 w-full" />
            ))}
          </div>
        </Card>
        <Card className="p-4">
          <Skeleton className="mb-3 h-4 w-28" />
          <div className="flex flex-col gap-2">
            {Array.from({ length: 6 }, (_, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: skeleton placeholders have no identity
              <Skeleton key={i} className="h-7 w-full" />
            ))}
          </div>
        </Card>
      </div>
    </div>
  );
}

export function ConnectorData() {
  const { slug, connectorId } = useParams({ strict: false });
  const project = useProjects().find((p) => p.slug === slug);
  const { data } = useQuery({ ...connectorsQuery(project?.id ?? ""), enabled: !!project });
  const summary = project?.connectors?.find((c) => c.id === connectorId);
  const connector = data?.connectors.find((c) => c.id === connectorId);

  useEffect(() => {
    const shown = connector ?? summary;
    if (project && shown) document.title = `${shown.name} · ${project.name} · ${APP_NAME}`;
  }, [project, connector, summary]);

  if (!project) return null;
  if (!data) {
    return (
      <PageContainer
        key={connectorId}
        size="large"
        className="px-4 py-6 md:px-6 md:py-10 xl:px-10 animate-in fade-in-0 duration-150 motion-reduce:animate-none"
      >
        <ConnectorPageSkeleton title={summary?.name} />
      </PageContainer>
    );
  }
  // Removed from the project after the page opened (another tab, another
  // person): the list no longer has it.
  if (!connector) {
    return (
      <PageContainer
        size="large"
        className="px-4 py-6 md:px-6 md:py-12 xl:px-10 animate-in fade-in-0 duration-150 motion-reduce:animate-none"
      >
        <EmptyStatePresentational
          icon={Unplug}
          title="Connector removed"
          description={`This connector is no longer in ${project.name}.`}
        >
          <Button asChild variant="primary">
            <Link
              to="/p/$slug/$section"
              params={{ slug: project.slug, section: homeSection(project.type) }}
            >
              Go to {findSection(project.type, homeSection(project.type))?.label}
            </Link>
          </Button>
        </EmptyStatePresentational>
      </PageContainer>
    );
  }
  if (
    isAnalytics(connector.type) ||
    isAd(connector.type) ||
    connector.type === "bing" ||
    connector.type === "gsc" ||
    connector.type === "github"
  ) {
    return (
      <PageContainer
        key={connector.id}
        size="large"
        className="px-4 py-6 md:px-6 md:py-10 xl:px-10 animate-in fade-in-0 duration-150 motion-reduce:animate-none"
      >
        <Suspense fallback={<ConnectorPageSkeleton title={connector.name} />}>
          {connector.type === "bing" ? (
            <BingPage project={project} connector={connector} />
          ) : connector.type === "gsc" ? (
            <GscPage project={project} connector={connector} />
          ) : connector.type === "github" ? (
            <GithubRepoPage project={project} connector={connector} />
          ) : isAd(connector.type) ? (
            <AdsPage project={project} connector={connector} />
          ) : (
            <AnalyticsPage project={project} connector={connector} />
          )}
        </Suspense>
      </PageContainer>
    );
  }
  return (
    <PageContainer
      key={connector.id}
      size="large"
      className="px-4 py-6 md:px-6 md:py-12 xl:px-10 animate-in fade-in-0 duration-150 motion-reduce:animate-none"
    >
      <header className="mb-6 flex flex-col gap-1 md:mb-8">
        <h1 className="text-2xl tracking-tight text-foreground">{connector.name}</h1>
        <p className="text-sm text-foreground-light">
          {serviceName(connector.type)} · {project.name}
        </p>
      </header>
      <EmptyStatePresentational
        icon={<ConnectorIcon type={connector.type} size={24} />}
        title="Coming soon"
        description={`The ${connector.name} screen is being designed.`}
      />
    </PageContainer>
  );
}
