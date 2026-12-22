// The fields Search Console answers can be filtered by, how filters are checked, and why some cannot be combined.
import { FILTER_OPS, type Filter, type FilterOp } from "../filters.ts";
import { googleCountry } from "../gsc-countries.ts";

/** The fields Search Console answers can be filtered by: one dimension at a time. */
export const GSC_FILTER_FIELDS = ["page", "country", "device", "group"] as const;
export type GscFilterField = (typeof GSC_FILTER_FIELDS)[number];
export type Dimension = "page" | "country" | "device";
/** The stored breakdown a field is answered from: a page group is a set of pages. */
export const DIMENSION: Record<GscFilterField, Dimension> = {
  page: "page",
  group: "page",
  country: "country",
  device: "device",
};
const LABELS: Record<GscFilterField, string> = {
  page: "Page",
  country: "Country",
  device: "Device",
  group: "Page group",
};
const DEVICES = ["DESKTOP", "MOBILE", "TABLET"];
/** Search types Google gives no device for. */
const NO_DEVICE: readonly string[] = ["discover", "googleNews"];
const TYPE_NAMES: Record<string, string> = {
  web: "Web",
  image: "Image",
  video: "Video",
  news: "News",
  discover: "Discover",
  googleNews: "Google News",
  webMultimodal: "Web multimodal",
};

/** A filter (or filters together) Search Console's stored data can't answer: HTTP 400 with this code. */
export class GscFilterUnavailable extends Error {
  readonly code = "filter_unavailable";
}

/** Why `field` can't be picked while `active` is filtered: "Not with Page: …". */
const notWith = (field: GscFilterField, active: GscFilterField) =>
  `Not with ${LABELS[active]}: Search Console's stored data has no ${DIMENSION[active]} by ${DIMENSION[field]}.`;

/** Why a field can't be filtered for a search type at all, or null. */
const offFor = (field: GscFilterField, type: string) =>
  field === "device" && NO_DEVICE.includes(type)
    ? `Google gives no device for ${TYPE_NAMES[type] ?? type}.`
    : null;

/** What each filter field takes, and the fields it can't be combined with (and why). */
export interface GscFilterFieldInfo {
  label: string;
  /** The tests it takes (country and device: `is`, with or without not). */
  ops: FilterOp[];
  /** Not available for this search type at all: why. */
  off: string | null;
  /** Filtered fields it can't be picked with: the reason to show. */
  notWith: Partial<Record<GscFilterField, string>>;
}

export function gscFilterFields(type = "web"): Record<GscFilterField, GscFilterFieldInfo> {
  const info = (field: GscFilterField): GscFilterFieldInfo => ({
    label: LABELS[field],
    ops: field === "page" ? [...FILTER_OPS] : ["is"],
    off: offFor(field, type),
    notWith: Object.fromEntries(
      GSC_FILTER_FIELDS.filter((f) => DIMENSION[f] !== DIMENSION[field]).map((f) => [
        f,
        notWith(field, f),
      ]),
    ),
  });
  return {
    page: info("page"),
    country: info("country"),
    device: info("device"),
    group: info("group"),
  };
}

/**
 * Whether `field` can be picked while the `active` fields are filtered (the
 * Filters component's fieldState): off with a reason, or usable.
 */
export function gscFieldState(field: GscFilterField, active: string[], type = "web") {
  const off = offFor(field, type);
  if (off) return { off, note: null };
  const other = active.find(
    (f): f is GscFilterField => f in LABELS && DIMENSION[f as GscFilterField] !== DIMENSION[field],
  );
  return { off: other ? notWith(field, other) : null, note: null };
}

const textValues = (f: Filter) =>
  Array.isArray(f?.values)
    ? f.values.filter((v): v is string => typeof v === "string" && v.trim() !== "")
    : [];

/**
 * Checks filters and writes their values as Google stores them (country usa,
 * device MOBILE). `allowed`: the fields this answer can be filtered by.
 */
export function checkGscFilters(
  filters: Filter[],
  type: string,
  allowed: readonly GscFilterField[],
  what: string,
): Filter[] {
  const out = filters.map((f): Filter => {
    const field = f?.field as GscFilterField;
    if (!GSC_FILTER_FIELDS.includes(field))
      throw new Error(
        `Search Console answers can be filtered by page, group, country or device, not by ${f?.field}`,
      );
    const op = f.op ?? "is";
    if (!FILTER_OPS.includes(op)) throw new Error(`Unknown filter test: ${op}`);
    if (field !== "page" && op !== "is")
      throw new Error(`${LABELS[field]} filters take only is or is not`);
    const values = textValues(f);
    if (!values.length) throw new Error(`The ${field} filter needs at least one value`);
    const stored = values.map((v) => {
      if (field === "country") {
        const code = googleCountry(v);
        if (!code) throw new Error(`Unknown country "${v}": write a two-letter code like US`);
        return code;
      }
      if (field === "device") {
        const device = v.trim().toUpperCase();
        if (!DEVICES.includes(device))
          throw new Error(`Unknown device "${v}": Google's devices are desktop, mobile and tablet`);
        return device;
      }
      return v;
    });
    const off = offFor(field, type);
    if (off) throw new GscFilterUnavailable(off);
    return { field, op, values: [...new Set(stored)], ...(f.not ? { not: true } : {}) };
  });
  const fields = [...new Set(out.map((f) => f.field as GscFilterField))];
  const other = fields.find((f) => DIMENSION[f] !== DIMENSION[fields[0] as GscFilterField]);
  if (other) {
    const a = fields[0] as GscFilterField;
    throw new GscFilterUnavailable(
      `${LABELS[a]} and ${LABELS[other]} can't be filtered together: Search Console's stored data has no ${DIMENSION[a]} by ${DIMENSION[other]}.`,
    );
  }
  const field = fields.find((f) => !allowed.includes(f));
  if (field)
    throw allowed.length
      ? new GscFilterUnavailable(
          `${what} can't be filtered by ${LABELS[field]}: Search Console's stored data has no ${DIMENSION[allowed[0] as GscFilterField]} by ${DIMENSION[field]}.`,
        )
      : new Error(`${what} take no filters`);
  return out;
}
