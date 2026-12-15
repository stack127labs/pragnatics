// GA4's BigQuery export names countries ("United States"); Pragnatics stores ISO
// 3166-1 alpha-2 codes ("US"), as Umami and the GA4 Data API (countryId) do.
// Names come from the English region names Node ships (CLDR, the same list
// Google uses for most names), plus the names GA4 is known to write
// differently.

/** Lowercase, without accents, `&` as `and`, one kind of apostrophe. */
const normal = (name: string) =>
  name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replaceAll("&", "and")
    .replace(/[’`]/g, "'")
    .replace(/\s+/g, " ")
    .trim();

const ALIASES: Record<string, string> = {
  "hong kong": "HK",
  macau: "MO",
  macao: "MO",
  turkey: "TR",
  "czech republic": "CZ",
  "ivory coast": "CI",
  "cote d'ivoire": "CI",
  "democratic republic of the congo": "CD",
  "republic of the congo": "CG",
  "congo (drc)": "CD",
  congo: "CG",
  "palestinian territories": "PS",
  palestine: "PS",
  swaziland: "SZ",
  eswatini: "SZ",
  "macedonia (fyrom)": "MK",
  macedonia: "MK",
  burma: "MM",
  myanmar: "MM",
  "cape verde": "CV",
  "the bahamas": "BS",
  "the gambia": "GM",
  kosovo: "XK",
  curacao: "CW",
  "south korea": "KR",
  "north korea": "KP",
  russia: "RU",
  vietnam: "VN",
  laos: "LA",
  "united states of america": "US",
  usa: "US",
  "vatican city": "VA",
  "st. kitts and nevis": "KN",
  "saint kitts and nevis": "KN",
  "st. lucia": "LC",
  "saint lucia": "LC",
  "st. vincent and grenadines": "VC",
  "saint vincent and the grenadines": "VC",
  "u.s. virgin islands": "VI",
  "british virgin islands": "VG",
  "timor-leste": "TL",
  "east timor": "TL",
};

/**
 * The current ISO 3166-1 alpha-2 codes (249), plus `XK` (Kosovo, which GA4
 * and Umami use). Node also names old and reserved codes, some with the same
 * name as a current one ("United Kingdom" is `GB` and `UK`, "France" `FR` and
 * `FX`), so only these codes are looked up.
 */
export const ISO_COUNTRIES = `
  AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL
  BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV
  CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD
  GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM
  IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK
  LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW
  MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR
  PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS
  ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY
  UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW
`
  .trim()
  .split(/\s+/);

let names: Map<string, string> | null = null;

function table() {
  if (names) return names;
  names = new Map();
  const display = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });
  for (const code of ISO_COUNTRIES) {
    const name = display.of(code);
    if (name && name !== code) names.set(normal(name), code);
  }
  for (const [name, code] of Object.entries(ALIASES)) names.set(normal(name), code);
  return names;
}

/**
 * The ISO code of a country name from GA4's export, or null for an unknown
 * name and GA4's "(not set)".
 */
export function countryCode(name: string | null | undefined): string | null {
  if (!name || name === "(not set)") return null;
  if (/^[A-Z]{2}$/.test(name)) return name;
  return table().get(normal(name)) ?? null;
}
