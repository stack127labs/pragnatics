// A row's name as people read it, only for showing: the value itself (a page
// key, a source) stays as stored everywhere else (filters, links, searches).

/**
 * Characters that show as nothing, or look like a plain space: format and
 * control characters, other spaces, and the others Unicode says are not
 * shown (U+2060 WORD JOINER, U+200B, U+00A0, U+FEFF…).
 */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

const encoded = (ch: string) =>
  [...new TextEncoder().encode(ch)]
    .map((b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`)
    .join("");

/** A page key: a path, or a hostname and a path (`docs.example.com/help`). */
const PAGE_KEY = /^(\/|[^\s/?#]+\.[^\s/?#]+\/)/;

/**
 * A name as shown. In a page key an encoded space (`/99%20nights`) reads as
 * a space (`/99 nights`); a plain space, which page keys write encoded and
 * only a key stored before can hold, shows as `%20`, so `/a b` and `/a%20b`
 * never look the same. In any name, characters that show as nothing or look
 * like a space are written encoded (`/a%E2%81%A0b`), which a page key never
 * holds encoded (it decodes them), so two keys never look the same.
 */
export function shownName(name: string): string {
  const seen = name.replace(UNSEEN, (ch) => (ch === " " ? ch : encoded(ch)));
  return PAGE_KEY.test(name) ? seen.replace(/%20| /g, (m) => (m === " " ? "%20" : " ")) : seen;
}
