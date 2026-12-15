// The locale numbers and money are written in: the browser's own (so 1234.5
// reads "1,234.5" in English, "1.234,5" in German, "1 234,5" in French).
// Outside a browser (tests, the build) it is English, so answers stay the same.

/** The browser's preferred locale Intl knows, else "en". */
export function browserLocale(
  // Node has a navigator too: only a browser page's counts.
  languages: readonly string[] | undefined = typeof window === "undefined"
    ? undefined
    : navigator.languages,
): string {
  for (const tag of languages ?? []) {
    try {
      const [known] = Intl.NumberFormat.supportedLocalesOf(tag);
      if (known) return known;
    } catch {
      // Not a locale tag: try the next.
    }
  }
  return "en";
}

/** The locale for every number and money format of the app. */
export const LOCALE = browserLocale();
