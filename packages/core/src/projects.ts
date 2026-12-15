// Project settings checked the same way by the API and the CLI: the time zone
// (any IANA name, saved canonically and in a spelling the database knows),
// the slug made from the name (any script), the week start and how long raw
// rows are kept.

import { randomBytes } from "node:crypto";
import { type Database, sql } from "@pragnatics/db";
import { PragnaticsError } from "./errors.ts";
import { isWeekStart, type WeekStart } from "./range.ts";
import { canonicalTimeZone, timeZoneSpellings } from "./time-zone.ts";

/** A project setting that can't be saved; the message says why. */
export class ProjectSettingInvalid extends PragnaticsError {
  readonly code = "project_setting_invalid";
  constructor(message: string) {
    super(message);
    this.name = "ProjectSettingInvalid";
  }
}

/**
 * The name to save for a time zone: the canonical IANA name ("Asia/Kolkata"
 * for "asia/calcutta"), or its older spelling when this database only knows
 * that one (an older Postgres has Europe/Kiev but not Europe/Kyiv). Days are
 * worked out by Postgres (`at time zone`), so a name it doesn't know is
 * refused.
 */
export async function projectTimeZone(db: Database, input: unknown): Promise<string> {
  const canonical = typeof input === "string" ? canonicalTimeZone(input) : null;
  if (!canonical)
    throw new ProjectSettingInvalid(
      `Unknown time zone: ${String(input).slice(0, 80)}. Use a name like Europe/Berlin or Asia/Kolkata.`,
    );
  if (canonical === "UTC") return canonical;
  const spellings = timeZoneSpellings(canonical);
  const known = await db.execute<{ name: string }>(sql`
    select name from pg_timezone_names where name in (${sql.join(
      spellings.map((s) => sql`${s}`),
      sql`, `,
    )})`);
  const names = new Set(known.map((k) => k.name));
  const name = spellings.find((s) => names.has(s));
  if (!name)
    throw new ProjectSettingInvalid(
      `This database's PostgreSQL does not know the time zone ${canonical}. Update PostgreSQL's time-zone data, or pick a nearby zone.`,
    );
  return name;
}

/** The week start from a setting: 1 Monday, 0 Sunday, 6 Saturday (names work too). */
export function projectWeekStart(input: unknown): WeekStart {
  const byName: Record<string, WeekStart> = { monday: 1, sunday: 0, saturday: 6 };
  const v = typeof input === "string" ? byName[input.trim().toLowerCase()] : input;
  if (!isWeekStart(v))
    throw new ProjectSettingInvalid('Send "weekStart" as "monday", "sunday" or "saturday"');
  return v;
}

/** The fewest and most months of raw rows a project can keep (null: keep everything). */
export const RAW_KEEP_MONTHS = { min: 3, max: 120 } as const;

/** How long raw rows are kept: null (everything) or whole months. */
export function projectRawKeepMonths(input: unknown): number | null {
  if (input === null || input === "all") return null;
  if (
    typeof input !== "number" ||
    !Number.isInteger(input) ||
    input < RAW_KEEP_MONTHS.min ||
    input > RAW_KEEP_MONTHS.max
  )
    throw new ProjectSettingInvalid(
      `Send "rawKeepMonths" as null (keep everything) or a whole number of months from ${RAW_KEEP_MONTHS.min} to ${RAW_KEEP_MONTHS.max}`,
    );
  return input;
}

// ---------------------------------------------------------------------------
// Slugs
// ---------------------------------------------------------------------------

/** Letters NFKD leaves alone, as Latin letters. */
const LATIN: Record<string, string> = {
  ß: "ss",
  æ: "ae",
  ø: "o",
  œ: "oe",
  đ: "d",
  ð: "d",
  ł: "l",
  þ: "th",
  ı: "i",
  ħ: "h",
  ŋ: "ng",
};

/** Cyrillic (Russian, Ukrainian, Belarusian, Serbian, Bulgarian, Kazakh), by common romanisation. */
const CYRILLIC: Record<string, string> = {
  а: "a",
  б: "b",
  в: "v",
  г: "g",
  ґ: "g",
  д: "d",
  ђ: "dj",
  е: "e",
  ё: "yo",
  є: "ye",
  ж: "zh",
  з: "z",
  ѕ: "dz",
  и: "i",
  і: "i",
  ї: "yi",
  й: "y",
  ј: "j",
  к: "k",
  қ: "q",
  л: "l",
  љ: "lj",
  м: "m",
  н: "n",
  ң: "ng",
  њ: "nj",
  о: "o",
  ө: "o",
  п: "p",
  р: "r",
  с: "s",
  т: "t",
  ћ: "c",
  у: "u",
  ў: "u",
  ұ: "u",
  ү: "u",
  ф: "f",
  х: "h",
  һ: "h",
  ц: "ts",
  ч: "ch",
  џ: "dz",
  ш: "sh",
  щ: "shch",
  ъ: "",
  ы: "y",
  ь: "",
  э: "e",
  ю: "yu",
  я: "ya",
  ә: "a",
  ғ: "g",
};

/** Greek, by ELOT 743 (simplified). */
const GREEK: Record<string, string> = {
  α: "a",
  β: "v",
  γ: "g",
  δ: "d",
  ε: "e",
  ζ: "z",
  η: "i",
  θ: "th",
  ι: "i",
  κ: "k",
  λ: "l",
  μ: "m",
  ν: "n",
  ξ: "x",
  ο: "o",
  π: "p",
  ρ: "r",
  σ: "s",
  ς: "s",
  τ: "t",
  υ: "y",
  φ: "f",
  χ: "ch",
  ψ: "ps",
  ω: "o",
};

const SLUG_MAX = 48;

/**
 * Turns a name into Latin letters where a common romanisation exists (accents
 * dropped, Cyrillic and Greek spelled out); other scripts (Chinese, Arabic,
 * Hindi, Thai, …) are left out.
 */
export function romanise(name: string): string {
  let out = "";
  // Cyrillic letters first, whole (й is not и with a mark); then accents
  // are split off and dropped (é, ή).
  for (const whole of name.toLowerCase().normalize("NFC")) {
    const cyrillic = CYRILLIC[whole];
    if (cyrillic !== undefined) {
      out += cyrillic;
      continue;
    }
    for (const ch of whole.normalize("NFKD")) {
      if (/\p{M}/u.test(ch)) continue;
      out += LATIN[ch] ?? GREEK[ch] ?? ch;
    }
  }
  return out;
}

/**
 * The slug a new project's name asks for: lowercase a-z, 0-9 and "-", at
 * most 48 characters. A name with nothing romanisable (only Chinese, Arabic,
 * emoji, …) gets a short readable ID instead (`project-k3x9q2`), so two such
 * projects never become `project` and `project-2`. The database adds "-2",
 * "-3"… when the slug is taken (the projects_slug trigger, migration 0039).
 */
export function projectSlugBase(name: string, random = () => randomBytes(6)): string {
  const slug = romanise(name)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_MAX)
    .replace(/-+$/g, "");
  if (slug) return slug;
  const id = [...random()]
    .map((b) => "abcdefghjkmnpqrstuvwxyz23456789"[b % 31])
    .join("")
    .slice(0, 6);
  return `project-${id.padEnd(6, "x")}`;
}
