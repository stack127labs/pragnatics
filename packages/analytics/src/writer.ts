// Keeps the counting copy in step with Postgres. Every change to the counted
// tables leaves a mark (packages/db/src/analytics-dirty.ts); a refresh
// rewrites each marked part from Postgres and then removes its mark. A part
// changed again while it was being rewritten keeps its mark for the next run.

import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  ANALYTICS_BLOCK,
  ANALYTICS_KINDS,
  ANALYTICS_TYPES,
  type AnalyticsKind,
  analyticsMonths,
  type createDb,
  markAnalytics,
} from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { acquirePooled, literal, releasePooled } from "./duck.ts";
import {
  analyticsDir,
  CHUNK_ROWS,
  checkConnectorId,
  checkPart,
  keyRange,
  LAYOUT_VERSION,
  type PartFile,
  parsePartFile,
  partCondition,
  partFileName,
  partKey,
  TABLES,
  type Table,
  table,
} from "./layout.ts";
import { RAW_DAYS_OPEN, readProfile, writeProfile } from "./profile.ts";

type Conn = Pick<ReturnType<typeof createDb>, "db" | "sql">;

export interface RefreshOptions {
  /** Default: analyticsDir(). */
  dir?: string;
  /**
   * Stop starting new parts after this time; the rest waits for the next run.
   * A big part stops after the chunk in hand and goes on next time.
   */
  deadline?: Date;
  /** Rows of one chunk of a part. Default CHUNK_ROWS (tests make it small). */
  chunkRows?: number;
  log?: (message: string) => void;
}

export interface RefreshResult {
  /** busy: another refresh of this connector's copy is running. */
  status: "done" | "more" | "busy";
  /** Parts rewritten. */
  parts: number;
  /** Parts still waiting. */
  waiting: number;
  ms: number;
}

/** Whether a connector's counting copy is fully built with the current layout. */
export async function analyticsReady(connectorId: string, dir = analyticsDir()) {
  const text = await readFile(
    join(dir, checkConnectorId(connectorId), "manifest.json"),
    "utf8",
  ).catch(() => null);
  try {
    return text !== null && (JSON.parse(text) as { version?: number }).version === LAYOUT_VERSION;
  } catch {
    return false; // A broken manifest means the copy is not ready.
  }
}

/** How many parts of a connector's copy are waiting to be rewritten. */
export async function analyticsWaiting(
  conn: { db: Pick<Conn["db"], "execute"> },
  connectorId: string,
) {
  const [row] = await conn.db.execute<{ n: number }>(
    sql`select count(*)::int as n from analytics_dirty where connector_id = ${connectorId}`,
  );
  return row?.n ?? 0;
}

/** Marks every part of a connector's copy, so the next refresh rebuilds all of it. */
export async function markAllAnalytics(conn: Pick<Conn, "db">, connectorId: string) {
  const values = ANALYTICS_KINDS.map((kind) => sql`(${connectorId}::uuid, ${kind}, '*')`);
  await conn.db.execute(sql`
    insert into analytics_dirty (connector_id, kind, part)
    values ${sql.join(values, sql`, `)}
    on conflict (connector_id, kind, part) do update set marked_at = now()`);
}

/** Every part that has rows in Postgres, from the first to the last. */
async function allParts(conn: Pick<Conn, "db">, t: Table, connectorId: string) {
  if (t.split === "block") {
    const rows = await conn.db.execute<{ b: string }>(sql`
      select distinct (id / ${ANALYTICS_BLOCK})::bigint::text as b from ${sql.identifier(t.kind)}
      where connector_id = ${connectorId} order by 1`);
    return rows.map((r) => r.b);
  }
  if ("month" in t.split) {
    const [row] = await conn.db.execute<{ lo: string | null; hi: string | null }>(sql`
      select min(${sql.identifier(t.split.month)})::text as lo, max(${sql.identifier(t.split.month)})::text as hi
      from ${sql.identifier(t.kind)} where connector_id = ${connectorId}`);
    return row?.lo && row.hi ? analyticsMonths(row.lo, row.hi) : [];
  }
  if ("day" in t.split) {
    // Only days with rows (hours are copied for totals days only).
    const rows = await conn.db.execute<{ d: string }>(sql`
      select distinct ${sql.identifier(t.split.day)}::text as d
      from ${sql.identifier(t.kind)} where connector_id = ${connectorId} order by 1`);
    return rows.map((r) => r.d);
  }
  // Property days are the days of their events.
  const table = t.kind === "event_properties" ? "events" : t.kind;
  const col = t.kind === "pageviews" ? "viewed_at" : "occurred_at";
  const [row] = await conn.db.execute<{ lo: string | null; hi: string | null }>(sql`
    select to_char(min(${sql.identifier(col)}) at time zone 'UTC', 'YYYY-MM-DD') as lo,
      to_char(max(${sql.identifier(col)}) at time zone 'UTC', 'YYYY-MM-DD') as hi
    from ${sql.identifier(table)} where connector_id = ${connectorId}`);
  if (!row?.lo || !row.hi) return [];
  const parts: string[] = [];
  for (let d = Date.parse(row.lo); d <= Date.parse(row.hi); d += 86_400_000)
    parts.push(new Date(d).toISOString().slice(0, 10));
  return parts;
}

/**
 * Replaces a `*` mark with a mark for every part that has rows in Postgres
 * or a file on disk. A part whose rows are gone has its file removed when it
 * is rewritten, so an interruption can never leave stale files behind.
 */
async function expandAll(
  conn: Conn,
  copyDir: string,
  connectorId: string,
  kind: AnalyticsKind,
  markedAt: string,
) {
  const t = table(kind);
  const names = await readdir(join(copyDir, kind)).catch(() => [] as string[]);
  const files: string[] = [];
  for (const name of names) {
    const part = parsePartFile(name)?.part;
    if (!part) continue;
    try {
      files.push(checkPart(t, part));
    } catch {
      // A file of another split (an earlier build of this table): never read, removed.
      await rm(join(copyDir, kind, name), { force: true });
    }
  }
  const parts = [...new Set([...(await allParts(conn, t, connectorId)), ...files])];
  await conn.db.transaction(async (tx) => {
    await markAnalytics(tx, connectorId, kind, parts);
    await tx.execute(sql`
      delete from analytics_dirty where connector_id = ${connectorId} and kind = ${kind}
        and part = '*' and marked_at = ${markedAt}::timestamptz`);
  });
}

/**
 * How far a part's rewrite got, kept next to its chunks in `.tmp/<kind>-<part>/`.
 * Only this file says which chunks are done: chunk files are renamed into
 * place once whole, and the folder is renamed away before it is deleted, so
 * no stop can leave progress with some of its chunks gone.
 */
interface PartProgress {
  /** The part's mark when this rewrite started: only that mark is removed when it is done. */
  markedAt: string;
  /** Chunk files written so far: chunk-0000.parquet and on. */
  files: number;
  rows: number;
  /** Key (partKey) of the last row written; null: none yet. */
  after: string[] | null;
  /** Started again because the part's mark changed: the next change is finished from its chunks. */
  restarted?: boolean;
  /**
   * Every row is written and the chunk files are being moved into the
   * part's folder: as `<part>.parquet` (gen null, at most one file) or as
   * generation `gen`. `ids` tell each moved file apart from an older one.
   */
  publish?: { gen: number | null; ids: string[] };
}

/** The folder a part's rewrite works in. */
const workDir = (copyDir: string, kind: AnalyticsKind, part: string) =>
  join(copyDir, ".tmp", `${kind}-${part}`);

const chunkFile = (work: string, i: number) =>
  join(work, `chunk-${String(i).padStart(4, "0")}.parquet`);

async function readProgress(work: string): Promise<PartProgress | null> {
  try {
    const p = JSON.parse(await readFile(join(work, "progress.json"), "utf8")) as PartProgress;
    const ok =
      typeof p.markedAt === "string" &&
      Number.isSafeInteger(p.files) &&
      p.files >= 0 &&
      Number.isSafeInteger(p.rows) &&
      (p.after === null || (Array.isArray(p.after) && p.after.every((v) => typeof v === "string")));
    const publish =
      p.publish === undefined ||
      ((p.publish.gen === null || Number.isSafeInteger(p.publish.gen)) &&
        Array.isArray(p.publish.ids) &&
        p.publish.ids.length === p.files &&
        (p.publish.gen !== null || p.files <= 1));
    return ok && publish ? p : null;
  } catch {
    return null;
  }
}

/** Saved under a temporary name first, so a stop never leaves half a progress file. */
async function saveProgress(work: string, progress: PartProgress) {
  await writeFile(join(work, "progress.json.tmp"), JSON.stringify(progress));
  await rename(join(work, "progress.json.tmp"), join(work, "progress.json"));
}

/** What tells a file apart from any other: a rename keeps it, a rewrite changes it. */
const fileId = async (path: string) => {
  const s = await stat(path, { bigint: true }).catch(() => null);
  return s ? `${s.dev}:${s.ino}:${s.size}` : null;
};

/**
 * Moves a work folder out of the way in one step, then deletes it: a stop
 * during the delete leaves a folder no rewrite reads, never part of one.
 */
async function retire(path: string) {
  const name = `retired-${randomUUID()}`;
  const to = join(dirname(path), name);
  try {
    await rename(path, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  await rm(to, { recursive: true, force: true });
}

/**
 * Writes the rows matching `condition` to a Parquet file at `out`, through a
 * temporary name. Returns the row count (0: no file).
 */
async function exportChunk(conn: Conn, t: Table, condition: string, work: string, out: string) {
  const csv = join(work, "chunk.csv");
  const tmp = `${out}.part`;
  // The key's first column only (a part's time, day or ID: as one-file parts
  // were written before chunks). A chunk's rows are set by its key range, not
  // by their order, and sorting on the whole key (text columns compared in
  // the database's collation) took 6 times as long.
  const order = partKey(t)[0]?.pg;
  const query = `copy (select ${t.columns.map((c) => c.pg).join(", ")} from ${t.from.replace(
    "$WHERE",
    condition,
  )} order by ${order}) to stdout with (format csv)`;
  try {
    // Values are checked by partCondition and quoted by keyRange, and COPY cannot take parameters.
    const readable = await conn.sql.unsafe(query).readable();
    await pipeline(readable, createWriteStream(csv));
    if ((await stat(csv)).size === 0) return 0;
    const columns = t.columns
      .map((c) => `${literal(c.name)}: ${literal(c.type === "TIMESTAMPTZ" ? "BIGINT" : c.type)}`)
      .join(", ");
    const select = t.columns
      .map((c) =>
        c.type === "TIMESTAMPTZ"
          ? `make_timestamp(${c.name})::timestamptz as ${c.name}`
          : `${c.name}`,
      )
      .join(", ");
    await rm(tmp, { force: true });
    const pooled = await acquirePooled({ withFunctions: false });
    let healthy = true;
    let rows: number;
    try {
      const result = await pooled.db.runAndReadAll(`
        copy (select ${select} from read_csv(${literal(csv)}, header = false, auto_detect = false,
          delim = ',', quote = '"', escape = '"', allow_quoted_nulls = false, columns = {${columns}}))
        to ${literal(tmp)} (format parquet, compression zstd, row_group_size 100000, return_stats false)`);
      rows = Number(result.getRows()[0]?.[0] ?? 0);
    } catch (err) {
      healthy = false;
      throw err;
    } finally {
      releasePooled(pooled, healthy);
    }
    await rename(tmp, out);
    return rows;
  } finally {
    await rm(csv, { force: true });
    await rm(tmp, { force: true });
  }
}

export interface PartWrite {
  /** False: the deadline came first; the chunks written so far are kept for the next refresh. */
  finished: boolean;
  rows: number;
  /** The mark this rewrite started from: the one to remove once it is finished. */
  markedAt: string;
}

/**
 * Rewrites one part from Postgres in chunks of at most `chunkRows` rows, cut
 * on the part's key (partKey), so no chunk is big however many rows an hour
 * holds. Each chunk is saved with its progress, so the rewrite stops at
 * `deadline` after the chunk in hand and the next refresh goes on from
 * there, even after a forced stop. When every row is written the chunk files
 * become the part's files (moved, not merged: as quick as a rename each), and
 * readers switch from the old files to the new ones only once all are in
 * place (liveFiles). Every step can be run again after a stop. A part changed
 * again meanwhile keeps its newer mark, so it is written again from the start.
 */
async function writePart(
  conn: Conn,
  copyDir: string,
  connectorId: string,
  t: Table,
  part: string,
  markedAt: string,
  deadline?: Date,
  chunkRows = CHUNK_ROWS,
  log: (message: string) => void = () => {},
): Promise<PartWrite> {
  checkPart(t, part);
  if (!Number.isSafeInteger(chunkRows) || chunkRows < 1) throw new Error("Bad chunk size");
  const folder = join(copyDir, t.kind);
  const work = workDir(copyDir, t.kind, part);
  await mkdir(folder, { recursive: true });
  let progress = await readProgress(work);
  if (progress && !progress.publish)
    for (let i = 0; i < progress.files; i++)
      if (!(await stat(chunkFile(work, i)).catch(() => null))) {
        log(`Counting copy: ${t.kind} ${part} lost a written chunk; writing it again.`);
        progress = null;
        break;
      }
  // The part changed again since this rewrite started: a row whose key
  // moved across the rows already written would be counted twice (or not at
  // all), so start again from the new mark. Only once in a row: a part that
  // changes before every refresh ends (a busy site's today) is then finished
  // from its chunks, and written again for its newer mark, so it always ends.
  let restarted = false;
  if (progress && progress.markedAt !== markedAt && !progress.restarted) {
    log(`Counting copy: ${t.kind} ${part} changed while it was written; starting it again.`);
    progress = null;
    restarted = true;
  }
  if (!progress) {
    // Nothing saved (or not usable): start the part clean.
    await retire(work);
    await mkdir(work, { recursive: true });
    progress = { markedAt, files: 0, rows: 0, after: null, ...(restarted && { restarted }) };
    await saveProgress(work, progress);
  }
  const condition = partCondition(t, connectorId, part);
  const from = (extra: string) => t.from.replace("$WHERE", `${condition}${extra}`);
  const key = partKey(t);
  let first = true;
  while (!progress.publish) {
    // At least one chunk each time, so a part always moves on.
    if (!first && deadline && new Date() >= deadline)
      return { finished: false, rows: progress.rows, markedAt: progress.markedAt };
    first = false;
    // The last row of the next chunk; none: the rest fits in one. Counted
    // first (no sort): most parts fit in one chunk, and finding the last row
    // sorts the rest on the whole key.
    const rest = from(keyRange(t, progress.after, null));
    const [count] = await conn.sql.unsafe<{ n: number }[]>(
      `select count(*)::int as n from (select 1 from ${rest} limit ${chunkRows + 1}) x`,
    );
    const [end] =
      Number(count?.n ?? 0) > chunkRows
        ? await conn.sql.unsafe<Record<string, string>[]>(
            `select ${key.map((k, i) => `${k.pg}::text as k${i}`).join(", ")}
            from ${rest}
            order by ${key.map((k) => k.pg).join(", ")} offset ${chunkRows - 1} limit 1`,
          )
        : [];
    const through = end ? key.map((_, i) => String(end[`k${i}`])) : null;
    const n = await exportChunk(
      conn,
      t,
      `${condition}${keyRange(t, progress.after, through)}`,
      work,
      chunkFile(work, progress.files),
    );
    if (n > 0) progress.files++;
    progress.rows += n;
    if (through) progress.after = through;
    else {
      // Every row is written: name the files' generation before moving any.
      const names = await readdir(folder).catch(() => [] as string[]);
      const gens = names
        .map(parsePartFile)
        .filter((f): f is PartFile => f?.part === part && f.gen !== null)
        .map((f) => f.gen as number);
      const ids: string[] = [];
      for (let i = 0; i < progress.files; i++) ids.push((await fileId(chunkFile(work, i))) ?? "");
      progress.publish = { gen: progress.files > 1 ? Math.max(0, ...gens) + 1 : null, ids };
    }
    await saveProgress(work, progress);
  }
  // Move the chunk files in. A file already moved by a stopped run is known by its id.
  const { gen, ids } = progress.publish;
  const count = progress.files;
  for (let i = 0; i < count; i++) {
    const to = join(folder, partFileName(part, gen, i + 1, count));
    if (await stat(chunkFile(work, i)).catch(() => null)) await rename(chunkFile(work, i), to);
    else if ((await fileId(to)) !== ids[i]) {
      // Neither here nor there: never take a lost chunk for an empty one.
      log(`Counting copy: ${t.kind} ${part} lost a written chunk; writing it again.`);
      await retire(work);
      return writePart(conn, copyDir, connectorId, t, part, markedAt, deadline, chunkRows, log);
    }
  }
  // Readers now use the new files (or, with no rows, nothing); remove the older ones.
  const keep = new Set(
    Array.from({ length: count }, (_, i) => partFileName(part, gen, i + 1, count)),
  );
  for (const name of await readdir(folder).catch(() => [] as string[]))
    if (parsePartFile(name)?.part === part && !keep.has(name))
      await rm(join(folder, name), { force: true });
  return { finished: true, rows: progress.rows, markedAt: progress.markedAt };
}

/**
 * Removes what a stopped refresh left in `.tmp`: loose files, and the work of
 * parts that no longer have a mark. The work of a marked part is kept (less
 * a half-written CSV or chunk), so its rewrite goes on. Runs under the
 * connector's lock, so no refresh is writing there.
 */
async function cleanTemp(conn: Conn, copyDir: string, connectorId: string) {
  const tmp = join(copyDir, ".tmp");
  const entries = await readdir(tmp, { withFileTypes: true }).catch(() => []);
  if (!entries.length) return;
  const marks = await conn.db.execute<{ kind: string; part: string }>(
    sql`select kind, part from analytics_dirty where connector_id = ${connectorId}`,
  );
  const marked = new Set(marks.map((m) => `${m.kind}-${m.part}`));
  for (const entry of entries) {
    const path = join(tmp, entry.name);
    if (entry.isDirectory() && marked.has(entry.name)) {
      for (const name of await readdir(path).catch(() => [] as string[]))
        if (name === "chunk.csv" || name.endsWith(".part") || name.endsWith(".tmp"))
          await rm(join(path, name), { force: true });
    } else if (entry.isDirectory()) await retire(path);
    else await rm(path, { force: true });
  }
}

/**
 * Readies the counting copies for an older Pragnatics that writes each part
 * as one `<part>.parquet` only (before chunked parts): it would count a
 * part's chunk files twice, or read their names as days and fail. Every copy
 * holding chunk files, or chunk work folders in `.tmp`, loses them and its manifest,
 * so the older worker builds that copy again from Postgres; until then its
 * questions are refused as "still building", never answered short. Run only
 * while no worker runs. Returns the connector IDs whose copies were reset.
 */
export async function dropChunkedParts(dir = analyticsDir()): Promise<string[]> {
  const reset: string[] = [];
  for (const entry of await readdir(dir).catch(() => [] as string[])) {
    if (!/^[0-9a-f-]{36}$/.test(entry)) continue;
    const copyDir = join(dir, entry);
    const chunks: string[] = [];
    for (const t of TABLES)
      for (const name of await readdir(join(copyDir, t.kind)).catch(() => [] as string[]))
        if (parsePartFile(name)?.gen != null) chunks.push(join(copyDir, t.kind, name));
    // Chunk work is a folder per part; the older writer leaves only loose files there.
    const work = (
      await readdir(join(copyDir, ".tmp"), { withFileTypes: true }).catch(() => [])
    ).filter((e) => e.isDirectory());
    if (!chunks.length && !work.length) continue;
    // The manifest first: from here the copy is "still building", never half read.
    await rm(join(copyDir, "manifest.json"), { force: true });
    await rm(join(copyDir, "building.json"), { force: true });
    for (const file of chunks) await rm(file, { force: true });
    await rm(join(copyDir, ".tmp"), { recursive: true, force: true });
    reset.push(entry);
  }
  return reset;
}

/**
 * The days a connector's raw rows answer for, as runs of the service's days.
 * A connector with an export: the days copied whole, as committed on the
 * connector config (GA4's BigQuery export: `bigQuery.rawDays`). A connector
 * whose oldest months raw retention saved as totals days: every day from
 * `raw_kept_from` on. Undefined for any other connector (all its days are raw).
 * The stats layer routes each day from them (packages/stats/src/mixed.ts).
 */
async function copiedDays(conn: Conn, connectorId: string) {
  const [row] = await conn.db.execute<{
    linked: boolean;
    days: [string, string][] | null;
    kept: string | null;
  }>(
    sql`select config ? 'bigQuery' as linked, config -> 'bigQuery' -> 'rawDays' as days,
        raw_kept_from::text as kept
      from connectors where id = ${connectorId}`,
  );
  if (row?.linked) return { days: row.days ?? [], fromExport: true };
  if (row?.kept)
    return { days: [[row.kept, RAW_DAYS_OPEN]] as [string, string][], fromExport: false };
  return undefined;
}

/**
 * Rewrites the marked parts of one connector's copy. A connector without a
 * copy (or with an older layout) is rebuilt in full, part by part, resuming
 * after an interruption.
 */
export async function refreshAnalytics(
  conn: Conn,
  connectorId: string,
  options: RefreshOptions = {},
): Promise<RefreshResult> {
  const started = performance.now();
  const connector = checkConnectorId(connectorId);
  const dir = options.dir ?? analyticsDir();
  const copyDir = join(dir, connector);
  const log = options.log ?? (() => {});
  const lock = await conn.sql.reserve();
  try {
    const [held] = await lock<{ ok: boolean }[]>`
      select pg_try_advisory_lock(hashtextextended(${`pragnatics-analytics:${connector}`}, 0)) as ok`;
    if (!held?.ok)
      return {
        status: "busy",
        parts: 0,
        waiting: await analyticsWaiting(conn, connector),
        ms: performance.now() - started,
      };
    try {
      const manifest = join(copyDir, "manifest.json");
      const marker = join(copyDir, "building.json");
      const version = (file: string) =>
        readFile(file, "utf8")
          .then((s) => (JSON.parse(s) as { version?: number }).version)
          .catch(() => undefined);
      // No copy yet, or an older layout: rebuild everything. The manifest is
      // written only once the whole copy is built; until then questions are
      // refused instead of answered from a partial copy. The marker lets an
      // interrupted build continue instead of starting over.
      const building = (await version(manifest)) !== LAYOUT_VERSION;
      if (building && (await version(marker)) !== LAYOUT_VERSION) {
        log(`Building the counting copy for connector ${connector} (layout ${LAYOUT_VERSION}).`);
        await rm(manifest, { force: true });
        await mkdir(copyDir, { recursive: true });
        await markAllAnalytics(conn, connector);
        await writeFile(marker, JSON.stringify({ version: LAYOUT_VERSION }));
      }
      // What a stopped refresh left behind (a forced stop can't clean up).
      await cleanTemp(conn, copyDir, connector);
      // Read before the parts: a day copied whole while they are rewritten
      // stays totals until the next refresh, so the copy's rows of a day
      // whose copy was not finished when its part was written never count.
      const rawDays = await copiedDays(conn, connector);
      const profileStale = join(copyDir, "profile.stale");
      let parts = 0;
      const touchedKinds = new Set<AnalyticsKind>();
      for (;;) {
        const marks = await conn.db.execute<{
          kind: AnalyticsKind;
          part: string;
          marked_at: string;
        }>(
          sql`select kind, part, marked_at::text from analytics_dirty
            where connector_id = ${connector} order by (part = '*') desc, kind, part limit 500`,
        );
        if (!marks.length) break;
        for (const m of marks) {
          if (options.deadline && new Date() >= options.deadline)
            return {
              status: "more",
              parts,
              waiting: await analyticsWaiting(conn, connector),
              ms: performance.now() - started,
            };
          if (m.part === "*") {
            await expandAll(conn, copyDir, connector, m.kind, m.marked_at);
            break; // Read the expanded marks.
          }
          const written = await writePart(
            conn,
            copyDir,
            connector,
            table(m.kind),
            m.part,
            m.marked_at,
            options.deadline,
            options.chunkRows,
            log,
          );
          if (!written.finished) {
            log(`Counting copy: ${m.kind} ${m.part} goes on in the next refresh.`);
            return {
              status: "more",
              parts,
              waiting: await analyticsWaiting(conn, connector),
              ms: performance.now() - started,
            };
          }
          // The profile no longer matches the parts once this mark is gone:
          // noted first, so a stop before the profile is rewritten below
          // leaves the note, and the next refresh rewrites it.
          if (!parts) await writeFile(profileStale, "");
          // Only the mark this rewrite started from: a newer change keeps it.
          await conn.db.execute(sql`
            delete from analytics_dirty where connector_id = ${connector} and kind = ${m.kind}
              and part = ${m.part} and marked_at = ${written.markedAt}::timestamptz`);
          // Only now: until the mark is gone, a stop finds the part published from here.
          await retire(workDir(copyDir, m.kind, m.part));
          touchedKinds.add(m.kind);
          parts++;
        }
      }
      // What the copy holds (raw days, totals days, which numbers), read by
      // every question: rewritten whenever a part changed. A day copied
      // whole from an export changes parts (its rows, its totals deleted).
      // Also when the copied days changed since it was written.
      const hadStale = Boolean(await stat(profileStale).catch(() => null));
      const hasProfile = Boolean(await stat(join(copyDir, "profile.json")).catch(() => null));
      const existingProfile =
        hasProfile && !building ? await readProfile(copyDir).catch(() => null) : null;
      const rawDaysChanged =
        existingProfile !== null &&
        JSON.stringify(existingProfile.raw.days) !== JSON.stringify(rawDays?.days);
      if (parts || building || hadStale || !hasProfile || rawDaysChanged) {
        const incremental =
          !building && !hadStale && existingProfile !== null && !rawDaysChanged && parts > 0;
        await writeProfile(
          copyDir,
          rawDays?.days,
          rawDays?.fromExport,
          incremental ? { previous: existingProfile, touchedKinds } : undefined,
        );
        await rm(profileStale, { force: true });
      }
      if (building) {
        // Written to a temporary name first, so a reader never sees half a manifest.
        await writeFile(`${manifest}.tmp`, JSON.stringify({ version: LAYOUT_VERSION }));
        await rename(`${manifest}.tmp`, manifest);
        await rm(marker, { force: true });
      }
      if (parts) log(`Counting copy: rewrote ${parts} parts for connector ${connector}.`);
      return { status: "done", parts, waiting: 0, ms: performance.now() - started };
    } finally {
      await lock`select pg_advisory_unlock(hashtextextended(${`pragnatics-analytics:${connector}`}, 0))`;
    }
  } finally {
    lock.release();
  }
}

/**
 * Refreshes the copy of every website analytics connector and removes the
 * copies of deleted connectors (and of the older per-project layout).
 *
 * Fair to every connector: the ones with the stalest waiting change go first,
 * and each with work gets an equal share of the time left (time one does not
 * use passes on), so one busy site can't keep the others stale. Connectors
 * with nothing waiting go last; they finish at once.
 */
export async function refreshAllAnalytics(conn: Conn, options: RefreshOptions = {}) {
  const dir = options.dir ?? analyticsDir();
  const rows = await conn.db.execute<{
    id: string;
    oldest: string | null;
    linked: boolean;
    days: [string, string][] | null;
    kept: string | null;
  }>(sql`
    select c.id::text as id, min(d.marked_at)::text as oldest,
      c.config ? 'bigQuery' as linked,
      c.config -> 'bigQuery' -> 'rawDays' as days,
      c.raw_kept_from::text as kept
    from connectors c left join analytics_dirty d on d.connector_id = c.id
    where c.type in (${sql.join(
      ANALYTICS_TYPES.map((t) => sql`${t}`),
      sql`, `,
    )})
    group by c.id, c.created_at
    order by min(d.marked_at) asc nulls last, c.created_at`);
  const work: string[] = [];
  const rest: string[] = [];
  const skipped: (RefreshResult & { connectorId: string })[] = [];
  for (const r of rows) {
    if (r.oldest !== null || !(await analyticsReady(r.id, dir))) {
      work.push(r.id);
      continue;
    }
    const copyDir = join(dir, checkConnectorId(r.id));
    const [stale, profileFile, tmpEntries] = await Promise.all([
      stat(join(copyDir, "profile.stale")).catch(() => null),
      readFile(join(copyDir, "profile.json"), "utf8").catch(() => null),
      readdir(join(copyDir, ".tmp")).catch(() => [] as string[]),
    ]);
    let canSkip = false;
    if (!stale && profileFile && tmpEntries.length === 0) {
      try {
        const prof = JSON.parse(profileFile) as { raw?: { days?: [string, string][] } };
        const expected = r.linked ? (r.days ?? []) : r.kept ? [[r.kept, RAW_DAYS_OPEN]] : undefined;
        if (JSON.stringify(prof.raw?.days) === JSON.stringify(expected)) canSkip = true;
      } catch {
        // Broken profile: refresh it.
      }
    }
    if (canSkip) skipped.push({ connectorId: r.id, status: "done", parts: 0, waiting: 0, ms: 0 });
    else rest.push(r.id);
  }
  const results: (RefreshResult & { connectorId: string })[] = [];
  const order = [...work, ...rest];
  for (const [index, id] of order.entries()) {
    const now = Date.now();
    if (options.deadline && now >= options.deadline.getTime()) break;
    const sharing = work.length - index;
    const deadline =
      options.deadline && sharing > 0
        ? new Date(now + (options.deadline.getTime() - now) / sharing)
        : options.deadline;
    results.push({
      connectorId: id,
      ...(await refreshAnalytics(conn, id, { ...options, deadline })),
    });
  }
  results.push(...skipped);
  const known = new Set(rows.map((c) => c.id.toLowerCase()));
  for (const entry of await readdir(dir).catch(() => [] as string[]))
    if (/^[0-9a-f-]{36}$/.test(entry) && !known.has(entry))
      await rm(join(dir, entry), { recursive: true, force: true });
  return results;
}
