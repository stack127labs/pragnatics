// The worker's download of the location database for Pragnatics' tag
// (packages/core/src/tag/geo.ts, docs/script-tracker.md section 8):
//
//   dbip      DB-IP Lite City, https://download.db-ip.com/free/dbip-city-lite-YYYY-MM.mmdb.gz,
//             once a month: this month's, or last month's early in a month
//             before it is out (then this month's is tried again on a later
//             run, 6 hours apart; a month already installed is never
//             downloaded again).
//   maxmind   MaxMind GeoLite City with the owner's account ID and licence
//             key, checked against MaxMind's published SHA-256. Checked once a
//             week (the GeoLite licence asks for prompt updates) with a HEAD
//             request, which doesn't count against MaxMind's daily download
//             limit; downloaded only when its Last-Modified is new.
//
// Every download is checked before it is used: the gzip must be whole (its
// own checksum), MaxMind's file must match its SHA-256, and the result must
// open as a city database that answers a lookup. Only then is it swapped in,
// with a rename in the same folder, so the server never reads half a file.
// A failed download keeps the database there is, and is tried again after
// 6 hours. Nothing here runs in tests against the network: `fetch` is
// injected.

import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  GEO_FILE,
  GEO_INFO,
  type GeoFileInfo,
  type GeoSettings,
  openGeoDatabase,
} from "@pragnatics/core";

/** Where the failure of the last try is kept (to wait before the next). */
const STATE_FILE = "update.json";
/** Wait this long after a failed download. */
export const GEO_RETRY_MS = 6 * 3_600_000;
/** Largest download accepted (compressed), and largest database (uncompressed). */
const MAX_DOWNLOAD = 300 * 1024 * 1024;
const MAX_DATABASE = 600 * 1024 * 1024;
/** MaxMind's database is checked this often. */
export const MAXMIND_CHECK_MS = 7 * 86_400_000;

export const DBIP_URL = (month: string) =>
  `https://download.db-ip.com/free/dbip-city-lite-${month}.mmdb.gz`;
export const MAXMIND_URL =
  "https://download.maxmind.com/geoip/databases/GeoLite2-City/download?suffix=tar.gz";

export interface GeoUpdateResult {
  status: "current" | "updated" | "skipped" | "failed" | "waiting";
  message: string;
}

export interface GeoUpdateOptions {
  settings: GeoSettings;
  /** Default: the global fetch. Tests pass their own. */
  fetch?: typeof fetch;
  now?: Date;
  /** Give up the download at this time. */
  deadline?: Date;
  /** Download even when this month's database is there. */
  force?: boolean;
}

/** city.json as the worker writes it: the file's info, and for MaxMind when it was last checked. */
interface StoredInfo extends GeoFileInfo {
  /** MaxMind: when the worker last asked whether a newer file exists. */
  checkedAt?: string;
  /** MaxMind: the download's Last-Modified header, to compare with the next check. */
  lastModified?: string;
}

const month = (d: Date) => d.toISOString().slice(0, 7);
const previousMonth = (d: Date) =>
  month(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 15)));

/** Writes a file with a rename in the same folder, so a reader sees the old file or the new one. */
async function writeAtomic(dir: string, name: string, data: string | Buffer) {
  const tmp = join(dir, `${name}.${randomBytes(6).toString("hex")}.tmp`);
  await writeFile(tmp, data);
  await rename(tmp, join(dir, name));
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return null;
  }
}

/** The body of a response, at most `max` bytes. */
async function body(res: Response, max: number): Promise<Buffer> {
  const length = Number(res.headers.get("content-length") ?? 0);
  if (length > max) throw new Error(`the download is ${length} bytes, more than ${max}`);
  const chunks: Buffer[] = [];
  let size = 0;
  if (!res.body) return Buffer.alloc(0);
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > max) throw new Error(`the download is larger than ${max} bytes`);
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function gunzip(bytes: Buffer): Buffer {
  try {
    return gunzipSync(bytes, { maxOutputLength: MAX_DATABASE });
  } catch (error) {
    throw new Error(`the download is not a whole gzip file: ${(error as Error).message}`);
  }
}

/** The file ending in `name` in a tar archive (MaxMind's download). */
export function fileFromTar(tar: Buffer, name: string): Buffer | null {
  for (let at = 0; at + 512 <= tar.length; ) {
    const head = tar.subarray(at, at + 512);
    if (head.every((b) => b === 0)) break;
    const text = (from: number, to: number) =>
      head.subarray(from, to).toString("utf8").replace(/\0.*$/s, "");
    const prefix = text(345, 500);
    const path = prefix ? `${prefix}/${text(0, 100)}` : text(0, 100);
    const size = Number.parseInt(text(124, 136).trim() || "0", 8);
    const type = text(156, 157);
    const start = at + 512;
    if ((type === "0" || type === "") && (path === name || path.endsWith(`/${name}`)))
      return tar.subarray(start, start + size);
    at = start + Math.ceil(size / 512) * 512;
  }
  return null;
}

/**
 * Brings the location database up to date when it is due: DB-IP when the
 * folder doesn't have this month's file (judged by the month the file is
 * for, not when it was downloaded), MaxMind once a week when its file is
 * newer. Checks a download and swaps it in. Answers what happened, in one
 * line for the worker's log.
 */
export async function updateGeoDatabase(options: GeoUpdateOptions): Promise<GeoUpdateResult> {
  const { settings } = options;
  const now = options.now ?? new Date();
  const doFetch = options.fetch ?? fetch;
  if (settings.source === "none")
    return { status: "skipped", message: "location lookups are off (PRAGNATICS_GEO_DB=none)" };
  const dir = settings.dir;
  const info = await readJson<StoredInfo>(join(dir, GEO_INFO));
  const same = !options.force && info?.source === settings.source ? info : null;
  if (same?.source === "dbip" && same.month === month(now))
    return { status: "current", message: `location database is this month's (${same.month})` };
  if (
    same?.source === "maxmind" &&
    now.getTime() - new Date(same.checkedAt ?? same.updatedAt).getTime() < MAXMIND_CHECK_MS
  )
    return {
      status: "current",
      message: `location database was checked this week (MaxMind GeoLite ${same.month})`,
    };
  const state = await readJson<{ failedAt?: string; error?: string }>(join(dir, STATE_FILE));
  if (
    !options.force &&
    state?.failedAt &&
    now.getTime() - new Date(state.failedAt).getTime() < GEO_RETRY_MS
  )
    return {
      status: "waiting",
      message: `location database: the last try at ${state.failedAt} did not update it (${state.error}); tried again 6 hours later`,
    };
  const signal = options.deadline
    ? AbortSignal.timeout(Math.max(1000, options.deadline.getTime() - Date.now()))
    : undefined;
  try {
    await mkdir(dir, { recursive: true });
    // Files left by a download that was stopped half way.
    for (const name of await readdir(dir))
      if (name.endsWith(".tmp")) await rm(join(dir, name), { force: true });
    let database: Buffer;
    let fileMonth: string;
    let lastModified: string | undefined;
    if (settings.source === "dbip") {
      // This month's file, or last month's before this month's is out; never
      // one already installed (then this month's is tried again later).
      let res: Response | null = null;
      fileMonth = month(now);
      for (const m of [month(now), previousMonth(now)]) {
        if (same?.month === m) {
          await writeFile(
            join(dir, STATE_FILE),
            JSON.stringify({ failedAt: now.toISOString(), error: `${month(now)} not out yet` }),
          );
          return {
            status: "waiting",
            message: `DB-IP Lite for ${month(now)} is not out yet; ${m} stays, tried again in 6 hours`,
          };
        }
        fileMonth = m;
        res = await doFetch(DBIP_URL(m), { signal });
        if (res.status !== 404) break;
      }
      if (!res?.ok) throw new Error(`DB-IP answered ${res?.status}`);
      database = gunzip(await body(res, MAX_DOWNLOAD));
    } else {
      const maxmind = settings.maxmind;
      if (!maxmind) throw new Error("MaxMind needs an account ID and licence key");
      const auth = `Basic ${Buffer.from(`${maxmind.accountId}:${maxmind.licenseKey}`).toString("base64")}`;
      const refused = (status: number) => {
        if (status === 401 || status === 403)
          throw new Error(
            "MaxMind refused the account ID or licence key (PRAGNATICS_MAXMIND_ACCOUNT_ID, PRAGNATICS_MAXMIND_LICENSE_KEY)",
          );
      };
      // A HEAD request first: it doesn't count as a download.
      const head = await doFetch(MAXMIND_URL, {
        method: "HEAD",
        headers: { authorization: auth },
        signal,
      });
      refused(head.status);
      if (!head.ok) throw new Error(`MaxMind answered ${head.status}`);
      lastModified = head.headers.get("last-modified") ?? undefined;
      if (same && lastModified && same.lastModified === lastModified) {
        await writeAtomic(
          dir,
          GEO_INFO,
          `${JSON.stringify({ ...same, checkedAt: now.toISOString() }, null, 2)}\n`,
        );
        await rm(join(dir, STATE_FILE), { force: true });
        return {
          status: "current",
          message: `location database is MaxMind's newest (GeoLite ${same.month})`,
        };
      }
      const res = await doFetch(MAXMIND_URL, { headers: { authorization: auth }, signal });
      refused(res.status);
      if (!res.ok) throw new Error(`MaxMind answered ${res.status}`);
      lastModified = res.headers.get("last-modified") ?? lastModified;
      const archive = await body(res, MAX_DOWNLOAD);
      const sumRes = await doFetch(`${MAXMIND_URL}.sha256`, {
        headers: { authorization: auth },
        signal,
      });
      if (!sumRes.ok) throw new Error(`MaxMind's checksum answered ${sumRes.status}`);
      const expected = (await sumRes.text()).trim().split(/\s+/)[0]?.toLowerCase();
      const actual = createHash("sha256").update(archive).digest("hex");
      if (!expected || expected !== actual)
        throw new Error("the download does not match MaxMind's SHA-256 checksum");
      const file = fileFromTar(gunzip(archive), "GeoLite2-City.mmdb");
      if (!file) throw new Error("the download has no GeoLite2-City.mmdb");
      database = Buffer.from(file);
      fileMonth = month(now);
    }
    const reader = openGeoDatabase(database);
    if (settings.source === "maxmind") fileMonth = month(reader.metadata.buildEpoch);
    const next: StoredInfo = {
      source: settings.source,
      updatedAt: now.toISOString(),
      builtAt: reader.metadata.buildEpoch.toISOString(),
      month: fileMonth,
      ...(settings.source === "maxmind"
        ? { checkedAt: now.toISOString(), ...(lastModified ? { lastModified } : {}) }
        : {}),
    };
    // The info first, then the database, each with a rename: the server
    // reloads both when the database changes, so it never shows old info
    // with a new file.
    await writeAtomic(dir, GEO_INFO, `${JSON.stringify(next, null, 2)}\n`);
    await writeAtomic(dir, GEO_FILE, database);
    await rm(join(dir, STATE_FILE), { force: true });
    return {
      status: "updated",
      message: `location database updated (${settings.source === "dbip" ? "DB-IP Lite" : "MaxMind GeoLite"} ${fileMonth})`,
    };
  } catch (error) {
    const message = (error as Error).message;
    await writeFile(
      join(dir, STATE_FILE),
      JSON.stringify({ failedAt: now.toISOString(), error: message }),
    ).catch(() => {});
    return {
      status: "failed",
      message: `location database download failed (${message}); any file already there is kept; tried again in 6 hours`,
    };
  }
}
