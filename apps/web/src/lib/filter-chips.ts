// How a filter chip reads: "Page is /blog", "Page is not /about",
// "Countries: India + US" (several values: their traffic together),
// "Page is not /a, /b". Pure text rules for FilterChips.tsx, tested.

import { shownName } from "./page-name.ts";

export interface ChipFilter {
  /** Stable id, e.g. the address key ("page", "country"). */
  id: string;
  /** What is filtered, as people read it: "Page", "Country". */
  field: string;
  /** The field for several values ("Countries"); default: `field` made plural. */
  plural?: string;
  /** The values, as shown: "/blog", "India". One or more. */
  values: string[];
  /** True for "is not": everything except these values. */
  not?: boolean;
  /** Custom comparison verb (e.g. "≥", ">", "<", "≤" for performance filters). */
  verb?: string;
}

/** How many values a chip lists before it says "+ N more". */
export const MAX_VALUES = 3;

/** One value as shown: an empty value is "(none)"; a page as shownName writes it. */
export const valueText = (v: string): string => (v.trim() === "" ? "(none)" : shownName(v));

/**
 * The values joined with `sep`: "India", "India + US", "India + US + UK";
 * more than MAX_VALUES lists the first ones and "+ N more" ("and N more"
 * with a comma): "India + US + 3 more". The full list (`all`) joins every
 * value, for the title.
 */
export function joinValues(values: string[], all = false, sep: " + " | ", " = " + "): string {
  const shown = values.map(valueText);
  if (shown.length === 0) return "(none)";
  const more = sep === ", " ? " and " : sep;
  if (!all && shown.length > MAX_VALUES) {
    const head = shown.slice(0, MAX_VALUES - 1);
    return `${head.join(sep)}${more}${shown.length - head.length} more`;
  }
  return shown.join(sep);
}

/** A field's name for several values: "Pages", "Countries", "Entry pages". */
export function pluralField(field: string): string {
  // Initials stay as they are ("OS: Android + iOS").
  if (/(^|\s)[A-Z]{2,4}$/.test(field)) return field;
  if (/[^aeiou]y$/i.test(field)) return `${field.slice(0, -1)}ies`;
  if (/(s|x|z|ch|sh)$/i.test(field)) return `${field}es`;
  return `${field}s`;
}

/**
 * The chip's three parts: field (muted), verb, value (bold). Several values
 * are their traffic together, so they read as a sum: "Pages: /a + /b".
 * Without them: "Page is not /a, /b".
 */
export function chipParts(f: ChipFilter): { field: string; verb: string; value: string } {
  if (f.verb) return { field: f.field, verb: f.verb, value: joinValues(f.values) };
  if (f.not) return { field: f.field, verb: "is not", value: joinValues(f.values, false, ", ") };
  if (f.values.length > 1)
    return { field: `${f.plural ?? pluralField(f.field)}:`, verb: "", value: joinValues(f.values) };
  return { field: f.field, verb: "is", value: joinValues(f.values) };
}

/** The whole filter in words, every value listed: "Countries: India + US + UK". */
export function filterText(f: ChipFilter): string {
  if (f.verb) return `${f.field} ${f.verb} ${joinValues(f.values, true)}`;
  if (f.not) return `${f.field} is not ${joinValues(f.values, true, ", ")}`;
  if (f.values.length > 1)
    return `${f.plural ?? pluralField(f.field)}: ${joinValues(f.values, true)}`;
  return `${f.field} is ${joinValues(f.values, true)}`;
}

/** The ✕ button's name: "Remove filter: Page is /blog". */
export const removeLabel = (f: ChipFilter): string => `Remove filter: ${filterText(f)}`;

/** Clear all shows from this many chips. */
export const showClearAll = (count: number): boolean => count >= 2;
