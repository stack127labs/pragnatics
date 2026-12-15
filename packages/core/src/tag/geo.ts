// Country, region and city of a hit, from a local IP-to-location database
// (docs/script-tracker.md, section 8), so no address ever leaves the
// server. Two free databases, both in the .mmdb format, read by one reader
// (mmdb-lib, MIT):
//
//   dbip      DB-IP Lite City (default): no account needed. CC BY 4.0, so
//             the credit line (GEO_CREDITS.dbip) is shown wherever its
//             locations are.
//   maxmind   MaxMind GeoLite City: used when PRAGNATICS_MAXMIND_ACCOUNT_ID and
//             PRAGNATICS_MAXMIND_LICENSE_KEY are set (a free MaxMind account).
//   none      no location: hits are counted without one.
//
// PRAGNATICS_GEO_DB picks one explicitly. The worker downloads the file once a
// month into PRAGNATICS_GEO_DIR (packages/sync/src/geo-update.ts) and swaps it in
// atomically; the server reads it from the same folder and notices a new
// file within a minute.

import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Reader, type Response } from "mmdb-lib";

export type GeoSource = "dbip" | "maxmind" | "none";
export const GEO_SOURCES = ["dbip", "maxmind", "none"] as const;

/** A credit the app shows as a link wherever locations are. */
export interface GeoCredit {
  text: string;
  url: string;
}

/** The credit each database's licence asks for, shown with locations (as a link). */
export const GEO_CREDITS: Record<"dbip" | "maxmind", GeoCredit> = {
  dbip: { text: "IP Geolocation by DB-IP", url: "https://db-ip.com" },
  maxmind: {
    text: "This product includes GeoLite Data created by MaxMind, available from https://www.maxmind.com",
    url: "https://www.maxmind.com",
  },
};

/** The database file and the file that says where it came from, in the geo folder. */
export const GEO_FILE = "city.mmdb";
export const GEO_INFO = "city.json";

export interface GeoSettings {
  /** Which database to use (PRAGNATICS_GEO_DB, or worked out from the MaxMind settings). */
  source: GeoSource;
  /** PRAGNATICS_GEO_DIR, default ~/.local/share/pragnatics/geo. */
  dir: string;
  /** MaxMind account, when set (never logged or answered). */
  maxmind: { accountId: string; licenseKey: string } | null;
}

/** Reads PRAGNATICS_GEO_DB, PRAGNATICS_GEO_DIR and the MaxMind settings. A wrong value throws a clear message. */
export function readGeoSettings(env: Record<string, string | undefined>): GeoSettings {
  const accountId = (env.PRAGNATICS_MAXMIND_ACCOUNT_ID ?? "").trim();
  const licenseKey = (env.PRAGNATICS_MAXMIND_LICENSE_KEY ?? "").trim();
  if (Boolean(accountId) !== Boolean(licenseKey))
    throw new Error(
      "Set both PRAGNATICS_MAXMIND_ACCOUNT_ID and PRAGNATICS_MAXMIND_LICENSE_KEY to use MaxMind GeoLite, or neither for DB-IP Lite.",
    );
  const maxmind = accountId ? { accountId, licenseKey } : null;
  const given = (env.PRAGNATICS_GEO_DB ?? "").trim().toLowerCase();
  if (given && !(GEO_SOURCES as readonly string[]).includes(given))
    throw new Error(
      `PRAGNATICS_GEO_DB must be dbip, maxmind or none, not "${env.PRAGNATICS_GEO_DB}".`,
    );
  if (given === "maxmind" && !maxmind)
    throw new Error(
      "PRAGNATICS_GEO_DB is maxmind, which needs PRAGNATICS_MAXMIND_ACCOUNT_ID and PRAGNATICS_MAXMIND_LICENSE_KEY (a free MaxMind account).",
    );
  const source = (given || (maxmind ? "maxmind" : "dbip")) as GeoSource;
  const dir =
    (env.PRAGNATICS_GEO_DIR ?? "").trim() ||
    join(homedir(), ".local", "share", "pragnatics", "geo");
  return { source, dir, maxmind };
}

/** What city.json says about the file next to it. */
export interface GeoFileInfo {
  source: "dbip" | "maxmind";
  /** When the worker swapped it in. */
  updatedAt: string;
  /** When its maker built it (the file's own metadata). */
  builtAt: string;
  /** The month the worker asked for (DB-IP) or the build's month (MaxMind), YYYY-MM. */
  month: string;
}

export interface GeoPlace {
  country: string | null;
  /** ISO 3166-2 code like US-CA when the database has one, else the region's English name. */
  region: string | null;
  city: string | null;
}

export interface GeoStatus {
  source: GeoSource;
  updatedAt: string | null;
  /** The credit to show as a link (DB-IP's licence, CC BY 4.0, asks for it). */
  credit: GeoCredit | null;
}

interface GeoRecord {
  country?: { iso_code?: string };
  registered_country?: { iso_code?: string };
  subdivisions?: { iso_code?: string; names?: Record<string, string> }[];
  city?: { names?: Record<string, string> };
}

/**
 * Opens a database file's bytes and checks it is a city database that can
 * answer: throws a clear message otherwise. The worker calls this before it
 * swaps a download in.
 */
export function openGeoDatabase(bytes: Buffer): Reader<Response> {
  let reader: Reader<Response>;
  try {
    reader = new Reader<Response>(bytes);
  } catch (error) {
    throw new Error(`Not a location database (.mmdb): ${(error as Error).message}`);
  }
  const type = reader.metadata.databaseType ?? "";
  if (!/city/i.test(type))
    throw new Error(`The location database is "${type}", not a city database`);
  // One lookup, to be sure the tree and data can be read.
  reader.get("1.1.1.1");
  return reader;
}

/** A database's English name, else any name. */
const nameOf = (names: Record<string, string> | undefined) =>
  names?.en ?? Object.values(names ?? {})[0] ?? null;

/**
 * Country, region and city from one record. The region is Umami's spelling,
 * an ISO 3166-2 code (`US-CA`), when the database has the code (MaxMind);
 * DB-IP Lite has only names, so it is the region's English name there.
 * Adapted from Umami v3.5.0, src/lib/detect.ts (getLocation, getRegionCode);
 * MIT licence: THIRD_PARTY_NOTICES.md.
 */
export function placeOf(found: Response | null): GeoPlace | null {
  if (!found) return null;
  const record = found as GeoRecord;
  const country = record.country?.iso_code ?? record.registered_country?.iso_code ?? null;
  const sub = record.subdivisions?.[0];
  let region: string | null = null;
  if (sub?.iso_code)
    region = country && !sub.iso_code.includes("-") ? `${country}-${sub.iso_code}` : sub.iso_code;
  else region = nameOf(sub?.names);
  const city = nameOf(record.city?.names);
  if (!country && !region && !city) return null;
  return { country, region, city };
}

/**
 * The server's location lookups. Reads the geo folder's database once at
 * start (load) and again within `checkEveryMs` after the worker swaps in a
 * new one. Without a file, or with PRAGNATICS_GEO_DB=none, every lookup is null
 * and status says "none".
 */
export class GeoLookup {
  private reader: Reader<Response> | null = null;
  private info: GeoFileInfo | null = null;
  private mtime = 0;
  private checkedAt = 0;
  private checking: Promise<void> | null = null;

  constructor(
    private readonly settings: Pick<GeoSettings, "source" | "dir">,
    private readonly options: { checkEveryMs?: number; log?: (m: string) => void } = {},
  ) {}

  /** Reads the database now (or notices it is gone or unchanged). */
  async load(): Promise<void> {
    this.checkedAt = Date.now();
    if (this.settings.source === "none") return;
    const file = join(this.settings.dir, GEO_FILE);
    let mtime: number;
    try {
      mtime = (await stat(file)).mtimeMs;
    } catch {
      if (this.reader)
        this.options.log?.(
          `Location database ${file} is gone: hits are counted without a location.`,
        );
      this.reader = null;
      this.info = null;
      this.mtime = 0;
      return;
    }
    if (mtime === this.mtime && this.reader) return;
    try {
      const reader = openGeoDatabase(await readFile(file));
      const info = await readFile(join(this.settings.dir, GEO_INFO), "utf8")
        .then((t) => JSON.parse(t) as GeoFileInfo)
        .catch(() => null);
      this.reader = reader;
      this.mtime = mtime;
      this.info = info ?? {
        source: /geolite|geoip/i.test(reader.metadata.databaseType) ? "maxmind" : "dbip",
        updatedAt: new Date(mtime).toISOString(),
        builtAt: reader.metadata.buildEpoch.toISOString(),
        month: reader.metadata.buildEpoch.toISOString().slice(0, 7),
      };
    } catch (error) {
      this.options.log?.(
        `Location database ${file} could not be read: ${(error as Error).message}`,
      );
    }
  }

  private maybeReload() {
    const every = this.options.checkEveryMs ?? 60_000;
    if (this.checking || Date.now() - this.checkedAt < every) return;
    this.checking = this.load().finally(() => {
      this.checking = null;
    });
  }

  /** Country, region and city of an address, or null (no database, or unknown address). */
  lookup(ip: string): GeoPlace | null {
    this.maybeReload();
    if (!this.reader) return null;
    try {
      return placeOf(this.reader.get(ip));
    } catch {
      return null;
    }
  }

  /** Which database answers, since when, and its credit line (tag-status). */
  status(): GeoStatus {
    this.maybeReload();
    if (!this.reader || !this.info) return { source: "none", updatedAt: null, credit: null };
    return {
      source: this.info.source,
      updatedAt: this.info.updatedAt,
      credit: GEO_CREDITS[this.info.source],
    };
  }
}
