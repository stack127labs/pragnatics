// One in-memory DuckDB per process. It holds no data of its own: queries read
// the Parquet files, so any number of processes can count at the same time.

import { availableParallelism, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import {
  BLOB,
  DuckDBBlobValue,
  type DuckDBConnection,
  DuckDBInstance,
  DuckDBScalarFunction,
  type DuckDBVector,
  VARCHAR,
} from "@duckdb/node-api";

let instance: Promise<DuckDBInstance> | undefined;
let functionsReady: Promise<void> | undefined;

export interface PooledConnection {
  db: DuckDBConnection;
  /** Temp view cache keyed by table kind -> `${connector}:${dirSig}:${viewSql}`. */
  views: Map<string, string>;
}

const idlePool: PooledConnection[] = [];
const MAX_POOL = 16;

/** A scalar function of one VARCHAR, run in JavaScript for each non-null value. */
function jsFunction(
  name: string,
  returnType: typeof VARCHAR | typeof BLOB,
  fn: (value: string) => unknown,
) {
  return DuckDBScalarFunction.create({
    name,
    returnType,
    parameterTypes: [VARCHAR],
    mainFunction: (_info, input, output: DuckDBVector) => {
      const values = input.getColumnVector(0);
      for (let i = 0; i < input.rowCount; i++) {
        const v = values.getItem(i);
        output.setItem(i, typeof v === "string" ? (fn(v) as never) : null);
      }
      output.flush();
    },
  });
}

/**
 * Functions that let SQL sort and search exactly as JavaScript does, so a
 * list can be sorted and paged in the counting copy instead of in memory:
 * - `pragnatics_lower(text)`: JavaScript's toLowerCase (DuckDB's lower differs on
 *   a few letters, like `İ` and a word-final `Σ`).
 * - `pragnatics_utf16_key(text)`: a key whose byte order is JavaScript's string
 *   order (`<`, UTF-16 code units). Its UTF-8 bytes, with the lead bytes of
 *   U+E000–U+FFFF (0xEE, 0xEF) moved after those of U+10000 and up (0xF0–0xF4):
 *   UTF-16 puts those last, as surrogates (0xD800–0xDFFF) come before 0xE000.
 * Both run JavaScript for each row, much slower than DuckDB's own. So SQL
 * uses the macros below, which call them only for a text that has a
 * character where the answers differ:
 * - `pragnatics_js_lower(text)`: lower(text), or pragnatics_lower(text) when the text
 *   has a character DuckDB lowers differently (found at start-up, LOWER_SCAN).
 * - `pragnatics_js_key(text)`: the text's UTF-8 bytes (the same key for any text
 *   without U+E000–U+FFFF: pragnatics_utf16_key changes only those lead bytes), or
 *   pragnatics_utf16_key(text).
 */
async function addFunctions(db: Awaited<ReturnType<DuckDBInstance["connect"]>>) {
  db.registerScalarFunction(jsFunction("pragnatics_lower", VARCHAR, (v) => v.toLowerCase()));
  db.registerScalarFunction(
    jsFunction("pragnatics_utf16_key", BLOB, (v) => {
      const bytes = new Uint8Array(Buffer.from(v, "utf8"));
      for (let i = 0; i < bytes.length; i++)
        if (bytes[i] === 0xee) bytes[i] = 0xf5;
        else if (bytes[i] === 0xef) bytes[i] = 0xf6;
      return new DuckDBBlobValue(bytes);
    }),
  );
  const differ = await lowerDiffers(db);
  await db.run(`create or replace macro pragnatics_js_lower(t) as
    case when regexp_matches(t, ${literal(charClass(differ))}) then pragnatics_lower(t) else lower(t) end`);
  await db.run(`create or replace macro pragnatics_js_key(t) as
    case when regexp_matches(t, '[\\x{E000}-\\x{FFFF}]') then pragnatics_utf16_key(t) else encode(t) end`);
}

/**
 * Code points below this are compared at start-up (LOWER_SCAN): every letter
 * with a case is below U+20000 (planes 2 and up have none). A test checks the
 * whole range, so a new DuckDB or Node.js can't add one unseen.
 */
export const LOWER_SCAN = 0x20000;

/**
 * Code points whose DuckDB lower differs from JavaScript's toLowerCase, by
 * themselves; plus `Σ`, which JavaScript lowers by its place in a word.
 */
export async function lowerDiffers(
  db: Awaited<ReturnType<DuckDBInstance["connect"]>>,
  end = LOWER_SCAN,
): Promise<number[]> {
  const found = await db.runAndReadAll(`select i::int as i from range(0, ${end}) r(i)
    where (i < 55296 or i > 57343) and lower(chr(i::int)) is distinct from pragnatics_lower(chr(i::int))
    order by i`);
  const codes = new Set(found.getRows().map((r) => Number(r[0])));
  codes.add(0x3a3);
  return [...codes].sort((a, b) => a - b);
}

/** An RE2 character class of these code points, in runs. */
function charClass(codes: number[]): string {
  const hex = (c: number) => `\\x{${c.toString(16).toUpperCase()}}`;
  const parts: string[] = [];
  for (let i = 0; i < codes.length; ) {
    let j = i;
    while (j + 1 < codes.length && codes[j + 1] === (codes[j] as number) + 1) j++;
    parts.push(
      i === j ? hex(codes[i] as number) : `${hex(codes[i] as number)}-${hex(codes[j] as number)}`,
    );
    i = j + 1;
  }
  return `[${parts.join("")}]`;
}

const MB = 1024 * 1024;
/** DuckDB needs about this much memory per thread to count well. */
const PER_THREAD = 256 * MB;
const MIN_MEMORY = 256 * MB;

export interface DuckSettings {
  /** DuckDB's memory_limit, like "512MB". */
  memoryLimit: string;
  threads: number;
  /** Where DuckDB spills when a question needs more memory than the limit. */
  tempDirectory: string;
}

/**
 * The machine's memory: the container's limit when there is one (cgroups),
 * else the whole machine's.
 */
function machineMemory() {
  const total = totalmem();
  const limit = process.constrainedMemory?.() ?? 0;
  return limit > 0 && limit < total ? limit : total;
}

/**
 * How much memory and how many threads DuckDB may use in this process.
 * The server and the worker each have their own DuckDB, beside Postgres, so
 * the default is a quarter of the machine's (or container's) memory, at
 * least 256 MB, and one thread per 256 MB of that, at most one per CPU:
 * a 1 GB server counts with 256 MB and 1 thread, a 16 GB one with 4 GB and
 * up to 16 threads. A long range on a big site then runs slower on a small
 * server instead of using all its memory. Settings:
 * - `PRAGNATICS_DUCKDB_MEMORY`: "1GB", "512MB" or a share of memory like "40%".
 * - `PRAGNATICS_DUCKDB_THREADS`: a number of threads.
 */
export function duckSettings(
  env: Record<string, string | undefined> = process.env,
  machine = { memory: machineMemory(), cpus: availableParallelism() },
): DuckSettings {
  const memoryText = (env.PRAGNATICS_DUCKDB_MEMORY ?? "").trim();
  let bytes = Math.max(MIN_MEMORY, Math.floor(machine.memory / 4));
  if (memoryText) {
    const m = /^(\d+(?:\.\d+)?)\s*(%|mb|mib|gb|gib)$/i.exec(memoryText);
    const n = Number(m?.[1]);
    const unit = m?.[2]?.toLowerCase();
    if (!m || !(n > 0) || (unit === "%" && n > 100))
      throw new Error(
        `PRAGNATICS_DUCKDB_MEMORY must be like 512MB, 2GB or 40% (of this machine's memory), not "${memoryText}".`,
      );
    bytes =
      unit === "%"
        ? (machine.memory * n) / 100
        : unit === "mb" || unit === "mib"
          ? n * MB
          : n * 1024 * MB;
    bytes = Math.max(64 * MB, Math.floor(bytes));
  }
  const threadsText = (env.PRAGNATICS_DUCKDB_THREADS ?? "").trim();
  let threads = Math.max(1, Math.min(machine.cpus, Math.floor(bytes / PER_THREAD)));
  if (threadsText) {
    if (!/^\d+$/.test(threadsText) || Number(threadsText) < 1)
      throw new Error(
        `PRAGNATICS_DUCKDB_THREADS must be a whole number of threads, 1 or more, not "${threadsText}".`,
      );
    threads = Number(threadsText);
  }
  return {
    memoryLimit: `${Math.floor(bytes / MB)}MB`,
    threads,
    // Per process: two DuckDBs spilling into one folder could clash.
    tempDirectory: join(tmpdir(), `pragnatics-duckdb-${process.pid}`),
  };
}

export function duck(options: { withFunctions?: boolean } = {}) {
  // All times are UTC, like Pragnatics' Postgres sessions; questions convert to
  // the project's time zone explicitly.
  instance ??= (async () => {
    const limits = duckSettings();
    return DuckDBInstance.create(":memory:", {
      TimeZone: "UTC",
      memory_limit: limits.memoryLimit,
      threads: String(limits.threads),
      temp_directory: limits.tempDirectory,
    });
  })();
  const current = instance;
  if (options.withFunctions === false) return current;
  return (async () => {
    const made = await current;
    functionsReady ??= (async () => {
      // Functions belong to the database: every later connection has them.
      const first = await made.connect();
      try {
        await addFunctions(first);
      } finally {
        first.closeSync();
      }
    })();
    await functionsReady;
    return made;
  })();
}

export async function connect(options?: { withFunctions?: boolean }) {
  return (await duck(options)).connect();
}

/**
 * Checks out a DuckDB connection from the in-process pool, creating one when
 * none is idle. Pooled connections remember which temp views they already
 * bound so repeat queries against unchanged Parquet parts skip view creation.
 */
export async function acquirePooled(options?: {
  withFunctions?: boolean;
}): Promise<PooledConnection> {
  // Ensure JS macros are installed before handing out a pooled reader connection.
  const made = await duck(options);
  const reused = idlePool.pop();
  if (reused) return reused;
  return { db: await made.connect(), views: new Map() };
}

/** Returns a healthy pooled connection (or closes it when the pool is full). */
export function releasePooled(conn: PooledConnection, healthy = true) {
  if (!healthy || idlePool.length >= MAX_POOL) {
    conn.views.clear();
    try {
      conn.db.closeSync();
    } catch {
      // Ignore double-close errors.
    }
    return;
  }
  idlePool.push(conn);
}

/** A SQL string literal. */
export const literal = (value: string) => `'${value.replace(/'/g, "''")}'`;
