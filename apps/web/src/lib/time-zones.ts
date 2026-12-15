// Time zones the forms offer: every zone the browser knows, under the same
// canonical names the API saves (packages/core/src/time-zone.ts: Asia/Kolkata,
// never Asia/Calcutta), each once, plus UTC.

import { canonicalTimeZone } from "../../../../packages/core/src/time-zone.ts";

export { canonicalTimeZone };

/** The browser's own zone, canonical; UTC when it has none. */
export function browserTimeZone(): string {
  try {
    return canonicalTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone ?? "") ?? "UTC";
  } catch {
    return "UTC";
  }
}

/** A zone with its offset now ("GMT+5:30"). */
export interface ZoneChoice {
  zone: string;
  offset: string;
}

/** Every zone the browser knows, canonical and sorted, UTC first, with its offset now. */
export function timeZones(now = new Date()): ZoneChoice[] {
  const names = new Set<string>(["UTC"]);
  for (const zone of Intl.supportedValuesOf("timeZone")) {
    const canonical = canonicalTimeZone(zone);
    if (canonical) names.add(canonical);
  }
  const [utc, ...rest] = [...names];
  return [utc as string, ...rest.sort()].map((zone) => {
    let offset = "";
    try {
      offset =
        new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "shortOffset" })
          .formatToParts(now)
          .find((p) => p.type === "timeZoneName")?.value ?? "";
    } catch {}
    return { zone, offset };
  });
}

/** A zone as people read it, under its canonical name: "America/New York", "Asia/Kolkata" (for Asia/Calcutta). */
export const readableZone = (zone: string) =>
  (canonicalTimeZone(zone) ?? zone).replaceAll("_", " ");
