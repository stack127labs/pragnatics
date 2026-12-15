// Time-zone names (IANA) as projects store them. Any name the runtime's Intl
// knows is accepted, in any case and by any alias ("asia/kolkata",
// "Asia/Calcutta", "US/Pacific", "Etc/UTC"), and saved under one canonical
// name, so two spellings of one zone never look like two zones. Intl in
// Node 22 and older browsers still answers with ICU's old names for a few
// renamed zones (Asia/Calcutta for Asia/Kolkata); those are turned into the
// current IANA name. No imports: the web app uses this file too.

/** ICU's old name → the current IANA name, for zones IANA renamed. */
const RENAMED: Record<string, string> = {
  "Africa/Asmera": "Africa/Asmara",
  "America/Buenos_Aires": "America/Argentina/Buenos_Aires",
  "America/Catamarca": "America/Argentina/Catamarca",
  "America/Cordoba": "America/Argentina/Cordoba",
  "America/Godthab": "America/Nuuk",
  "America/Indianapolis": "America/Indiana/Indianapolis",
  "America/Jujuy": "America/Argentina/Jujuy",
  "America/Louisville": "America/Kentucky/Louisville",
  "America/Mendoza": "America/Argentina/Mendoza",
  "Asia/Calcutta": "Asia/Kolkata",
  "Asia/Katmandu": "Asia/Kathmandu",
  "Asia/Rangoon": "Asia/Yangon",
  "Asia/Saigon": "Asia/Ho_Chi_Minh",
  "Atlantic/Faeroe": "Atlantic/Faroe",
  "Europe/Kiev": "Europe/Kyiv",
  "Pacific/Enderbury": "Pacific/Kanton",
  "Pacific/Ponape": "Pacific/Pohnpei",
  "Pacific/Truk": "Pacific/Chuuk",
};

/** The old names of each current name (the other way round). */
const OLD_NAMES = new Map(Object.entries(RENAMED).map(([old, now]) => [now, old]));

/**
 * The canonical name of a time zone, or null when it is not one. Only region
 * names: a bare offset such as "+05:30" is refused, because Postgres reads
 * offsets the other way round (POSIX) and days would shift.
 */
export function canonicalTimeZone(input: string): string | null {
  const name = input.trim();
  if (!name || name.length > 64 || !/^[A-Za-z]/.test(name)) return null;
  let resolved: string;
  try {
    resolved = new Intl.DateTimeFormat("en-US", { timeZone: name }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
  if (!resolved || !/^[A-Za-z]/.test(resolved)) return null;
  if (resolved === "Etc/UTC" || resolved === "Etc/GMT" || resolved === "GMT") return "UTC";
  return RENAMED[resolved] ?? resolved;
}

/**
 * The spellings of a canonical name a database may know, preferred first:
 * the current IANA name, then its old name (an older Postgres may only have
 * Europe/Kiev, not Europe/Kyiv).
 */
export function timeZoneSpellings(canonical: string): string[] {
  const old = OLD_NAMES.get(canonical);
  return old ? [canonical, old] : [canonical];
}

/** Whether two names are the same zone ("Asia/Calcutta" and "Asia/Kolkata"). */
export const sameTimeZone = (a: string, b: string) =>
  (canonicalTimeZone(a) ?? a) === (canonicalTimeZone(b) ?? b);
