// Snapshots (sitemaps, URL inspection): a new row only when something changed.
import type { GscInspection, GscSitemap } from "@pragnatics/connectors";
import { and, desc, eq } from "drizzle-orm";
import { same, upsert } from "../bing.ts";
import { type Ctx, gscSitemaps, gscUrlInspection, type Tx } from "./context.ts";
import { counted, pageKey } from "./writes.ts";

// ---------------------------------------------------------------------------
// Snapshots: a new row only when something changed
// ---------------------------------------------------------------------------

/** The UTC day a snapshot was seen, like Bing's snapshots. */
const seenDay = (ctx: Ctx) => ctx.now().toISOString().slice(0, 10);

const SITEMAP_FIELDS = [
  "type",
  "isIndex",
  "isPending",
  "lastSubmitted",
  "lastDownloaded",
  "warnings",
  "errors",
  "contents",
  "gone",
];

export async function snapshotSitemaps(tx: Tx, ctx: Ctx, rows: GscSitemap[]) {
  const latest = await tx
    .selectDistinctOn([gscSitemaps.path])
    .from(gscSitemaps)
    .where(eq(gscSitemaps.connectorId, ctx.connectorId))
    .orderBy(gscSitemaps.path, desc(gscSitemaps.day));
  const before = new Map(latest.map((r) => [r.path, r]));
  const seen = new Set(rows.map((r) => r.path));
  const day = seenDay(ctx);
  const base = { connectorId: ctx.connectorId, day };
  const changed = [
    ...rows
      .map((r) => ({ ...base, ...r, gone: false }))
      .filter((r) => {
        const old = before.get(r.path);
        return !old || !same(old, r, SITEMAP_FIELDS);
      }),
    ...latest
      .filter((r) => !r.gone && !seen.has(r.path))
      .map((r) => ({ ...base, path: r.path, gone: true })),
  ];
  counted(
    ctx,
    await upsert(
      tx,
      gscSitemaps,
      [gscSitemaps.connectorId, gscSitemaps.path, gscSitemaps.day],
      changed,
    ),
  );
}

const INSPECTION_FIELDS = [
  "verdict",
  "coverageState",
  "indexingState",
  "robotsTxtState",
  "pageFetchState",
  "lastCrawlAt",
  "googleCanonical",
  "userCanonical",
  "crawledAs",
  "referringUrls",
  "sitemaps",
];

export async function snapshotInspection(tx: Tx, ctx: Ctx, result: GscInspection) {
  const [old] = await tx
    .select()
    .from(gscUrlInspection)
    .where(
      and(
        eq(gscUrlInspection.connectorId, ctx.connectorId),
        eq(gscUrlInspection.page, result.page),
      ),
    )
    .orderBy(desc(gscUrlInspection.day))
    .limit(1);
  if (old && same(old, result, INSPECTION_FIELDS)) return;
  counted(
    ctx,
    await upsert(
      tx,
      gscUrlInspection,
      [gscUrlInspection.connectorId, gscUrlInspection.page, gscUrlInspection.day],
      [
        {
          connectorId: ctx.connectorId,
          day: seenDay(ctx),
          pageKey: pageKey(ctx, result.page),
          ...result,
        },
      ],
    ),
  );
}
