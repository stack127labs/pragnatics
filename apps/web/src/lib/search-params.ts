// How the router writes and reads the address's query. The same as the
// router's own default (values that look like JSON are read as JSON, so
// `?n=2026` is the number 2026 and a text "2026" is written `"2026"`), with
// one change: a list of plain values is written as the key repeated
// (`?country=US&country=IN`), not as one JSON value
// (`?country=["US","IN"]`), so an address with several filter values stays
// readable. A repeated key reads back as a list; one value reads as itself.
// Its own small file: the router needs it in the first file the app loads.

/** Text the default reader would try as JSON (the router's own test). */
const JSON_START = /^(?:\s|["[{\d-]|fa|nu|tr)/;

type Plain = string | number | boolean;

const isPlain = (v: unknown): v is Plain =>
  typeof v === "string" || typeof v === "number" || typeof v === "boolean";

/** One value as text, as the router's default writes it. */
function valueText(v: unknown): string {
  if (v && typeof v === "object") {
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  }
  if (typeof v === "string") {
    if (!JSON_START.test(v)) return v;
    try {
      JSON.parse(v);
      // It would read back as something else: write it quoted.
      return JSON.stringify(v);
    } catch {
      return v;
    }
  }
  return String(v);
}

/** One value from text, as the router's default reads it. */
function readValue(text: string): unknown {
  if (!JSON_START.test(text)) return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** The router's `stringifySearch`: `?a=1&b=x&b=y`, or "" with nothing to write. */
export function stringifySearch(search: Record<string, unknown>): string {
  const p = new URLSearchParams();
  for (const [key, v] of Object.entries(search)) {
    if (v === undefined) continue;
    if (Array.isArray(v) && v.length > 0 && v.every(isPlain))
      for (const one of v) p.append(key, valueText(one));
    else p.set(key, valueText(v));
  }
  const text = p.toString();
  return text ? `?${text}` : "";
}

/** The router's `parseSearch`. */
export function parseSearch(searchText: string): Record<string, unknown> {
  const text = searchText.startsWith("?") ? searchText.slice(1) : searchText;
  const seen = new Map<string, unknown[]>();
  for (const [key, value] of new URLSearchParams(text)) {
    const list = seen.get(key);
    if (list) list.push(readValue(value));
    else seen.set(key, [readValue(value)]);
  }
  const out: Record<string, unknown> = {};
  for (const [key, list] of seen) out[key] = list.length === 1 ? list[0] : list;
  return out;
}
