// The Page report's own sections: Indexing (a Google card and a Bing card,
// the connected ones, and the sitemap line), Technical (the redirect chain
// and the live check's facts, with "Checked 14:03 · Check again" in a fixed
// place), SEO (a search-result preview and the checklist) and the Backlinks
// card of the Links section (Bing's count and the linking sites; View all
// lists every link with its anchor text). Revenue is the report cards'
// (components/report/RevenueBlocks.tsx).

import { Link } from "@tanstack/react-router";
import { ArrowRight, RefreshCw } from "lucide-react";
import { Failed } from "../../components/dashboard/Failed.tsx";
import { Note } from "../../components/dashboard/Note.tsx";
import { TopList } from "../../components/dashboard/TopList.tsx";
import { InfoTip } from "../../components/report/InfoTip.tsx";
import { SourceLabel } from "../../components/report/SourceLabel.tsx";
import { fullNumber } from "../../lib/analytics.ts";
import {
  type BacklinkListAnswer,
  type BacklinksView,
  type BingInfo,
  backlinksLine,
  bingStatusText,
  type CheckView,
  canonicalText,
  checkProblem,
  clockText,
  cut,
  dayText,
  type GoogleInfo,
  type InspectionRow,
  inspectionHistory,
  type LiveCheck,
  redirectOf,
  redirectRows,
  type SiteReaderInfo,
  seoChecklist,
  serpCrumb,
  shortUrl,
  sizeText,
  statusText,
  statusTone,
  type Tone,
} from "../../lib/page-report.ts";
import { Button } from "../../ui/supabase/src/components/Button/Button.tsx";
import { Card } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogSection,
  DialogTitle,
} from "../../ui/supabase/src/components/shadcn/ui/dialog.tsx";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { Facts, toneDot, toneText } from "./parts.tsx";
import { readFailuresText } from "./reader.ts";

// ---------------------------------------------------------------------------
// Indexing
// ---------------------------------------------------------------------------

const indexTone = (v: boolean | null | undefined): Tone =>
  v === true ? "good" : v === false ? "warn" : "neutral";

/** One engine's card: the report cards' title row (as the group's index bars), then its facts. */
function EngineCard({
  title,
  aside,
  children,
}: {
  title: string;
  aside?: string | null;
  children: React.ReactNode;
}) {
  return (
    <Card className="flex min-w-0 flex-col gap-2.5 px-3.5 pb-3 pt-3.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <h3 className="text-[15px] font-medium leading-6 text-foreground">{title}</h3>
        {aside && <span className="tabular text-xs text-foreground-lighter">{aside}</span>}
      </div>
      {children}
    </Card>
  );
}

export function Indexing({
  google,
  bing,
  hasGoogle,
  hasBing,
  reader,
  url,
  history,
}: {
  google: GoogleInfo | null;
  bing: BingInfo | null;
  hasGoogle: boolean;
  hasBing: boolean;
  reader: SiteReaderInfo | null;
  url: string | null;
  /** Google's earlier answers for the page (gsc/inspection?page=KEY). */
  history: InspectionRow[] | undefined;
}) {
  // The server sends every field null when Google hasn't inspected the page.
  const inspected = !!(google && (google.inspectedAt || google.verdict || google.coverage));
  const bingKnows = !!(bing && (bing.status || bing.lastCrawl || bing.discoveredAt));
  const past = inspectionHistory(history);
  const canonicalSame =
    !!google?.googleCanonical &&
    !!google.userCanonical &&
    shortUrl(google.googleCanonical) === shortUrl(google.userCanonical);
  return (
    <div className="flex flex-col gap-3">
      {(hasGoogle || hasBing) && (
        <div
          className={cn(
            "grid grid-cols-1 gap-4",
            hasGoogle && hasBing && "@min-[680px]:grid-cols-2",
          )}
        >
          {hasGoogle && (
            <EngineCard
              title="Google"
              aside={
                google?.inspectedAt ? `Google's answer as of ${dayText(google.inspectedAt)}` : null
              }
            >
              {!google || !inspected ? (
                <p className="text-sm text-foreground-lighter">
                  No Google inspection is saved for this page yet.
                  <InfoTip label="Why not yet?" className="ml-1.5 align-middle">
                    Pragnatics asks Google about the pages with the most impressions each week.
                  </InfoTip>
                </p>
              ) : (
                <Facts
                  rows={[
                    {
                      label: "Index",
                      value:
                        google.indexed === true
                          ? "Indexed"
                          : google.indexed === false
                            ? "Not indexed"
                            : "Unknown",
                      tone: indexTone(google.indexed),
                      title: google.verdict ?? undefined,
                    },
                    { label: "Last crawl", value: dayText(google.lastCrawl) },
                    {
                      label: "Canonical",
                      value: !google.googleCanonical
                        ? "—"
                        : canonicalSame || canonicalText(google.googleCanonical, url) === "Self"
                          ? "This page"
                          : `Google picked ${shortUrl(google.googleCanonical)}`,
                      tone:
                        google.googleCanonical &&
                        !canonicalSame &&
                        canonicalText(google.googleCanonical, url) !== "Self"
                          ? "warn"
                          : "neutral",
                      title: [
                        google.googleCanonical && `Google's: ${google.googleCanonical}`,
                        google.userCanonical && `Yours: ${google.userCanonical}`,
                      ]
                        .filter(Boolean)
                        .join(" · "),
                    },
                    {
                      label: "Your canonical",
                      value: google.userCanonical
                        ? canonicalText(google.userCanonical, url)
                        : "None",
                    },
                    {
                      label: "Coverage",
                      value: google.coverage ?? "—",
                      title: google.coverage ?? undefined,
                    },
                  ]}
                />
              )}
              {inspected && past.length > 1 && (
                <div className="flex flex-col gap-1 border-t pt-2">
                  <span className="text-xs text-foreground-light">Google's answers</span>
                  <ul className="flex flex-col gap-0.5 text-xs">
                    {past.map((h) => (
                      <li key={h.key} className="flex min-w-0 gap-2">
                        <span className="tabular w-[5.5rem] shrink-0 text-foreground-lighter">
                          {dayText(h.day)}
                        </span>
                        <span
                          className="min-w-0 truncate text-foreground"
                          title={h.url ?? undefined}
                        >
                          {h.text}
                          {h.url && (
                            <span className="font-mono text-foreground-lighter">
                              {" "}
                              · {shortUrl(h.url)}
                            </span>
                          )}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </EngineCard>
          )}
          {hasBing && (
            <EngineCard title="Bing">
              {!bing || !bingKnows ? (
                <p className="text-sm text-foreground-lighter">
                  Bing hasn't given any search or crawl data for this page yet.
                  <InfoTip label="Why not yet?" className="ml-1.5 align-middle">
                    Bing gives page details for a site's top pages only, and never says whether a
                    single page is indexed.
                  </InfoTip>
                </p>
              ) : (
                <Facts
                  rows={[
                    {
                      label: "Status",
                      value: bingStatusText(bing),
                      tone: bing.status === "in_results" ? "good" : "neutral",
                      wrap: true,
                    },
                    { label: "Last crawl", value: dayText(bing.lastCrawl) },
                    {
                      label: "Crawl errors",
                      value: bing.crawlErrors === null ? "—" : fullNumber(bing.crawlErrors),
                      tone: bing.crawlErrors ? "bad" : "neutral",
                    },
                    { label: "Discovered", value: dayText(bing.discoveredAt) },
                  ]}
                />
              )}
              {/* With no data, the ⓘ above says it. */}
              {bing && bingKnows && (
                <Note look="quiet">Bing doesn't say whether a single page is indexed.</Note>
              )}
            </EngineCard>
          )}
        </div>
      )}
      {reader && (
        <p className="flex items-center gap-2 text-[13px] text-foreground-light">
          <span
            aria-hidden
            className={cn(
              "size-2 shrink-0 rounded-full",
              toneDot[reader.inSitemap ? "good" : "warn"],
            )}
          />
          {reader.inSitemap && reader.sitemaps.length ? (
            <span className="min-w-0 truncate">
              Listed in{" "}
              <span className="font-mono text-xs text-foreground">
                {reader.sitemaps.map((s) => shortUrl(s)).join(", ")}
              </span>
            </span>
          ) : reader.inSitemap ? (
            <span>Listed in the site's sitemap</span>
          ) : (
            <span>Not found in the site's sitemaps</span>
          )}
          {reader.lastReadAt && (
            <span className="shrink-0 text-foreground-lighter">
              · read {dayText(reader.lastReadAt)}
            </span>
          )}
          {readFailuresText(reader) && (
            <span className="min-w-0 truncate text-warning-600">· {readFailuresText(reader)}</span>
          )}
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Technical: the live check
// ---------------------------------------------------------------------------

/**
 * "Checked 14:03 · Check again", right-aligned in the section's heading row:
 * the button is always last and keeps its place in every state (checking,
 * checked, refused).
 */
export function CheckAgain({
  view,
  last,
  timeZone,
  onAgain,
}: {
  view: CheckView;
  last: LiveCheck | null;
  timeZone: string;
  onAgain: () => void;
}) {
  const checking = view.state === "checking";
  const line = checking
    ? "Checking…"
    : last
      ? `Checked ${clockText(last.checkedAt, timeZone)}${last.cached ? " (saved)" : ""}`
      : view.state === "failed"
        ? "Not checked"
        : "";
  return (
    <div className="flex items-center gap-2 text-xs text-foreground-lighter">
      <span role="status" className="tabular">
        {line}
      </span>
      <span aria-hidden>·</span>
      <Button
        type="button"
        variant="default"
        size="tiny"
        icon={<RefreshCw className={cn(checking && "animate-spin")} />}
        disabled={checking}
        onClick={onAgain}
        // A fixed width, so "Checking…" never changes its size.
        className="w-[7.5rem] shrink-0 justify-center"
      >
        Check again
      </Button>
    </div>
  );
}

function Hop({ status, url }: { status: number | null; url: string }) {
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md border px-2 py-1 text-xs">
      {status !== null && (
        <b className={cn("tabular font-medium", toneText[statusTone(status)])}>{status}</b>
      )}
      <span className="min-w-0 truncate font-mono text-[11.5px] text-foreground-light" title={url}>
        {shortUrl(url)}
      </span>
    </span>
  );
}

export function Technical({
  view,
  last,
  reader,
}: {
  view: CheckView;
  last: LiveCheck | null;
  reader: SiteReaderInfo | null;
}) {
  const here = redirectRows(reader);
  const c = last;
  const problem = c ? checkProblem(c) : null;
  // The page's own tags are known only when its HTML was read.
  const html = c && !problem ? c : null;
  const loading = !c && view.state === "checking";
  const moved = redirectOf(c);
  return (
    <Card className="flex flex-col gap-3 px-4 py-3.5">
      {view.state === "failed" && (
        <Note kind="warning" look="plain">
          {view.message}
        </Note>
      )}
      {problem && (
        <Note kind="warning" look="plain">
          {problem.tooBig ? problem.text : `The page couldn't be read. ${problem.text}`}
        </Note>
      )}
      {(here.length > 0 || (c && c.chain.length > 1)) && (
        <div className="flex flex-col gap-2">
          {here.length > 0 && (
            <div className="flex flex-col gap-1">
              <span className="text-xs text-foreground-light">Old addresses that land here</span>
              <div className="flex flex-wrap items-center gap-1.5">
                {here.map((key) => (
                  <Hop key={key} status={null} url={key} />
                ))}
              </div>
            </div>
          )}
          {c && c.chain.length > 1 && (
            <div className="flex flex-col gap-1">
              <span className="text-xs text-foreground-light">This address redirects</span>
              <div className="flex flex-wrap items-center gap-1.5">
                {c.chain.map((h, i) => (
                  // A chain can pass one address twice (a loop): its place is its key.
                  // biome-ignore lint/suspicious/noArrayIndexKey: hops never move.
                  <span key={`${h.url}-${i}`} className="inline-flex min-w-0 items-center gap-1.5">
                    {i > 0 && (
                      <ArrowRight aria-label="then" size={12} className="text-foreground-lighter" />
                    )}
                    <Hop status={h.status} url={h.url} />
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
      <Facts
        loading={loading}
        rows={[
          moved
            ? {
                // The address asked redirects: its own status first, then where it lands.
                label: "Status",
                value:
                  c?.status && !problem?.unread
                    ? `${statusText(moved.status)} → ${statusText(c.status)}`
                    : statusText(moved.status),
                tone: "warn" as const,
              }
            : {
                // A redirect's status isn't the page's when the page itself wasn't read.
                label: "Status",
                value: c?.status && !problem?.unread ? statusText(c.status) : "—",
                tone: problem?.unread ? "neutral" : statusTone(c?.status),
              },
          {
            label: "Response time",
            value:
              typeof c?.responseMs === "number"
                ? `${fullNumber(Math.round(c.responseMs))} ms`
                : "—",
            tone: typeof c?.responseMs === "number" && c.responseMs > 1500 ? "warn" : "neutral",
          },
          { label: "Page size", value: sizeText(c?.bytes) },
          {
            label: "Canonical",
            value: html ? canonicalText(html.canonical, html.finalUrl ?? html.url) : "—",
            title: html?.canonical ?? undefined,
          },
          {
            label: "Robots meta",
            value: html
              ? [html.robotsMeta, html.xRobotsTag && `header: ${html.xRobotsTag}`]
                  .filter(Boolean)
                  .join(" · ") || "None (index, follow)"
              : c?.xRobotsTag
                ? `header: ${c.xRobotsTag}`
                : "—",
            tone: /noindex/i.test(`${c?.robotsMeta ?? ""} ${c?.xRobotsTag ?? ""}`)
              ? "warn"
              : "neutral",
          },
          { label: "Language", value: html?.lang ?? "—" },
        ]}
      />
    </Card>
  );
}

// ---------------------------------------------------------------------------
// SEO details
// ---------------------------------------------------------------------------

export function Seo({ view, last }: { view: CheckView; last: LiveCheck | null }) {
  if (!last) {
    if (view.state === "checking")
      return (
        <Card aria-busy className="flex flex-col gap-3 px-4 py-3.5">
          <Skeleton className="h-[86px] w-full rounded-md" />
          {["a", "b", "c", "d", "e"].map((k) => (
            <Skeleton key={k} className="h-4 w-2/3 rounded-sm" />
          ))}
        </Card>
      );
    return (
      <Card className="px-4 py-4">
        <p className="text-sm text-foreground-lighter">
          {view.state === "failed"
            ? "The SEO details come from the live check, which couldn't run (see Technical)."
            : "The SEO details come from the live check. Press Check again to read the page."}
        </p>
      </Card>
    );
  }
  const problem = checkProblem(last);
  if (problem)
    return (
      <Card className="px-4 py-4">
        <p className="text-sm text-foreground-lighter">
          The SEO details come from the live check, and the page couldn't be read: {problem.text}
        </p>
      </Card>
    );
  const moved = redirectOf(last);
  if (!moved && typeof last.status === "number" && last.status >= 400)
    return (
      <Card className="px-4 py-4">
        <p className="text-sm text-foreground-lighter">
          This address answers {statusText(last.status)}, so it has no SEO details to show.
        </p>
      </Card>
    );
  const url = last.finalUrl ?? last.url;
  const items = seoChecklist(last);
  return (
    <Card className="flex flex-col gap-3 px-4 py-3.5">
      {moved && (
        <Note kind="warning" look="plain">
          This address redirects to <span className="font-mono text-xs">{shortUrl(moved.to)}</span>.
          These SEO details are that page's.
        </Note>
      )}
      <figure
        aria-label="How the page may look in a search result"
        className="m-0 rounded-md border px-3 py-2.5"
      >
        <p className="truncate text-xs text-foreground-lighter">{serpCrumb(url)}</p>
        <p className="mt-0.5 truncate text-[15px] text-[hsl(217_89%_61%)] dark:text-[hsl(217_89%_72%)]">
          {last.title ? cut(last.title, 70) : "No title"}
        </p>
        <p className="mt-0.5 line-clamp-2 text-xs leading-snug text-foreground-light">
          {last.description
            ? cut(last.description, 160)
            : "No meta description: Google writes its own from the page."}
        </p>
      </figure>
      <ul className="flex flex-col">
        {items.map((it) => (
          <li
            key={it.id}
            className="flex items-start gap-2 border-b py-1.5 text-[13px] last:border-b-0"
          >
            <span
              aria-hidden
              className={cn(
                "w-3 shrink-0 text-center font-medium",
                it.ok ? "text-brand-600" : "text-warning-600",
              )}
            >
              {it.ok ? "✓" : "!"}
            </span>
            <span className="sr-only">{it.ok ? "Fine:" : "To fix:"}</span>
            <span className="min-w-0 text-foreground">
              {it.text}
              {it.tip && (
                <InfoTip label="Why?" className="ml-1.5 align-middle">
                  {it.tip}
                </InfoTip>
              )}
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Backlinks
// ---------------------------------------------------------------------------

export function BacklinksCard({
  view,
  list,
}: {
  view: BacklinksView;
  /** Every link with its anchor text, asked when View all opens. */
  list: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    data: BacklinkListAnswer | undefined;
    loading: boolean;
    error: unknown;
    onRetry: () => void;
  };
}) {
  if (view.state === "list")
    return (
      <>
        <TopList
          title="Backlinks"
          aside="Bing"
          nameLabel="Linking site"
          valueLabel="Links"
          rows={view.sites.map((s) => ({ id: s.domain, name: s.domain, value: s.links }))}
          emptyText="Bing hasn't reported links to this page."
          onViewAll={() => list.onOpenChange(true)}
          note={
            <p className="flex items-baseline gap-2 py-1">
              <span className="tabular text-[22px] leading-7 tracking-tight text-foreground">
                {fullNumber(view.total)}
              </span>
              <span className="text-xs text-foreground-light">
                {backlinksLine(view.total, view.siteCount).replace(/^[\d,.]+ /, "")}
              </span>
            </p>
          }
        />
        <BacklinkList {...list} total={view.total} />
      </>
    );
  const text =
    view.state === "unavailable" || view.state === "connect"
      ? view.text
      : "No backlink numbers for this page.";
  return (
    <Card className="flex min-w-0 flex-col gap-2.5 px-3.5 pb-4 pt-3.5">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-[15px] font-medium leading-6 text-foreground">Backlinks</h2>
        {view.state !== "connect" && <SourceLabel source="Bing" className="text-xs" />}
      </div>
      <p className="text-sm text-foreground-lighter">{text}</p>
    </Card>
  );
}

/** Bottom sheet on phones, centred from sm up (as the other dialogs). */
const SHEET = {
  className: "rounded-t-lg pb-(--safe-bottom) sm:pb-0",
  dialogOverlayProps: { className: "place-items-end py-0 sm:place-items-center sm:py-8" },
};

/** Every link Bing lists now to the page: the linking page, its anchor text and since when. */
function BacklinkList({
  open,
  onOpenChange,
  data,
  loading,
  error,
  onRetry,
  total,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  data: BacklinkListAnswer | undefined;
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  total: number;
}) {
  const rows = data?.backlinks ?? [];
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="large" {...SHEET}>
        <DialogHeader padding="small" className="border-b">
          <DialogTitle>Links to this page</DialogTitle>
          <DialogDescription>
            {backlinksLine(total, new Set(rows.map((r) => hostOf(r.sourceUrl))).size || 0)}, as Bing
            lists them now. Bing reads links weekly for your most-linked pages.
          </DialogDescription>
        </DialogHeader>
        <DialogSection className="max-h-[60dvh] overflow-y-auto p-0">
          {error && !data ? (
            <div className="px-4 py-6">
              <Failed what="the links" error={error} onRetry={onRetry} />
            </div>
          ) : loading ? (
            <div className="flex flex-col gap-2 px-4 py-4">
              {["a", "b", "c", "d"].map((k) => (
                <Skeleton key={k} className="h-4 w-full rounded-sm" />
              ))}
            </div>
          ) : (
            <table className="w-full table-fixed text-[13px]">
              <thead className="sticky top-0 bg-overlay text-left text-xs text-foreground-light">
                <tr className="border-b">
                  <th className="px-4 py-2 font-normal">Linking page</th>
                  <th className="hidden w-[34%] px-2 py-2 font-normal sm:table-cell">
                    Anchor text
                  </th>
                  <th className="w-[6.5rem] px-4 py-2 text-right font-normal">Since</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={`${r.page} ${r.sourceUrl}`} className="border-b last:border-b-0">
                    <td className="px-4 py-1.5 align-top">
                      <a
                        href={r.sourceUrl}
                        target="_blank"
                        rel="noopener noreferrer nofollow"
                        className="block truncate font-mono text-xs text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-brand"
                        title={r.sourceUrl}
                      >
                        {shortUrl(r.sourceUrl)}
                      </a>
                      <span className="block truncate text-xs text-foreground-lighter sm:hidden">
                        {r.anchorText || "No anchor text"}
                      </span>
                    </td>
                    <td
                      className="hidden truncate px-2 py-1.5 align-top text-foreground-light sm:table-cell"
                      title={r.anchorText ?? undefined}
                    >
                      {r.anchorText || <span className="text-foreground-lighter">—</span>}
                    </td>
                    <td className="tabular px-4 py-1.5 text-right align-top text-xs text-foreground-lighter">
                      {dayText(r.since)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </DialogSection>
      </DialogContent>
    </Dialog>
  );
}

const hostOf = (u: string) => {
  try {
    return new URL(u).hostname.replace(/^www\./, "");
  } catch {
    return u;
  }
};

/** A group chip's link to the group's dashboard. */
export function GroupLink({
  slug,
  groupId,
  children,
  className,
}: {
  slug: string;
  groupId: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <Link to="/p/$slug/groups/$groupId" params={{ slug, groupId }} className={className}>
      {children}
    </Link>
  );
}
