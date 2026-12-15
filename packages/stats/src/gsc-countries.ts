// Search Console's country codes. Google gives ISO 3166-1 alpha-3 codes in
// lowercase (usa, ind), plus xkk (Kosovo) and zzz (unknown region). Pragnatics'
// website analytics and its pages use alpha-2 codes (US, IN), so answers give
// both and filters take either. Checked against the ISO list of the system's
// time zone data (/usr/share/zoneinfo/iso3166.tab): all 249 codes.

/** Google's alpha-3 code, then the alpha-2 code. XK is Kosovo, ZZ "Unknown Region". */
const PAIRS = `
afg AF ala AX alb AL dza DZ asm AS and AD ago AO aia AI ata AQ atg AG arg AR arm AM abw AW aus AU aut AT aze AZ
bhs BS bhr BH bgd BD brb BB blr BY bel BE blz BZ ben BJ bmu BM btn BT bol BO bes BQ bih BA bwa BW bvt BV bra BR
iot IO brn BN bgr BG bfa BF bdi BI cpv CV khm KH cmr CM can CA cym KY caf CF tcd TD chl CL chn CN cxr CX cck CC
col CO com KM cog CG cod CD cok CK cri CR civ CI hrv HR cub CU cuw CW cyp CY cze CZ dnk DK dji DJ dma DM dom DO
ecu EC egy EG slv SV gnq GQ eri ER est EE swz SZ eth ET flk FK fro FO fji FJ fin FI fra FR guf GF pyf PF atf TF
gab GA gmb GM geo GE deu DE gha GH gib GI grc GR grl GL grd GD glp GP gum GU gtm GT ggy GG gin GN gnb GW guy GY
hti HT hmd HM vat VA hnd HN hkg HK hun HU isl IS ind IN idn ID irn IR irq IQ irl IE imn IM isr IL ita IT jam JM
jpn JP jey JE jor JO kaz KZ ken KE kir KI prk KP kor KR kwt KW kgz KG lao LA lva LV lbn LB lso LS lbr LR lby LY
lie LI ltu LT lux LU mac MO mdg MG mwi MW mys MY mdv MV mli ML mlt MT mhl MH mtq MQ mrt MR mus MU myt YT mex MX
fsm FM mda MD mco MC mng MN mne ME msr MS mar MA moz MZ mmr MM nam NA nru NR npl NP nld NL ncl NC nzl NZ nic NI
ner NE nga NG niu NU nfk NF mkd MK mnp MP nor NO omn OM pak PK plw PW pse PS pan PA png PG pry PY per PE phl PH
pcn PN pol PL prt PT pri PR qat QA reu RE rou RO rus RU rwa RW blm BL shn SH kna KN lca LC maf MF spm PM vct VC
wsm WS smr SM stp ST sau SA sen SN srb RS syc SC sle SL sgp SG sxm SX svk SK svn SI slb SB som SO zaf ZA sgs GS
ssd SS esp ES lka LK sdn SD sur SR sjm SJ swe SE che CH syr SY twn TW tjk TJ tza TZ tha TH tls TL tgo TG tkl TK
ton TO tto TT tun TN tur TR tkm TM tca TC tuv TV uga UG ukr UA are AE gbr GB usa US umi UM ury UY uzb UZ vut VU
ven VE vnm VN vgb VG vir VI wlf WF esh EH yem YE zmb ZM zwe ZW xkk XK zzz ZZ
`;

const toAlpha2 = new Map<string, string>();
const toGoogle = new Map<string, string>();
const words = PAIRS.trim().split(/\s+/);
for (let i = 0; i + 1 < words.length; i += 2) {
  const [google, alpha2] = [words[i] as string, words[i + 1] as string];
  toAlpha2.set(google, alpha2);
  toGoogle.set(alpha2, google);
}

/** Google's code (usa) as an alpha-2 code (US); null when Google sends one Pragnatics doesn't know. */
export const alpha2Of = (google: string) => toAlpha2.get(google.toLowerCase()) ?? null;

/** A country as people or Pragnatics write it (US, us, USA, usa) as Google's code (usa), or null. */
export function googleCountry(value: string): string | null {
  const v = value.trim();
  if (/^[A-Za-z]{2}$/.test(v)) return toGoogle.get(v.toUpperCase()) ?? null;
  if (/^[A-Za-z]{3}$/.test(v) && toAlpha2.has(v.toLowerCase())) return v.toLowerCase();
  return null;
}
