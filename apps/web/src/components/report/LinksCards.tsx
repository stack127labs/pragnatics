// The Links section's cards (components/report/Links.tsx):
//   InternalLinksCard  links from the site's own pages, read by Pragnatics'
//                      site reader (`cards/links`, page=, group= or site=1): how much
//                      of the site is read, then what is safe to say so far
//   GroupBacklinks     links from other sites to a group's pages
//                      (`cards/backlinks`, Bing's today); SiteBacklinks the
//                      same for the whole website (`site=1`)
// Each keeps one height while it loads and in every state, so the Revenue
// section under them never moves.

import type { ReactNode } from "react";
import { fullNumber } from "../../lib/analytics.ts";
import { pageHref } from "../../lib/analytics-page.ts";
import {
  coverageLine,
  type GroupLinksAnswer,
  groupLinksWords,
  type LinkedPage,
  linksKnown,
  OWN_SOURCE,
  type PageLinksAnswer,
} from "../../lib/cards.ts";
import { Card } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { Failed } from "../dashboard/Failed.tsx";
import { TopList } from "../dashboard/TopList.tsx";
import { useGroupBacklinks, useLinks, useSiteBacklinks } from "./cards-data.ts";
import { InfoTip, NumberText } from "./InfoTip.tsx";
import { SourceLabel } from "./SourceLabel.tsx";

/** Pages a card lists: the API's first 10 of up to 20. */
const LISTED = 10;
/**
 * The cards' least height, loading or loaded: a one-line answer (not read
 * yet, not connected) keeps the place the loading card had.
 */
const CARD_HEIGHT = "min-h-[160px]";

const plural = (n: number, one: string, many: string) => `${fullNumber(n)} ${n === 1 ? one : many}`;

/** A card's frame: the title with its source on the right, then its body. */
function LinksCard({
  title,
  source,
  children,
  className,
}: {
  title: string;
  source: string | null;
  children: ReactNode;
  className?: string;
}) {
  return (
    <Card className={cn("flex min-w-0 flex-col gap-2.5 px-3.5 pb-3.5 pt-3.5", className)}>
      <div className="flex min-w-0 items-center justify-between gap-3">
        <h3 className="truncate text-[15px] font-medium leading-6 text-foreground">{title}</h3>
        <SourceLabel source={source} className="text-xs" />
      </div>
      {children}
    </Card>
  );
}

/**
 * One big number with its quiet words: "14 pages link here", and an ⓘ with
 * `tip` (while the site is still being read: why the number is "≥").
 */
function Stat({ value, words, tip }: { value: string; words: string; tip?: string | null }) {
  return (
    <p className="flex min-w-0 items-baseline gap-2">
      <span className="tabular text-[22px] leading-7 tracking-tight text-foreground">
        <NumberText text={value} />
      </span>
      <span className="truncate text-xs text-foreground-light">{words}</span>
      {tip && (
        <InfoTip label="About this number" className="self-center">
          {tip}
        </InfoTip>
      )}
    </p>
  );
}

/** Small numbers in a row under the main one. */
function Facts({ facts }: { facts: { id: string; label: string; value: string }[] }) {
  if (!facts.length) return null;
  return (
    // As many columns as facts: no empty cell beside a lone one.
    <dl
      className={cn(
        "grid gap-px overflow-hidden rounded-md border bg-border",
        facts.length > 1 ? "grid-cols-2" : "grid-cols-1",
      )}
    >
      {facts.map((f) => (
        <div key={f.id} className="flex min-w-0 flex-col gap-0.5 bg-surface-100 px-2.5 py-2">
          <dt className="truncate text-xs text-foreground-light">{f.label}</dt>
          <dd className="tabular truncate text-[15px] leading-6 text-foreground">
            <NumberText text={f.value} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** A list of pages (no numbers per row), as the top lists look: links to each page. */
function PageList({
  heading,
  pages,
  hostname,
}: {
  heading: string;
  pages: LinkedPage[];
  hostname?: string;
}) {
  if (!pages.length) return null;
  return (
    <div className="flex min-w-0 flex-col">
      <p className="px-2 pb-1.5 text-[11px] font-medium uppercase leading-4 tracking-[0.04em] text-foreground-lighter">
        {heading}
      </p>
      <ul className="flex flex-col">
        {pages.slice(0, LISTED).map((p) => {
          const href = p.url ?? pageHref("page", p.pageKey, hostname);
          return (
            <li key={p.pageKey} className="flex h-[30px] min-w-0 items-center px-2 text-[13px]">
              {href ? (
                <a
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer nofollow"
                  title={p.pageKey}
                  className="min-w-0 truncate text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-brand"
                >
                  {p.pageKey}
                </a>
              ) : (
                <span className="min-w-0 truncate text-foreground" title={p.pageKey}>
                  {p.pageKey}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function Loading() {
  return (
    <div className="flex flex-col gap-3" aria-busy>
      <Skeleton className="h-7 w-40" />
      <Skeleton className="h-14 w-full" />
      {["a", "b", "c", "d", "e"].map((k) => (
        <Skeleton key={k} className="h-4 w-full rounded-sm" />
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Internal links
// ---------------------------------------------------------------------------

export function InternalLinksCard({
  projectId,
  scope,
  hostname,
  className,
}: {
  projectId: string;
  /** One page (its key), a group (its ID) or the whole website. */
  scope: { page: string } | { group: string } | { site: true };
  hostname?: string;
  className?: string;
}) {
  const answer = useLinks<PageLinksAnswer | GroupLinksAnswer>(projectId, scope);
  const data = answer.data;
  return (
    <LinksCard title="Internal links" source={OWN_SOURCE} className={cn(CARD_HEIGHT, className)}>
      {answer.isError && !data ? (
        <Failed
          what="the internal links"
          error={answer.error}
          onRetry={() => void answer.refetch()}
        />
      ) : !data ? (
        <Loading />
      ) : "page" in data.scope ? (
        <PageLinksBody data={data as PageLinksAnswer} hostname={hostname} />
      ) : (
        <GroupLinksBody
          data={data as GroupLinksAnswer}
          hostname={hostname}
          site={"site" in data.scope}
        />
      )}
    </LinksCard>
  );
}

/** The coverage line, quiet, when there is no number yet (with one, it is the number's ⓘ). */
function Coverage({ data }: { data: { coverage: GroupLinksAnswer["coverage"] } }) {
  const line = coverageLine(data.coverage);
  return line ? <Empty>{line}</Empty> : null;
}

/**
 * A card's one line when it has no numbers: an empty state that fills the
 * card (as an empty chart does), so a card as tall as the one beside it
 * looks meant, not broken.
 */
function Empty({ children }: { children: ReactNode }) {
  return (
    <p className="flex flex-1 items-center justify-center rounded-md border border-dashed border-border-muted px-4 py-6 text-center text-sm text-foreground-lighter">
      {children}
    </p>
  );
}

function PageLinksBody({ data, hostname }: { data: PageLinksAnswer; hostname?: string }) {
  const c = data.coverage;
  if (!linksKnown(c) || data.linkingPages === null) return <Coverage data={data} />;
  // While reading, a page not read yet may link here too: "at least".
  const partial = c.state !== "done";
  const n = data.linkingPages;
  return (
    <>
      <Stat
        value={partial && n > 0 ? `≥${fullNumber(n)}` : fullNumber(n)}
        words={n === 1 ? "page links here" : "pages link here"}
        tip={coverageLine(c)}
      />
      {data.linksOut !== null && (
        <Facts
          facts={[
            {
              id: "out",
              label: "Links from this page",
              value: plural(data.linksOut, "page", "pages"),
            },
          ]}
        />
      )}
      {n === 0 ? (
        <p className="text-sm text-foreground-lighter">
          {partial
            ? "No page read so far links here."
            : "No other page of the site links here, so visitors and search engines find it only from outside."}
        </p>
      ) : (
        <PageList heading="Linking pages" pages={data.top} hostname={hostname} />
      )}
    </>
  );
}

/** A group's numbers, or the whole website's (`site`: the same numbers over every sitemap page). */
function GroupLinksBody({
  data,
  hostname,
  site = false,
}: {
  data: GroupLinksAnswer;
  hostname?: string;
  site?: boolean;
}) {
  const c = data.coverage;
  if (!linksKnown(c) || data.withLinksIn === null) return <Coverage data={data} />;
  const done = c.state === "done";
  const atLeast = (n: number) => (!done && n > 0 ? `≥${fullNumber(n)}` : fullNumber(n));
  return (
    <>
      <Stat
        value={atLeast(data.withLinksIn)}
        words={
          site && !done
            ? `of the site's ${plural(data.pages, "page", "pages")} ${data.pages === 1 ? "has" : "have"} links from the site`
            : groupLinksWords(data.pages, done)
        }
        tip={coverageLine(c)}
      />
      <Facts
        facts={[
          ...(data.linksWithin !== null
            ? [
                {
                  id: "within",
                  label: site ? "Links between pages" : "Links within the group",
                  value: atLeast(data.linksWithin),
                },
              ]
            : []),
          // Orphans only once every page is read: a page not read yet may link to one.
          ...(done && data.orphans
            ? [
                {
                  id: "orphans",
                  label: "Pages with no links in",
                  value: fullNumber(data.orphans.count),
                },
              ]
            : []),
        ]}
      />
      {done && data.orphans && data.orphans.count > 0 ? (
        <PageList heading="No links in" pages={data.orphans.pages} hostname={hostname} />
      ) : done && data.orphans ? (
        <p className="text-sm text-foreground-lighter">Every page has a link from the site.</p>
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// A group's backlinks
// ---------------------------------------------------------------------------

export function GroupBacklinks({
  projectId,
  groupId,
  className,
}: {
  projectId: string;
  groupId: string;
  className?: string;
}) {
  const answer = useGroupBacklinks(projectId, groupId, true);
  return <BacklinksBody answer={answer} what="this group's pages" className={className} />;
}

/** Links from other sites to the whole website (`cards/backlinks?site=1`). */
export function SiteBacklinks({ projectId, className }: { projectId: string; className?: string }) {
  const answer = useSiteBacklinks(projectId, true);
  return <BacklinksBody answer={answer} what="this site" className={className} />;
}

function BacklinksBody({
  answer,
  what,
  className,
}: {
  answer: ReturnType<typeof useGroupBacklinks> | ReturnType<typeof useSiteBacklinks>;
  /** What the links go to, for the empty line: "this group's pages", "this site". */
  what: string;
  className?: string;
}) {
  const data = answer.data;
  const label = data?.label ?? "Bing";
  if (data && (data.links === null || data.sites === null))
    return (
      <LinksCard title="Backlinks" source={label} className={cn(CARD_HEIGHT, className)}>
        <Empty>{data.reason ?? `${label} hasn't reported links to ${what}.`}</Empty>
      </LinksCard>
    );
  const links = data?.links ?? 0;
  return (
    <TopList
      title="Backlinks"
      aside={<SourceLabel source={label} className="text-xs" />}
      nameLabel="Linking site"
      valueLabel="Links"
      rows={(data?.topSites ?? []).map((s) => ({ id: s.domain, name: s.domain, value: s.links }))}
      ordered
      loading={answer.isPending}
      error={answer.isError && !data ? answer.error : undefined}
      onRetry={() => void answer.refetch()}
      emptyText={`${label} hasn't reported links to ${what}.`}
      keepHeight
      className={className}
      note={
        data && (
          <Stat
            value={fullNumber(links)}
            words={`${links === 1 ? "link" : "links"} from ${plural(data.sites ?? 0, "site", "sites")}`}
          />
        )
      }
    />
  );
}
