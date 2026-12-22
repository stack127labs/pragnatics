// Snapshots (sitemaps, site issues, page info, backlinks): a new row only when something changed, and a gone row when Bing stops listing an item.
import {
  type BingIssue,
  type BingSitemap,
  type BingUrlInfo,
  stableJson,
} from "@pragnatics/connectors";
import type { schema } from "@pragnatics/db";
import { and, desc, eq } from "drizzle-orm";
import {
  bingBacklinks,
  bingSiteIssues,
  bingSitemaps,
  bingUrlInfo,
  type Ctx,
  type Tx,
} from "./context.ts";
import { base, byConnector, counted, pageKey, today, upsert } from "./writes.ts";

// ---------------------------------------------------------------------------
// Snapshots: a new row only when something changed
// ---------------------------------------------------------------------------

/** Compares two rows' tracked fields, with dates as times. */
export function same(a: object, b: object, fields: string[]) {
  const value = (row: object, f: string) => {
    const v = (row as Record<string, unknown>)[f];
    return v instanceof Date ? v.getTime() : (v ?? null);
  };
  return fields.every((f) => stableJson(value(a, f)) === stableJson(value(b, f)));
}

const SITEMAP_FIELDS = [
  "type",
  "status",
  "urlCount",
  "submittedAt",
  "lastCrawledAt",
  "size",
  "compressed",
  "gone",
];

export async function snapshotSitemaps(tx: Tx, ctx: Ctx, rows: BingSitemap[]) {
  const latest = await tx
    .selectDistinctOn([bingSitemaps.url])
    .from(bingSitemaps)
    .where(byConnector(ctx, bingSitemaps))
    .orderBy(bingSitemaps.url, desc(bingSitemaps.day));
  const before = new Map(latest.map((r) => [r.url, r]));
  const seen = new Set(rows.map((r) => r.url));
  const day = today(ctx);
  const changed = [
    ...rows
      .map((r) => ({ ...base(ctx), day, ...r, gone: false }))
      .filter((r) => {
        const old = before.get(r.url);
        return !old || !same(old, r, SITEMAP_FIELDS);
      }),
    ...latest
      .filter((r) => !r.gone && !seen.has(r.url))
      .map((r) => ({ ...base(ctx), day, url: r.url, gone: true })),
  ];
  counted(
    ctx,
    await upsert(
      tx,
      bingSitemaps,
      [bingSitemaps.connectorId, bingSitemaps.url, bingSitemaps.day],
      changed,
    ),
  );
}

export async function snapshotIssues(
  tx: Tx,
  ctx: Ctx,
  kind: schema.BingIssueKind,
  rows: BingIssue[],
) {
  const latest = await tx
    .selectDistinctOn([bingSiteIssues.item])
    .from(bingSiteIssues)
    .where(and(byConnector(ctx, bingSiteIssues), eq(bingSiteIssues.kind, kind)))
    .orderBy(bingSiteIssues.item, desc(bingSiteIssues.day));
  const before = new Map(latest.map((r) => [r.item, r]));
  const seen = new Set(rows.map((r) => r.item));
  const day = today(ctx);
  const changed = [
    ...rows
      .filter((r) => {
        const old = before.get(r.item);
        return !old || old.gone || stableJson(old.data) !== stableJson(r.data);
      })
      .map((r) => ({ ...base(ctx), kind, item: r.item, day, data: r.data, gone: false })),
    ...latest
      .filter((r) => !r.gone && !seen.has(r.item))
      .map((r) => ({ ...base(ctx), kind, item: r.item, day, data: null, gone: true })),
  ];
  counted(
    ctx,
    await upsert(
      tx,
      bingSiteIssues,
      [bingSiteIssues.connectorId, bingSiteIssues.kind, bingSiteIssues.item, bingSiteIssues.day],
      changed,
    ),
  );
}

const URL_INFO_FIELDS = ["discoveredAt", "lastCrawledAt", "httpStatus", "documentSize", "linksIn"];

export async function snapshotUrlInfo(tx: Tx, ctx: Ctx, info: BingUrlInfo) {
  const [old] = await tx
    .select()
    .from(bingUrlInfo)
    .where(and(byConnector(ctx, bingUrlInfo), eq(bingUrlInfo.page, info.page)))
    .orderBy(desc(bingUrlInfo.day))
    .limit(1);
  if (old && same(old, info, URL_INFO_FIELDS)) return;
  counted(
    ctx,
    await upsert(
      tx,
      bingUrlInfo,
      [bingUrlInfo.connectorId, bingUrlInfo.page, bingUrlInfo.day],
      [{ ...base(ctx), day: today(ctx), pageKey: pageKey(ctx, info.page), ...info }],
    ),
  );
}

export async function snapshotBacklinks(
  tx: Tx,
  ctx: Ctx,
  page: string,
  links: { sourceUrl: string; anchorText: string | null }[],
  /** False when Bing had more result pages than Pragnatics read: then nothing is marked gone. */
  complete: boolean,
) {
  const latest = await tx
    .selectDistinctOn([bingBacklinks.sourceUrl])
    .from(bingBacklinks)
    .where(and(byConnector(ctx, bingBacklinks), eq(bingBacklinks.page, page)))
    .orderBy(bingBacklinks.sourceUrl, desc(bingBacklinks.day));
  const before = new Map(latest.map((r) => [r.sourceUrl, r]));
  const now = new Map(links.map((l) => [l.sourceUrl, l]));
  const day = today(ctx);
  const key = pageKey(ctx, page);
  const changed = [
    ...[...now.values()]
      .filter((l) => {
        const old = before.get(l.sourceUrl);
        return !old || old.gone || old.anchorText !== l.anchorText;
      })
      .map((l) => ({ ...base(ctx), page, pageKey: key, day, ...l, gone: false })),
    ...latest
      .filter((r) => complete && !r.gone && !now.has(r.sourceUrl))
      .map((r) => ({
        ...base(ctx),
        page,
        pageKey: key,
        day,
        sourceUrl: r.sourceUrl,
        anchorText: null,
        gone: true,
      })),
  ];
  counted(
    ctx,
    await upsert(
      tx,
      bingBacklinks,
      [bingBacklinks.connectorId, bingBacklinks.page, bingBacklinks.sourceUrl, bingBacklinks.day],
      changed,
    ),
  );
}
