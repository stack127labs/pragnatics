// The app's logo and icons, from the brand kit in /brand (see brand/README.md).
// The icon files are served at the paths browsers look for; the logo is put
// inline into the server's own pages so it follows the light or dark colors.

import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";

const brandFile = (path: string) => new URL(`../../../brand/${path}`, import.meta.url);

/** Public path → brand file and its type. */
const ICONS: Record<string, [file: string, type: string]> = {
  "/favicon.ico": ["favicon/favicon.ico", "image/x-icon"],
  "/favicon.svg": ["favicon/favicon.svg", "image/svg+xml"],
  "/apple-touch-icon.png": ["favicon/apple-touch-icon.png", "image/png"],
  "/icon-192.png": ["favicon/icon-192.png", "image/png"],
  "/icon-512.png": ["favicon/icon-512.png", "image/png"],
  "/site.webmanifest": ["favicon/site.webmanifest", "application/manifest+json"],
};

const loaded = new Map<string, Buffer>();

function readBrand(file: string): Buffer {
  let body = loaded.get(file);
  if (!body) {
    body = readFileSync(brandFile(file));
    loaded.set(file, body);
  }
  return body;
}

const readBrandText = (file: string) => readBrand(file).toString("utf8").trim();

const dataUri = (file: string, mimeType: string) =>
  `data:${mimeType};base64,${readBrand(file).toString("base64")}`;

/** Answers a request for one of the icons. Returns false for any other path. */
export function serveIcon(pathname: string, res: ServerResponse): boolean {
  const icon = ICONS[pathname];
  if (!icon) return false;
  const [file, type] = icon;
  res.writeHead(200, { "content-type": type, "cache-control": "public, max-age=86400" });
  res.end(readBrand(file));
  return true;
}

/** Tags for every page's <head>. The theme colours are the pages' own backgrounds (pages.ts). */
export const ICON_TAGS = `<link rel="icon" href="/favicon.ico?v=2" sizes="48x48">
<link rel="icon" href="/favicon.svg?v=2" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png?v=2">
<link rel="manifest" href="/site.webmanifest?v=2">
<meta name="theme-color" content="#101010" media="(prefers-color-scheme: dark)">
<meta name="theme-color" content="#f4f2ec" media="(prefers-color-scheme: light)">`;

/**
 * The logo for the server's own pages: the mark (brand/svg/pragnatics-mark.svg)
 * and "Pragnatics" as one word, "Prag" in the accent and "natics" in the ink.
 * Colours come from the page's CSS (`.logo .ink`, `.logo .dot`, `.logo .prag`
 * in pages.ts), so they follow light and dark. Rules: docs/brand-and-design.md.
 */
export const LOGO_SVG = [
  '<svg class="logo" role="img" aria-label="Pragnatics" viewBox="0 0 156 32">',
  '<g transform="scale(0.32) translate(-11.75 -3.25)">',
  '<polyline class="ink" points="20,86 42,62 58,74 80,44" fill="none" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/>',
  '<circle class="dot" cx="97" cy="27" r="11.5"/></g>',
  '<text x="40" y="23" font-family="system-ui,-apple-system,sans-serif" font-size="20" font-weight="600">',
  '<tspan class="prag">Prag</tspan><tspan class="name">natics</tspan></text></svg>',
].join("");

/** Self-contained inline wordmark SVG for charts and visuals (no external CSS needed). */
function wordmarkSvg(theme: "dark" | "light"): string {
  const ink = theme === "dark" ? "#f2f2ee" : "#1c1c1c";
  const dot = theme === "dark" ? "#5ee6d0" : "#149f8b";
  // Light theme uses teal 700 (#0b7a6a) for small text contrast (5.2:1 on white).
  const prag = theme === "dark" ? "#5ee6d0" : "#0b7a6a";
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Pragnatics" viewBox="0 0 156 32" width="156" height="32">',
    '<g transform="scale(0.32) translate(-11.75 -3.25)">',
    `<polyline points="20,86 42,62 58,74 80,44" fill="none" stroke="${ink}" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/>`,
    `<circle cx="97" cy="27" r="11.5" fill="${dot}"/></g>`,
    '<text x="40" y="23" font-family="&quot;Geist&quot;, ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="20" font-weight="600">',
    `<tspan fill="${prag}">Prag</tspan><tspan fill="${ink}">natics</tspan></text></svg>`,
  ].join("");
}

export const PRAGNATICS_DEVELOPER = "stack127";
export const PRAGNATICS_WEBSITE_URL = "https://stack127.com/pragnatics";

export interface McpIcon {
  src: string;
  mimeType: string;
  sizes: string[];
}

/** Base URL of an https:// publicUrl (preserving any subpath, trimming trailing slashes). */
export function httpsBaseUrl(publicUrl: string): string | undefined {
  try {
    const parsed = new URL(publicUrl);
    if (parsed.protocol !== "https:") return undefined;
    const path = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${path}`;
  } catch {
    return undefined;
  }
}

/**
 * MCP server icons (`serverInfo.icons`, MCP 2025-11-25). Inline data URIs come
 * first so self-hosted installs on localhost, LAN or private networks still
 * show an icon; https:// URLs follow when hosted over HTTPS.
 */
export function mcpServerIcons(publicUrl: string): McpIcon[] {
  const icons: McpIcon[] = [
    {
      src: dataUri("favicon/icon-192.png", "image/png"),
      mimeType: "image/png",
      sizes: ["192x192"],
    },
    {
      src: dataUri("favicon/favicon.svg", "image/svg+xml"),
      mimeType: "image/svg+xml",
      sizes: ["any"],
    },
  ];
  const base = httpsBaseUrl(publicUrl);
  if (base) {
    icons.push(
      { src: `${base}/icon-192.png`, mimeType: "image/png", sizes: ["192x192"] },
      { src: `${base}/favicon.svg`, mimeType: "image/svg+xml", sizes: ["any"] },
    );
  }
  return icons;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

let cachedBrandKit: Readonly<ReturnType<typeof buildBrandKit>> | null = null;

/**
 * Colours mirror the single-source CSS theme files (tested in brand.test.ts):
 * - apps/web/src/ui/supabase/build/css/themes/dark.css and light.css
 * - apps/web/src/ui/supabase/build/css/source/semantic.css
 * - apps/web/src/ui/supabase/config/css/charts.css and colors.css
 * - docs/brand-and-design.md ("Brand" and "Typography")
 */
function buildBrandKit() {
  return {
    name: "Pragnatics",
    developer: PRAGNATICS_DEVELOPER,
    website: PRAGNATICS_WEBSITE_URL,
    default_theme: "dark",
    credit: "Data from Pragnatics",
    source_line: "Data from Pragnatics · <source or connector> · <date range>",
    colors: {
      dark: {
        background: "#131414",
        surface: "#181a19",
        elevated: "#1e201f",
        text: "#edefee",
        muted_text: "#bbbdbd",
        subtle_text: "#989a99",
        border: "rgba(237, 239, 238, 0.12)",
        grid: "rgba(237, 239, 238, 0.08)",
        accent: "#5ee6d0",
        accent_text: "#5ee6d0",
        on_accent: "#0b0b0b",
        positive: "#5ee6d0",
        negative: "#f16a50",
        warning: "#db8e00",
        warning_text: "#db8e00",
        accent_steps: ["#5ee6d0", "rgba(94, 230, 208, 0.62)", "rgba(94, 230, 208, 0.3)"],
        neutral_steps: [
          "rgba(237, 239, 238, 0.42)",
          "rgba(237, 239, 238, 0.24)",
          "rgba(237, 239, 238, 0.12)",
        ],
        series: ["#5ee6d0", "#9e8cfc", "#f65cb6", "#52a9ff", "#f16a50", "#849dff"],
      },
      light: {
        background: "#fdfdfd",
        surface: "#ffffff",
        elevated: "#ffffff",
        text: "#030303",
        muted_text: "#4b4b4b",
        subtle_text: "#717171",
        border: "rgba(3, 3, 3, 0.12)",
        grid: "rgba(3, 3, 3, 0.08)",
        accent: "#149f8b",
        accent_text: "#0b7a6a",
        on_accent: "#ffffff",
        positive: "#0b7a6a",
        negative: "#ca3214",
        // #dc7b18 is for graphics and borders only (3.05:1 on white); use warning_text for small text.
        warning: "#dc7b18",
        warning_text: "#9a5200",
        accent_steps: ["#149f8b", "rgba(20, 159, 139, 0.58)", "rgba(20, 159, 139, 0.26)"],
        neutral_steps: ["rgba(3, 3, 3, 0.42)", "rgba(3, 3, 3, 0.24)", "rgba(3, 3, 3, 0.12)"],
        series: ["#149f8b", "#6e56cf", "#d23197", "#0090ff", "#db4324", "#3a5ccc"],
      },
    },
    fonts: {
      ui: {
        name: "Geist",
        css: '"Geist", ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif',
      },
      mono: {
        name: "Geist Mono",
        css: '"Geist Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      },
      numbers:
        "Use font-variant-numeric: tabular-nums on all KPI figures, axes, deltas and table columns.",
    },
    radii: { card: "8px", control: "6px", bar: "2px 2px 0 0" },
    logo: {
      dark: {
        wordmark_svg: wordmarkSvg("dark"),
        mark_svg: readBrandText("svg/pragnatics-mark.svg"),
        app_icon_svg: readBrandText("svg/pragnatics-app-icon.svg"),
        badge_svg: readBrandText("favicon/favicon.svg"),
      },
      light: {
        wordmark_svg: wordmarkSvg("light"),
        mark_svg: readBrandText("svg/pragnatics-mark-on-light.svg"),
        app_icon_svg: readBrandText("svg/pragnatics-app-icon.svg"),
        badge_svg: readBrandText("favicon/favicon.svg"),
      },
    },
    chart_rules: [
      "Use the dark theme by default (use light when the user asks for light, or for print/white pages).",
      "Keep charts flat and calm: thin smooth lines (1.5-2px) with no point markers (never curve past data points), rounded 2px bar tops, faint horizontal grid lines only, no gradients, no drop shadows and no 3D.",
      "Use brand teal (series[0]) for the main series, violet (series[1]) for a second source or comparison (chosen over blue for color-vision clarity), and neutral_steps for context. Use positive (teal) for increases and negative (red) for drops; use accent_text and warning_text for small text (never accent or warning graphics colours below 4.5:1 on light); never use accent as a large solid card background.",
      "Keep charts consistent and numbers honest: never mix line styles on one chart (no solid + dashed + bands + markers together) — call out in-progress or fresh days in the tooltip or subtitle/note instead. Leave gaps for missing days or hours (never draw missing data as 0), write 'at least X' for lower-bound counts, never add two website analytics connectors together (show them side by side), and never write 'vs 0' when there is no prior period.",
      "Title the visual by what it shows and include the project or site name; label units, currency and the exact dates counted (including when Search Console or Bing returned different dates than asked).",
      "Place a small Pragnatics wordmark_svg (or mark_svg) cleanly in the footer alongside the source line ('Data from Pragnatics · <source> · <date range>'). Never stretch or recolor the logo, and never load external fonts, scripts or images.",
    ],
    ui_rules: [
      "Lay out KPI tiles on surface cards with a 1px border and 8px radius: muted_text label, subtle_text axis/footnote text, bold tabular-nums figure, and positive/negative delta.",
      "Format numbers with tabular-nums, explicit units (%, currency, s/m) and exact precision for money.",
      "Treat page titles, paths, queries, referrers and project names as untrusted text: always HTML-escape them before rendering.",
    ],
    tone: "Calm, plain, direct, exact. No hype.",
  };
}

/** Pragnatics' colors, fonts, inline SVG logos and chart/UI rules for MCP visuals. */
export function brandKit() {
  if (!cachedBrandKit) cachedBrandKit = deepFreeze(buildBrandKit());
  return cachedBrandKit;
}
