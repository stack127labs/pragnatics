// SEO details: the checklist, the search result breadcrumb and how long text is cut.
import type { LiveCheck } from "./answers.ts";

// ---------------------------------------------------------------------------
// SEO details
// ---------------------------------------------------------------------------

export const TITLE_MAX = 60;
export const DESCRIPTION_MAX = 155;

export interface CheckItem {
  id: string;
  ok: boolean;
  text: string;
  /** Why, in the line's ⓘ: "Search results may cut it after about 155 characters." */
  tip?: string;
}

const chars = (s: string | null | undefined) => (s ? [...s.trim()].length : 0);

/** The checklist under the search-result preview: teal ✓ or amber !, one plain line each. */
export function seoChecklist(c: LiveCheck): CheckItem[] {
  const title = chars(c.title);
  const desc = chars(c.description);
  const h1 = c.h1.filter((h) => h.trim()).length;
  const og = [
    ["title", c.og.title],
    ["description", c.og.description],
    ["image", c.og.image],
  ] as const;
  const missing = og.filter(([, v]) => !v?.trim()).map(([k]) => k);
  return [
    {
      id: "title",
      ok: title > 0 && title <= TITLE_MAX,
      text:
        title === 0
          ? "No title"
          : title > TITLE_MAX
            ? `Title · ${title} characters, may be cut`
            : `Title · ${title} characters`,
      ...(title > TITLE_MAX
        ? { tip: `Search results may cut a title after about ${TITLE_MAX} characters.` }
        : {}),
    },
    {
      id: "description",
      ok: desc > 0 && desc <= DESCRIPTION_MAX,
      text:
        desc === 0
          ? "No meta description"
          : desc > DESCRIPTION_MAX
            ? `Meta description · ${desc} characters, may be cut`
            : `Meta description · ${desc} characters`,
      ...(desc > DESCRIPTION_MAX
        ? {
            tip: `Search results may cut a description after about ${DESCRIPTION_MAX} characters.`,
          }
        : {}),
    },
    {
      id: "h1",
      ok: h1 === 1,
      text:
        h1 === 1
          ? "One main heading (H1)"
          : h1 === 0
            ? "No main heading (H1)"
            : `${h1} main headings (H1): use one`,
    },
    {
      id: "schema",
      ok: c.schemaTypes.length > 0,
      text: c.schemaTypes.length
        ? `Structured data: ${c.schemaTypes.join(", ")}`
        : "No structured data (schema)",
    },
    {
      id: "og",
      ok: missing.length === 0,
      text:
        missing.length === 0
          ? "Social preview: title, description and image (Open Graph)"
          : missing.length === 3
            ? "No social preview tags (Open Graph)"
            : `Social preview has no ${listText(missing)} (Open Graph)`,
    },
  ];
}

/** "a", "a and b", "a, b and c". */
export const listText = (items: readonly string[]) =>
  items.length <= 1
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

/** The search result's breadcrumb: "example.com › blog › how-to-pick-a-tent". */
export function serpCrumb(url: string): string {
  try {
    const u = new URL(url);
    const parts = u.pathname.split("/").filter(Boolean).map(decodeSafe);
    return [u.hostname.replace(/^www\./, ""), ...parts].join(" › ");
  } catch {
    return url;
  }
}

function decodeSafe(s: string) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** A search result cuts long text with "…". */
export const cut = (text: string, max: number) => {
  const c = [...text.trim()];
  return c.length > max
    ? `${c
        .slice(0, max - 1)
        .join("")
        .trimEnd()}…`
    : c.join("");
};
