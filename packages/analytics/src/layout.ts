// What the counting copy holds and where. Postgres holds the real data;
// these Parquet files are a compact, column-by-column copy that DuckDB counts
// in well under a second. Deleting the folder loses nothing: it is rebuilt.
//
//   <dir>/<connector id>/pageviews/2026-11-21.parquet        one UTC day
//   <dir>/<connector id>/events/2026-11-21.parquet
//   <dir>/<connector id>/event_properties/2026-11-21.parquet
//   <dir>/<connector id>/visits/12.parquet                   IDs 1,200,000 to 1,299,999
//   <dir>/<connector id>/visitors/12.parquet
//   <dir>/<connector id>/totals_days/2026-11.parquet          one month of the service's days
//   <dir>/<connector id>/totals_breakdowns/2026-11.parquet
//   <dir>/<connector id>/totals_period_visitors/2026-11.parquet  weeks and months starting in it
//   <dir>/<connector id>/totals_day_state/2026-11.parquet
//   <dir>/<connector id>/totals_hours/2026-11-21.parquet       pieces of hours of one of those days
//   <dir>/<connector id>/profile.json                         what the copy holds (profile.ts)
//   <dir>/<connector id>/manifest.json                       layout version
//
// One copy per website analytics connector, however many projects
// use it.

import { homedir } from "node:os";
import { join } from "node:path";
import { ANALYTICS_BLOCK, type AnalyticsKind } from "@pragnatics/db";

/**
 * Bump when a table's columns or the layout change: every copy is then
 * rebuilt once. 2: one copy per connector instead of per project. 3: the
 * totals tables, engaged visits, key events, revenue and first seen times.
 * 4: the currency of each event's revenue. 5: new visitors of stored periods,
 * and parts written in chunks (one bump for both). Not bumped for
 * totals_hours (2026-12-07): the table starts empty, and every write of hours
 * marks its days, so no copy has rows to rebuild. It is split per property
 * day, not per month, so the 15-minute today job rewrites two small files,
 * not a month of every hour; files of an
 * earlier test build split per month are not read (not a day part).
 * Not bumped for totals_day_state's in_until (2026-12-08): a `late` column,
 * null in older files (late_absent), whose months read the Postgres marks.
 * Not bumped for events' engagement_ms (2026-12-11): a `late` column too;
 * every event stored before it is null there, as older files read it.
 * Not bumped for is_bot on pageviews/events/visits/visitors (2026-12-14):
 * a `late` column too; no bot rows were stored before it, so older files
 * read it as null (treated as false).
 */
export const LAYOUT_VERSION = 5;

export interface Column {
  name: string;
  /** DuckDB type. */
  type: "BIGINT" | "DOUBLE" | "VARCHAR" | "BOOLEAN" | "TIMESTAMPTZ" | "DATE";
  /** The Postgres expression that reads it. Times are sent as microseconds. */
  pg: string;
  /**
   * Added without a layout bump: files written before it lack it, and read
   * it as null (reader.ts) until their part is written again; their rows'
   * `late_absent` (a column of the table's view) is true.
   */
  late?: boolean;
}

export interface Table {
  kind: AnalyticsKind;
  /**
   * Day files by this UTC time column, ID blocks, month files by this date
   * column (the totals tables, whose days are the service's own days), or
   * day files by this date column (totals_hours: a service day each).
   */
  split: { time: string } | "block" | { month: string } | { day: string };
  columns: Column[];
  /** The Postgres rows of one part. `$WHERE` is replaced with the part's condition. */
  from: string;
}

const id = (name: string, pg = name): Column => ({ name, type: "BIGINT", pg });
const text = (name: string, pg = name): Column => ({ name, type: "VARCHAR", pg });
const time = (name: string, pg = name): Column => ({
  name,
  type: "TIMESTAMPTZ",
  pg: `(extract(epoch from ${pg}) * 1000000)::bigint`,
});
const flag = (name: string, pg = name): Column => ({ name, type: "BOOLEAN", pg });
const real = (name: string, pg = name): Column => ({ name, type: "DOUBLE", pg });
const day = (name: string, pg = name): Column => ({ name, type: "DATE", pg });

/** The numbers of a totals row (null when the service lacks them). */
export const TOTALS_NUMBERS = [
  "visitors",
  "visits",
  "engaged_visits",
  "pageviews",
  "events",
  "visit_seconds",
  "engagement_seconds",
  "new_visitors",
  "key_events",
  "revenue",
] as const;
const numbers = (): Column[] =>
  TOTALS_NUMBERS.map((n) =>
    n.endsWith("_seconds") || n === "key_events" || n === "revenue" ? real(n) : id(n),
  );

export const TABLES: Table[] = [
  {
    kind: "pageviews",
    split: { time: "viewed_at" },
    columns: [
      id("id"),
      time("viewed_at"),
      id("visit_id"),
      id("visitor_id"),
      text("page_key"),
      text("page_title"),
      text("hostname"),
      { ...flag("is_bot"), late: true },
    ],
    from: "pageviews where $WHERE",
  },
  {
    kind: "events",
    split: { time: "occurred_at" },
    columns: [
      id("id"),
      time("occurred_at"),
      id("visit_id"),
      id("visitor_id"),
      text("name"),
      text("page_key"),
      text("hostname"),
      flag("engagement_only"),
      flag("is_key_event"),
      real("revenue"),
      text("currency"),
      // The tag's engagement pings' visible time (visit time counts it).
      { ...id("engagement_ms"), late: true },
      { ...flag("is_bot"), late: true },
    ],
    from: "events where $WHERE",
  },
  {
    kind: "event_properties",
    split: { time: "occurred_at" },
    columns: [
      id("event_id", "ep.event_id"),
      time("occurred_at", "ep.occurred_at"),
      text("key", "ep.key"),
      text("value_type", "ep.value_type"),
      text("text_value", "ep.text_value"),
      // As Postgres writes it, so 5 stays "5" and 1.50 stays "1.50".
      text("number_value", "ep.number_value::text"),
      { name: "boolean_value", type: "BOOLEAN", pg: "ep.boolean_value" },
      time("date_value", "ep.date_value"),
    ],
    // Through events, whose time index finds the day's rows fast.
    from: "events e join event_properties ep on ep.event_id = e.id and ep.occurred_at = e.occurred_at where $WHERE",
  },
  {
    kind: "visits",
    split: "block",
    columns: [
      id("id"),
      text("entry_page_key"),
      text("exit_page_key"),
      text("channel"),
      text("referrer_domain"),
      text("utm_source"),
      text("utm_medium"),
      text("utm_campaign"),
      text("utm_content"),
      text("utm_term"),
      flag("engaged"),
      { ...flag("is_bot"), late: true },
    ],
    from: "visits where $WHERE",
  },
  {
    kind: "visitors",
    split: "block",
    columns: [
      id("id"),
      text("country"),
      text("region"),
      text("city"),
      text("device"),
      text("browser"),
      text("os"),
      text("screen"),
      text("language"),
      time("first_seen_at"),
      { ...flag("is_bot"), late: true },
    ],
    from: "visitors where $WHERE",
  },
  {
    kind: "totals_days",
    split: { month: "date" },
    columns: [day("date"), ...numbers()],
    from: "totals_days where $WHERE",
  },
  {
    kind: "totals_breakdowns",
    split: { month: "date" },
    columns: [
      day("date"),
      text("kind"),
      text("path"),
      text("page_key"),
      text("title"),
      text("channel"),
      text("utm_source"),
      text("utm_medium"),
      text("utm_campaign"),
      text("country"),
      text("region"),
      text("city"),
      text("device"),
      text("browser"),
      text("os"),
      text("event"),
      ...numbers(),
    ],
    from: "totals_breakdowns where $WHERE",
  },
  {
    kind: "totals_period_visitors",
    split: { month: "start" },
    columns: [
      text("kind"),
      text("period"),
      day("start"),
      text("value"),
      text("value2"),
      text("page_key"),
      id("visitors"),
      id("new_visitors"),
    ],
    from: "totals_period_visitors where $WHERE",
  },
  {
    kind: "totals_day_state",
    split: { month: "start" },
    columns: [
      text("period"),
      day("start"),
      text("kind"),
      flag("final"),
      flag("row_limit"),
      flag("other_rows"),
      day("through"),
      flag("complete"),
      // A GA4 page report's mark: when its rows hold the day up to (2026-12-08).
      { ...time("in_until"), late: true },
    ],
    from: "totals_day_state where $WHERE",
  },
  {
    kind: "totals_hours",
    split: { day: "date" },
    columns: [
      day("date"),
      text("kind"),
      time("starts_at"),
      id("minutes"),
      text("path"),
      text("page_key"),
      text("channel"),
      text("utm_source"),
      text("utm_medium"),
      text("utm_campaign"),
      text("country"),
      text("region"),
      text("city"),
      text("device"),
      text("browser"),
      text("os"),
      text("event"),
      ...numbers().filter((c) => c.name !== "visitors"),
    ],
    from: "totals_hours where $WHERE",
  },
];

export const table = (kind: AnalyticsKind) => {
  const t = TABLES.find((x) => x.kind === kind);
  if (!t) throw new Error(`Unknown analytics table: ${kind}`);
  return t;
};

/**
 * Where the counting copy lives: `PRAGNATICS_ANALYTICS_DIR`, or by default
 * `~/.local/share/pragnatics/analytics/<database>`. It sits outside the code, so
 * every release and the CLI share one copy, and it is per database, so a test
 * database can never touch the live copy.
 */
export function analyticsDir(env: Record<string, string | undefined> = process.env) {
  if (env.PRAGNATICS_ANALYTICS_DIR) return env.PRAGNATICS_ANALYTICS_DIR;
  const url = env.DATABASE_URL;
  if (!url)
    throw new Error("Set DATABASE_URL (or PRAGNATICS_ANALYTICS_DIR) to find the counting copy");
  const { hostname, port, pathname } = new URL(url);
  const name = `${hostname || "local"}-${port || "5432"}-${decodeURIComponent(pathname.slice(1)) || "postgres"}`;
  return join(
    homedir(),
    ".local",
    "share",
    "pragnatics",
    "analytics",
    name.replace(/[^\w.-]/g, "_"),
  );
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const BLOCK = /^\d{1,12}$/;

/** Checks a connector ID before it goes into a path or a COPY statement. */
export function checkConnectorId(connectorId: string) {
  if (!UUID.test(connectorId)) throw new Error(`Not a connector ID: ${connectorId}`);
  return connectorId.toLowerCase();
}

/** Checks a part before it goes into a path or a COPY statement. */
export function checkPart(t: Table, part: string) {
  const ok =
    t.split === "block"
      ? BLOCK.test(part)
      : "month" in t.split
        ? MONTH.test(part)
        : DAY.test(part) && !Number.isNaN(Date.parse(part));
  if (!ok) throw new Error(`Not a ${t.kind} part: ${part}`);
  return part;
}

/** The Postgres condition for one part (values are checked, so they can be inlined). */
export function partCondition(t: Table, connectorId: string, part: string) {
  const connector = checkConnectorId(connectorId);
  checkPart(t, part);
  const alias = t.kind === "event_properties" ? "e." : "";
  if (t.split === "block") {
    const start = Number(part) * ANALYTICS_BLOCK;
    return `${alias}connector_id = '${connector}' and ${alias}id >= ${start} and ${alias}id < ${start + ANALYTICS_BLOCK}`;
  }
  if ("month" in t.split)
    return `connector_id = '${connector}' and ${t.split.month} >= '${part}-01' and ${t.split.month} < '${part}-01'::date + interval '1 month'`;
  if ("day" in t.split) return `connector_id = '${connector}' and ${t.split.day} = '${part}'`;
  const col = `${alias}${t.split.time}`;
  return `${alias}connector_id = '${connector}' and ${col} >= '${part}T00:00:00Z' and ${col} < '${part}T00:00:00Z'::timestamptz + interval '1 day'`;
}

/**
 * A part with more rows than this is written in chunks of this many rows,
 * each saved as it is done, so a refresh can stop at its deadline (or be
 * stopped) and the next one goes on from the last chunk instead of starting
 * the part again. However many rows an hour or a day holds, no chunk is bigger.
 */
export const CHUNK_ROWS = 250_000;

/**
 * The columns that order a part's rows and tell every row apart (the table's
 * primary key less the connector): chunks are cut on them (keyset chunks).
 * `cast` is the Postgres type a saved key value is read back as.
 */
export function partKey(t: Table): { pg: string; cast: string }[] {
  const k = (pg: string, cast = "text") => ({ pg, cast });
  switch (t.kind) {
    case "pageviews":
      return [k("viewed_at", "timestamptz"), k("id", "bigint")];
    case "events":
      return [k("occurred_at", "timestamptz"), k("id", "bigint")];
    case "event_properties":
      return [k("e.occurred_at", "timestamptz"), k("ep.id", "bigint")];
    case "visits":
    case "visitors":
      return [k("id", "bigint")];
    case "totals_days":
      return [k("date", "date")];
    case "totals_breakdowns":
      return [
        k("date", "date"),
        ...[
          "kind",
          "path",
          "channel",
          "utm_source",
          "utm_medium",
          "utm_campaign",
          "country",
          "region",
          "city",
          "device",
          "browser",
          "os",
          "event",
        ].map((c) => k(c)),
      ];
    case "totals_period_visitors":
      return [k("start", "date"), k("kind"), k("period"), k("value"), k("value2")];
    case "totals_day_state":
      return [k("start", "date"), k("period"), k("kind")];
    case "totals_hours":
      return [
        k("date", "date"),
        k("kind"),
        k("starts_at", "timestamptz"),
        ...[
          "path",
          "channel",
          "utm_source",
          "utm_medium",
          "utm_campaign",
          "country",
          "region",
          "city",
          "device",
          "browser",
          "os",
          "event",
        ].map((c) => k(c)),
      ];
  }
}

/** A Postgres string literal (COPY cannot take parameters). */
const pgLiteral = (value: string) => {
  if (value.includes("\0")) throw new Error("A key value cannot hold a zero byte");
  return `'${value.replaceAll("'", "''")}'`;
};

/**
 * The part's rows after the key `after` (exclusive) and up to `through`
 * (inclusive), added to its condition. Null ends are open.
 */
export function keyRange(t: Table, after: string[] | null, through: string[] | null) {
  const key = partKey(t);
  const row = (values: string[]) => {
    if (values.length !== key.length) throw new Error(`Bad ${t.kind} chunk key`);
    return `(${values.map((v, i) => `${pgLiteral(v)}::${key[i]?.cast}`).join(", ")})`;
  };
  const cols = `(${key.map((k) => k.pg).join(", ")})`;
  return [after && ` and ${cols} > ${row(after)}`, through && ` and ${cols} <= ${row(through)}`]
    .filter(Boolean)
    .join("");
}

// A part's files in its table's folder:
//   <part>.parquet                 the whole part in one file
//   <part>.g<gen>.<i>of<n>.parquet one of the n files of a part written in
//                                  chunks, generation <gen>
// Readers use <part>.parquet if it is there, else the newest generation
// whose n files are all there, so they see a whole part, old or new, never
// half of one (liveFiles).
const FILE = /^([0-9-]+)(?:\.g(\d+)\.(\d+)of(\d+))?\.parquet$/;

export interface PartFile {
  name: string;
  part: string;
  /** Null: the part's single file. */
  gen: number | null;
  index: number;
  count: number;
}

export function parsePartFile(name: string): PartFile | null {
  const m = FILE.exec(name);
  if (!m?.[1]) return null;
  if (m[2] === undefined) return { name, part: m[1], gen: null, index: 1, count: 1 };
  return { name, part: m[1], gen: Number(m[2]), index: Number(m[3]), count: Number(m[4]) };
}

export const partFileName = (part: string, gen: number | null, index = 1, count = 1) =>
  gen === null ? `${part}.parquet` : `${part}.g${gen}.${index}of${count}.parquet`;

/** The files readers use, by part and then in order: one whole version of each part. */
export function liveFiles(names: string[]): PartFile[] {
  const byPart = new Map<string, PartFile[]>();
  for (const name of names) {
    const f = parsePartFile(name);
    if (!f) continue;
    const list = byPart.get(f.part) ?? [];
    list.push(f);
    byPart.set(f.part, list);
  }
  const out: PartFile[] = [];
  for (const part of [...byPart.keys()].sort()) {
    const files = byPart.get(part) ?? [];
    const single = files.find((f) => f.gen === null);
    if (single) {
      out.push(single);
      continue;
    }
    const gens = new Map<number, PartFile[]>();
    for (const f of files) {
      const gen = f.gen as number;
      let list = gens.get(gen);
      if (!list) {
        list = [];
        gens.set(gen, list);
      }
      list.push(f);
    }
    const complete = [...gens.entries()]
      .filter(([, list]) => {
        const count = list[0]?.count ?? 0;
        const seen = new Set(list.filter((f) => f.count === count).map((f) => f.index));
        return count > 0 && seen.size === count && [...seen].every((i) => i >= 1 && i <= count);
      })
      .sort((a, b) => b[0] - a[0]);
    const newest = complete[0]?.[1];
    if (newest) out.push(...[...newest].sort((a, b) => a.index - b.index));
  }
  return out;
}
