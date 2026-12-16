// Adding a connector: pick a service (website projects), fill its form, then
// see what was added. Used by step 2 after Create project (setup.tsx) and by
// Settings → Connectors → Add connector (settings-add.tsx); each says where
// its buttons go. The pages key this by the chosen service, so back and
// forward start each step afresh.

import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Check } from "lucide-react";
import { type FormEvent, useState } from "react";
import { CardCheck, ChoiceGroup, ChoiceItem } from "../../components/choice.tsx";
import type { Connector, ConnectorAdded, ConnectorType, Project } from "../../lib/api.ts";
import {
  connectorStatus,
  connectorsQuery,
  isFull,
  MAX_PER_PROJECT,
  SERVICES,
  serviceName,
  WEBSITE_GROUPS,
} from "../../lib/connectors.ts";
import { projectsQuery } from "../../lib/projects.ts";
import { queryClient } from "../../lib/query.ts";
import { tagAddedLine } from "../../lib/tag.ts";
import { Button } from "../../ui/supabase/src/components/Button/Button.tsx";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { AdKeyForm, AdsenseForm } from "./ads-forms.tsx";
import { BingForm, GitHubForm, GoogleForm, UmamiForm } from "./forms.tsx";
import {
  BetaBadge,
  FlowCard,
  FooterButtons,
  footerButton,
  LogoBox,
  ResultLine,
  ResultList,
} from "./parts.tsx";
import { FirstSyncBar, HistoryCard, StatusDot, useHistoryCopy } from "./progress.tsx";
import { PragnaticsForm, TagInstall } from "./tag.tsx";

export interface Exit {
  label: string;
  go: () => void;
}

export function AddConnector({
  project,
  type,
  onChoose,
  leave,
  finish,
}: {
  project: Project;
  /** The chosen service; undefined shows the list (a GitHub project has only GitHub). */
  type: ConnectorType | undefined;
  /** Moves to a service's form, or back to the list (undefined). */
  onChoose: (type: ConnectorType | undefined) => void;
  /** The way out without adding: "Skip for now" or "Cancel". */
  leave: Exit;
  /** The way out after adding. */
  finish: Exit;
}) {
  const github = project.type === "github";
  const chosen: ConnectorType | undefined = github
    ? "github"
    : type === "github"
      ? undefined
      : type;
  const [added, setAdded] = useState<ConnectorAdded[] | null>(null);
  // A new round of the same form after "Add another".
  const [round, setRound] = useState(0);

  if (added) {
    return (
      <Done
        project={project}
        added={added}
        onAnother={() => {
          setAdded(null);
          setRound((r) => r + 1);
          onChoose(undefined);
        }}
        finish={finish}
      />
    );
  }

  if (!chosen) {
    return <Chooser project={project} onChoose={onChoose} leave={leave} />;
  }

  const secondary = github ? (
    <Button
      type="button"
      variant="default"
      size="large"
      className={footerButton}
      onClick={leave.go}
    >
      {leave.label}
    </Button>
  ) : (
    <Button
      type="button"
      variant="default"
      size="large"
      className={footerButton}
      onClick={() => onChoose(undefined)}
    >
      Back
    </Button>
  );

  const onAdded = (results: ConnectorAdded[]) => {
    void queryClient.invalidateQueries({ queryKey: connectorsQuery(project.id).queryKey });
    void queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey });
    setAdded(results);
  };
  const props = { project, secondary, onAdded };
  const key = `${chosen}-${round}`;
  switch (chosen) {
    case "github":
      return <GitHubForm key={key} {...props} />;
    case "gsc":
    case "ga4":
      return <GoogleForm key={key} type={chosen} {...props} />;
    case "bing":
      return <BingForm key={key} {...props} />;
    case "umami":
      return <UmamiForm key={key} {...props} />;
    case "pragnatics":
      return <PragnaticsForm key={key} {...props} />;
    case "adsense":
      return <AdsenseForm key={key} {...props} />;
    case "mediavine":
    case "ezoic":
    case "raptive":
    case "gam":
    case "mgid":
    case "sovrn":
    case "freestar":
      return <AdKeyForm key={key} type={chosen} {...props} />;
  }
}

function Chooser({
  project,
  onChoose,
  leave,
}: {
  project: Project;
  onChoose: (type: ConnectorType) => void;
  leave: Exit;
}) {
  const [picked, setPicked] = useState<ConnectorType | "">("");
  // Search Console and Bing: up to MAX_PER_PROJECT each per project.
  const present = useQuery(connectorsQuery(project.id)).data?.connectors ?? [];
  const taken = (t: ConnectorType) => isFull(t, present);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (picked) onChoose(picked);
  };
  return (
    <FlowCard
      stickyFooter
      onSubmit={submit}
      header={
        <>
          <h1 className="text-base text-foreground">Add a connector</h1>
          <p className="mt-1 text-sm text-foreground-lighter">
            Where should {project.name} get its numbers from? You can add more later.
          </p>
        </>
      }
      footer={
        <>
          <Button
            type="button"
            variant="default"
            size="large"
            className="flex-1 md:flex-none"
            onClick={leave.go}
          >
            {leave.label}
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="large"
            disabled={!picked}
            className="flex-1 md:flex-none"
          >
            Continue
          </Button>
        </>
      }
    >
      <ChoiceGroup
        value={picked}
        onValueChange={(v) => setPicked(v as ConnectorType)}
        aria-label="Connector"
        className="flex flex-col gap-6"
      >
        {WEBSITE_GROUPS.map((group) => (
          <div key={group.title} className="flex flex-col gap-3">
            <h2 className="text-xs font-medium uppercase tracking-wider text-foreground-lighter">
              {group.title}
            </h2>
            <div className="grid gap-3 sm:grid-cols-2">
              {group.types.map((t) => (
                <ServiceCard key={t} type={t} taken={taken(t)} />
              ))}
            </div>
          </div>
        ))}
      </ChoiceGroup>
    </FlowCard>
  );
}

function ServiceCard({ type, taken }: { type: ConnectorType; taken: boolean }) {
  const service = SERVICES[type];
  return (
    <ChoiceItem
      value={type}
      disabled={taken}
      className={cn(
        "group relative flex scroll-mt-20 scroll-mb-36 items-start gap-3 rounded-md border border-strong bg-surface-200 p-3 pr-9 text-left shadow-xs md:scroll-mt-6 md:scroll-mb-24 md:p-4 md:pr-10",
        "transition-colors hover:border-control-hover hover:bg-surface-300",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-control",
        "data-[state=checked]:border-brand-500 data-[state=checked]:bg-selection",
        "disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:border-strong disabled:hover:bg-surface-200",
      )}
    >
      <LogoBox type={type} className="group-data-[state=checked]:text-foreground" />
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-foreground">
          <span>{service.name}</span>
          {service.beta && <BetaBadge />}
        </span>
        <span className="text-xs leading-snug text-foreground-lighter">
          {taken ? `A project can have at most ${MAX_PER_PROJECT[type]} of these.` : service.line}
        </span>
      </span>
      <CardCheck />
    </ChoiceItem>
  );
}

function Done({
  project,
  added,
  onAnother,
  finish,
}: {
  project: Project;
  added: ConnectorAdded[];
  onAnother: () => void;
  finish: Exit;
}) {
  // The list's status and first-sync detail, asked again every 45 seconds
  // while the tab is visible.
  const live = useQuery({ ...connectorsQuery(project.id), refetchInterval: 45_000 }).data
    ?.connectors;
  const connectors = added.map((a) => live?.find((c) => c.id === a.connector.id) ?? a.connector);
  const first = connectors[0];
  const several = added.length > 1;
  const title = several
    ? `${added.length} ${first?.type === "github" ? "repos" : "connectors"} connected`
    : first?.type === "pragnatics"
      ? "Pragnatics script added"
      : first
        ? `${serviceName(first.type)} connected`
        : "Connected";
  return (
    <FlowCard
      header={
        <div className="flex items-center gap-3">
          {first && <LogoBox type={first.type} className="text-foreground" />}
          <h1 className="flex min-w-0 items-center gap-2 text-base text-foreground">
            <Check size={16} className="shrink-0 text-brand-600" aria-hidden /> {title}
          </h1>
        </div>
      }
      footer={
        <>
          <Button
            type="button"
            variant="default"
            size="large"
            className={footerButton}
            onClick={onAnother}
          >
            Add another connector
          </Button>
          <FooterButtons>
            <Button
              type="button"
              variant="primary"
              size="large"
              className={footerButton}
              onClick={finish.go}
              autoFocus
            >
              {finish.label}
            </Button>
          </FooterButtons>
        </>
      }
    >
      {added.map((a, i) => {
        const connector = connectors[i] ?? a.connector;
        return (
          <section key={connector.id} className="flex flex-col gap-3" aria-label={connector.name}>
            {several && (
              <h2 className="text-sm text-foreground">
                <ConnectorLink project={project} connector={connector} />
              </h2>
            )}
            <ResultList>
              <ResultLine tone="ok">
                {connector.type === "pragnatics" ? tagAddedLine(connector) : a.message}
              </ResultLine>
            </ResultList>
            {connector.type === "pragnatics" ? (
              <section aria-labelledby={`${connector.id}-install`} className="flex flex-col gap-3">
                <h2 id={`${connector.id}-install`} className="text-sm text-foreground">
                  Install the script
                </h2>
                <TagInstall project={project} connectorId={connector.id} />
              </section>
            ) : connector.type === "umami" ? (
              <UmamiProgress project={project} connector={connector} />
            ) : (
              <FirstSyncProgress connector={connector} />
            )}
          </section>
        );
      })}
      <p className="text-sm leading-normal text-foreground-light">
        You can leave this page.{" "}
        {several || !first ? (
          <>
            Find them later in Project settings →{" "}
            <Link
              to="/p/$slug/settings/connectors"
              params={{ slug: project.slug }}
              className={linkClass}
            >
              Connectors
            </Link>
            .
          </>
        ) : (
          <>
            Find it later in Project settings → Connectors →{" "}
            <ConnectorLink project={project} connector={first} />.
          </>
        )}
      </p>
    </FlowCard>
  );
}

const linkClass =
  "rounded-sm text-foreground underline decoration-foreground-muted underline-offset-4 hover:decoration-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted";

function ConnectorLink({ project, connector }: { project: Project; connector: Connector }) {
  return (
    <Link
      to="/p/$slug/settings/connectors/$connectorId"
      params={{ slug: project.slug, connectorId: connector.id }}
      className={cn(linkClass, "break-words")}
    >
      {connector.name}
    </Link>
  );
}

/** Umami: the connector page's History copy card, asked again while it copies. */
function UmamiProgress({ project, connector }: { project: Project; connector: Connector }) {
  const history = useHistoryCopy(project.id, connector);
  if (history.isPending) return <Skeleton className="h-[92px] w-full rounded-md" />;
  if (history.isError || !history.data.available)
    return <FirstSyncProgress connector={connector} />;
  // Only admins and managers add connectors, so the card's buttons are theirs.
  return <HistoryCard project={project} connector={connector} answer={history.data} canEdit />;
}

/** The other services: the first sync's own words, its bar, and the short status. */
function FirstSyncProgress({ connector }: { connector: Connector }) {
  const status = connectorStatus(connector);
  const detail =
    connector.firstSync && !connector.firstSync.done ? connector.firstSync.detail : null;
  return (
    <div
      className="flex flex-col gap-2 rounded-md border border-default bg-surface-75 px-3 py-2.5 text-sm"
      aria-live="polite"
    >
      <StatusDot status={status} />
      {detail && detail !== status.short && (
        <p className="break-words leading-snug text-foreground-light">{detail}</p>
      )}
      {status.progress !== undefined && <FirstSyncBar progress={status.progress} />}
    </div>
  );
}
