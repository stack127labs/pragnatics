// Runs the stats layer's counting queries on the counting copy. Each query
// gets its own DuckDB connection with views named like the Postgres tables
// (pageviews, events, event_properties, visits, visitors and the totals
// tables), with raw day files limited to the days the question covers, so the
// same SQL reads only the files it needs.

import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { DuckDBConnection, DuckDBPreparedStatement } from "@duckdb/node-api";
import type { AnalyticsKind } from "@pragnatics/db";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { acquirePooled, literal, type PooledConnection, releasePooled } from "./duck.ts";
import {
  analyticsDir,
  checkConnectorId,
  liveFiles,
  type PartFile,
  TABLES,
  type Table,
} from "./layout.ts";
import { type CopyProfile, readProfile } from "./profile.ts";
import { analyticsReady } from "./writer.ts";

const dialect = new PgDialect();
const TABLE_BY_KIND = new Map<AnalyticsKind, Table>(TABLES.map((t) => [t.kind, t]));
const TABLE_NAME_RE = new RegExp(`\\b(${TABLES.map((t) => t.kind).join("|")})\\b`, "gi");

function referencedTables(sqlText: string): Table[] {
  const seen = new Set<AnalyticsKind>();
  const out: Table[] = [];
  for (const m of sqlText.matchAll(TABLE_NAME_RE)) {
    const kind = m[1]?.toLowerCase() as AnalyticsKind;
    if (seen.has(kind)) continue;
    seen.add(kind);
    const t = TABLE_BY_KIND.get(kind);
    if (t) out.push(t);
  }
  return out;
}

async function fileSig(path: string): Promise<string | null> {
  const s = await stat(path, { bigint: true }).catch(() => null);
  return s ? `${s.ino}:${s.mtimeNs}:${s.ctimeNs}:${s.size}` : null;
}

interface FolderEntry {
  sig: string;
  files: PartFile[];
  /** Late-column presence per full file path, populated lazily on first query. */
  lateCols?: Map<string, Set<string>>;
}

/** A small table passed with a query, such as a project's page groups. */
export interface ExtraTable {
  columns: Record<string, "BIGINT" | "VARCHAR">;
  rows: Record<string, string | number | null>[];
  /**
   * Optional: a VARCHAR column whose values are lists joined by a line
   * break (`/a\n/b`), each item made a row of its own: millions of rows
   * (a project's listed group pages) are passed as a few long values,
   * which is much faster. The items must not hold a line break.
   */
  split?: string;
}

export interface QueryOptions {
  /** UTC time ranges the question reads. Day files outside them are skipped. Omit for all days. */
  ranges?: [Date, Date][];
  /**
   * Optional YYYY-MM months the question reads of month-split tables
   * (totals_days, totals_breakdowns, totals_period_visitors, totals_day_state).
   * Omit for all months.
   */
  months?: string[];
  /**
   * The service's days a question reads of tables split per service day
   * (totals_hours): other days' files are skipped. Omit for all days.
   */
  days?: string[];
  tables?: Record<string, ExtraTable>;
}

const DAY_MS = 86_400_000;
const DAY_PART = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_PART = /^\d{4}-\d{2}$/;

/** The files of the days that cover the ranges. */
function daysFor(files: PartFile[], ranges: [Date, Date][] | undefined) {
  if (!ranges) return files;
  const wanted = new Set<string>();
  for (const [from, to] of ranges)
    for (let d = Math.floor(from.getTime() / DAY_MS) * DAY_MS; d < to.getTime(); d += DAY_MS)
      wanted.add(new Date(d).toISOString().slice(0, 10));
  return files.filter((f) => wanted.has(f.part));
}

/** Month files overlapping explicit months or ranges (with +/- 1 month safety buffer). */
function monthsFor(
  files: PartFile[],
  months: string[] | undefined,
  ranges: [Date, Date][] | undefined,
) {
  if (months) {
    const wanted = new Set(months);
    return files.filter((f) => !MONTH_PART.test(f.part) || wanted.has(f.part));
  }
  if (!ranges) return files;
  const wanted = new Set<string>();
  const pad = 32 * DAY_MS;
  for (const [from, to] of ranges) {
    const start = new Date(from.getTime() - pad);
    const end = new Date(to.getTime() + pad);
    let y = start.getUTCFullYear();
    let m = start.getUTCMonth() + 1;
    const ey = end.getUTCFullYear();
    const em = end.getUTCMonth() + 1;
    while (y < ey || (y === ey && m <= em)) {
      wanted.add(`${y}-${String(m).padStart(2, "0")}`);
      if (++m > 12) {
        m = 1;
        y++;
      }
    }
  }
  return files.filter((f) => !MONTH_PART.test(f.part) || wanted.has(f.part));
}

/**
 * Times a query is tried when a file it listed was removed before it was
 * read: a refresh replaced that part meanwhile, so listing again finds the
 * new files.
 */
const READ_TRIES = 3;

const empty = (t: Table, extra = "") =>
  `select ${t.columns.map((c) => `null::${c.type} as ${c.name}`).join(", ")}${extra} where false`;

const listOf = (files: string[]) => `[${files.map(literal).join(", ")}]`;

/**
 * A table with late columns (layout.ts): files written before them read
 * them as null, and every row says whether its file was (`late_absent`), so
 * a question can tell "null" from "not written yet". One look at the files'
 * schemas (well under a millisecond for a table's month files).
 */
async function withLate(
  db: DuckDBConnection,
  t: Table,
  files: string[],
  folderEntry: FolderEntry | null,
) {
  const late = t.columns.filter((c) => c.late);
  if (!files.length) return empty(t, ", false as late_absent");
  let present = folderEntry?.lateCols;
  const missing = present ? files.filter((f) => !present?.has(f)) : files;
  if (missing.length) {
    const reader = await db.runAndReadAll(
      `select file_name, name from parquet_schema(${listOf(missing)})
        where name in (${late.map((c) => literal(c.name)).join(", ")})`,
    );
    present ??= new Map<string, Set<string>>();
    for (const file of missing) present.set(file, new Set());
    for (const row of reader.getRows()) {
      const file = String(row[0]);
      let cols = present.get(file);
      if (!cols) {
        cols = new Set();
        present.set(file, cols);
      }
      cols.add(String(row[1]));
    }
    if (folderEntry) folderEntry.lateCols = present;
  }
  const lateNames = late.map((c) => c.name);
  const groups = new Map<string, { cols: Set<string>; files: string[] }>();
  for (const file of files) {
    const cols = present?.get(file) ?? new Set<string>();
    const key = lateNames.filter((n) => cols.has(n)).join(",");
    let g = groups.get(key);
    if (!g) {
      g = { cols, files: [] };
      groups.set(key, g);
    }
    g.files.push(file);
  }
  const parts: string[] = [];
  for (const { cols, files: groupFiles } of groups.values()) {
    const absent = cols.size < late.length;
    const select = t.columns
      .map((c) => (c.late && !cols.has(c.name) ? `null::${c.type} as ${c.name}` : c.name))
      .join(", ");
    parts.push(
      `select ${select}, ${absent ? "true" : "false"} as late_absent from read_parquet(${listOf(groupFiles)})`,
    );
  }
  return parts.join(" union all ");
}

function bind(statement: DuckDBPreparedStatement, params: unknown[]) {
  params.forEach((value, i) => {
    const at = i + 1;
    if (value === null || value === undefined) statement.bindNull(at);
    else if (typeof value === "string") statement.bindVarchar(at, value);
    else if (typeof value === "boolean") statement.bindBoolean(at, value);
    else if (typeof value === "number")
      Number.isInteger(value)
        ? statement.bindBigInt(at, BigInt(value))
        : statement.bindDouble(at, value);
    else if (typeof value === "bigint") statement.bindBigInt(at, value);
    else throw new Error(`Cannot pass ${typeof value} to the counting copy`);
  });
}

/** DuckDB returns big integers as bigint; the stats layer works in numbers. */
const plain = (value: unknown): unknown => (typeof value === "bigint" ? Number(value) : value);

/** The connector's counting copy is still being built, so counts would be incomplete. */
export class CountingCopyNotReady extends Error {
  constructor(connectorId: string) {
    super(
      `Pragnatics is still building the counting copy for connector ${connectorId}. The worker finishes it within a few runs, or run: pnpm cli analytics refresh --connector ${connectorId}. If it lasts longer, check that the server and the worker use the same counting-copy folder (PRAGNATICS_ANALYTICS_DIR).`,
    );
    this.name = "CountingCopyNotReady";
  }
}

export class AnalyticsEngine {
  readonly dir: string;
  private readyCache = new Map<string, { sig: string; ready: boolean }>();
  private profileCache = new Map<string, { sig: string; profile: CopyProfile }>();
  private folderCache = new Map<string, FolderEntry>();

  constructor(dir = analyticsDir()) {
    this.dir = dir;
  }

  private async isReady(connectorId: string): Promise<boolean> {
    const connector = checkConnectorId(connectorId);
    const sig = await fileSig(join(this.dir, connector, "manifest.json"));
    if (!sig) {
      this.readyCache.delete(connector);
      return false;
    }
    const cached = this.readyCache.get(connector);
    if (cached && cached.sig === sig) return cached.ready;
    const ready = await analyticsReady(connector, this.dir);
    this.readyCache.set(connector, { sig, ready });
    return ready;
  }

  private async listFolder(
    folder: string,
    bypassCache: boolean,
  ): Promise<{ sig: string; files: PartFile[]; entry: FolderEntry | null }> {
    if (bypassCache) this.folderCache.delete(folder);
    const sig = await fileSig(folder);
    if (!sig) {
      this.folderCache.delete(folder);
      return { sig: "missing", files: [], entry: null };
    }
    if (!bypassCache) {
      const cached = this.folderCache.get(folder);
      if (cached && cached.sig === sig) {
        return { sig, files: cached.files, entry: cached };
      }
    }
    const files = liveFiles(await readdir(folder).catch(() => [] as string[]));
    const entry: FolderEntry = { sig, files };
    if (this.folderCache.size > 2000) this.folderCache.clear();
    this.folderCache.set(folder, entry);
    return { sig, files, entry };
  }

  /**
   * Makes only the views referenced by the query. Each table's files go into
   * `used` before its view is made: DuckDB opens the files when the view is
   * made, so a refresh that removes one in between fails here, and the caller
   * must already know which files to check before trying again.
   */
  private async views(
    pooled: PooledConnection,
    needed: Table[],
    connectorId: string,
    ranges: [Date, Date][] | undefined,
    used: string[],
    days: string[] | undefined,
    months: string[] | undefined,
    bypassCache: boolean,
  ) {
    if (!needed.length) return;
    const connector = checkConnectorId(connectorId);
    const daySet = days ? new Set(days) : null;
    const listings = await Promise.all(
      needed.map(async (t) => {
        const folder = join(this.dir, connector, t.kind);
        const listed = await this.listFolder(folder, bypassCache);
        return { t, folder, listed };
      }),
    );
    const db = pooled.db;
    for (const { t, folder, listed } of listings) {
      const all = listed.files;
      const picked =
        t.split === "block"
          ? all
          : "month" in t.split
            ? monthsFor(all, months, ranges)
            : "day" in t.split
              ? // Day parts only (a file of another split is not this layout's).
                all.filter((f) => DAY_PART.test(f.part) && (!daySet || daySet.has(f.part)))
              : daysFor(all, ranges);
      const files = picked.map((f) => join(folder, f.name));
      used.push(...files);
      const names = t.columns.map((c) => c.name).join(", ");
      const late = t.columns.filter((c) => c.late);
      const query = !late.length
        ? files.length
          ? `select ${names} from read_parquet(${listOf(files)})`
          : empty(t)
        : await withLate(db, t, files, listed.entry);
      const viewKey = `${connector}:${listed.sig}:${query}`;
      if (!bypassCache && pooled.views.get(t.kind) === viewKey) continue;
      await db.run(`create or replace temp view ${t.kind} as ${query}`);
      pooled.views.set(t.kind, viewKey);
    }
  }

  private async extras(db: DuckDBConnection, tables: Record<string, ExtraTable> = {}) {
    for (const [name, t] of Object.entries(tables)) {
      if (!/^[a-z_]+$/.test(name)) throw new Error(`Bad table name: ${name}`);
      const cols = Object.entries(t.columns);
      if (t.split && t.columns[t.split] !== "VARCHAR")
        throw new Error(`Only a VARCHAR column can be split: ${t.split}`);
      // A split table's joined values go to a table of their own first.
      const into = t.split ? `${name}__joined` : name;
      await db.run(
        `create or replace temp table ${into} (${cols.map(([c, type]) => `${c} ${type}`).join(", ")})`,
      );
      if (t.split)
        await db.run(
          `create or replace temp table ${name} as select ${cols
            .map(([c]) => (c === t.split ? `unnest(string_split(${c}, chr(10))) as ${c}` : c))
            .join(", ")} from ${into}`,
        );
      if (!t.rows.length) continue;
      const appender = await db.createAppender(into, "main", "temp");
      for (const row of t.rows) {
        for (const [c, type] of cols) {
          const v = row[c];
          if (v === null || v === undefined) appender.appendNull();
          else if (type === "BIGINT") appender.appendBigInt(BigInt(v));
          else appender.appendVarchar(String(v));
        }
        appender.endRow();
      }
      appender.closeSync();
      if (t.split)
        await db.run(
          `insert into ${name} select ${cols
            .map(([c]) => (c === t.split ? `unnest(string_split(${c}, chr(10)))` : c))
            .join(", ")} from ${into}`,
        );
    }
  }

  /**
   * What a connector's copy holds: its raw days, its totals days and the numbers
   * and breakdowns they have. Refused like a query while the copy is building.
   */
  async profile(connectorId: string): Promise<CopyProfile> {
    if (!(await this.isReady(connectorId))) throw new CountingCopyNotReady(connectorId);
    const connector = checkConnectorId(connectorId);
    const copyDir = join(this.dir, connector);
    const sig = await fileSig(join(copyDir, "profile.json"));
    if (sig) {
      const cached = this.profileCache.get(connector);
      if (cached && cached.sig === sig) return cached.profile;
    }
    const profile = await readProfile(copyDir);
    if (sig) this.profileCache.set(connector, { sig, profile });
    return profile;
  }

  /**
   * When the connector's copy last changed: the time its profile.json was
   * written, which the refresh does whenever a part was rewritten or the
   * build finished (writer.ts). Null when there is no copy yet. A file
   * check, no counting: cheap enough to ask every minute.
   */
  async changedAt(connectorId: string): Promise<Date | null> {
    const copy = join(this.dir, checkConnectorId(connectorId));
    const times = await Promise.all(
      ["profile.json", "manifest.json"].map((f) =>
        stat(join(copy, f)).then(
          (s) => s.mtimeMs,
          () => null,
        ),
      ),
    );
    const known = times.filter((t): t is number => t !== null);
    return known.length ? new Date(Math.max(...known)) : null;
  }

  /** Runs a query built with drizzle's `sql` (Postgres-style `$1` parameters) on one connector's copy. */
  async query<T = Record<string, unknown>>(
    connectorId: string,
    query: SQL,
    options: QueryOptions = {},
  ): Promise<T[]> {
    if (!(await this.isReady(connectorId))) throw new CountingCopyNotReady(connectorId);
    return this.run<T>(
      query,
      options.tables,
      connectorId,
      options.ranges,
      options.days,
      options.months,
    );
  }

  /**
   * Runs a query on the passed tables only, with no connector's copy: for
   * lists that are sorted and paged in DuckDB when there is no copy to read
   * (a project without analytics, or while its copy is being built).
   */
  async queryTables<T = Record<string, unknown>>(
    query: SQL,
    tables: Record<string, ExtraTable>,
  ): Promise<T[]> {
    return this.run<T>(query, tables);
  }

  private async run<T>(
    query: SQL,
    tables: Record<string, ExtraTable> | undefined,
    connectorId?: string,
    ranges?: [Date, Date][],
    days?: string[],
    months?: string[],
  ): Promise<T[]> {
    for (let tries = 1; ; tries++) {
      const used: string[] = [];
      try {
        return await this.runOnce<T>(
          query,
          tables,
          connectorId,
          ranges,
          used,
          days,
          months,
          tries > 1,
        );
      } catch (error) {
        if (tries >= READ_TRIES || !used.length) throw error;
        const gone = await Promise.all(
          used.map((f) =>
            stat(f).then(
              () => false,
              () => true,
            ),
          ),
        );
        if (!gone.some(Boolean)) throw error;
      }
    }
  }

  private async runOnce<T>(
    query: SQL,
    tables: Record<string, ExtraTable> | undefined,
    connectorId: string | undefined,
    ranges: [Date, Date][] | undefined,
    used: string[],
    days: string[] | undefined,
    months: string[] | undefined,
    bypassCache: boolean,
  ): Promise<T[]> {
    const { sql: text, params } = dialect.sqlToQuery(query);
    const needed = connectorId ? referencedTables(text) : [];
    const pooled = await acquirePooled();
    const db = pooled.db;
    let healthy = true;
    try {
      if (connectorId)
        await this.views(pooled, needed, connectorId, ranges, used, days, months, bypassCache);
      await this.extras(db, tables);
      const statement = await db.prepare(text);
      bind(statement, params);
      const reader = await statement.runAndReadAll();
      const names = reader.columnNames();
      return reader.getRows().map((row) => {
        const out: Record<string, unknown> = {};
        names.forEach((name, i) => {
          out[name] = plain(row[i]);
        });
        return out as T;
      });
    } catch (err) {
      healthy = false;
      throw err;
    } finally {
      if (healthy && tables) {
        try {
          for (const [name, t] of Object.entries(tables)) {
            await db.run(`drop table if exists ${name}`);
            if (t.split) await db.run(`drop table if exists ${name}__joined`);
          }
        } catch {
          healthy = false;
        }
      }
      releasePooled(pooled, healthy);
    }
  }
}
