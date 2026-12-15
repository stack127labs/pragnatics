# Brand and design

Pragnatics' brand tokens, typography, chart palette and dashboard UI rules.

## Brand

- **Name:** **Pragnatics** (from Sanskrit *prajñā*, "insight", + analytics). Code identifiers use lowercase `pragnatics` (`@pragnatics/*`, `PRAGNATICS_*`).
- **Wordmark:** `Pragnatics` as one word (`Prag` in the brand teal accent, `natics` in `--brand-ink`). Screen readers read a single word; `APP_NAME` stays `"Pragnatics"`.
- **Mark:** a rising polyline and dot ([brand/README.md](../brand/README.md)).
  - Dark theme: line `#F2F2EE`, dot `#5EE6D0` (`brand/svg/pragnatics-mark.svg`).
  - Light theme: line `#1C1C1C`, dot `#149F8B` (`brand/svg/pragnatics-mark-on-light.svg`).
  - App icon & favicon: dark-theme mark on a `#1C1C1C` tile (`brand/svg/pragnatics-app-icon.svg`, `brand/favicon/`).
- **Accent (teal):**
  - Scale: `100 #E6FBF8`, `200 #BFF5EC`, `300 #8EEDDD`, `400 #5EE6D0`, `500 #2FC9B1`, `600 #149F8B`, `700 #0B7A6A`, `800 #0A5B50`.
  - **Dark theme:** `400 #5EE6D0` for primary buttons (`#0B0B0B` label), links, accent text, focus rings, primary chart series, positive deltas, and the mark dot. Hover is `300`.
  - **Light theme:** `700 #0B7A6A` for primary buttons (white label), links and small accent text (keeps contrast ≥ 4.5:1 via `brand-600`); `600 #149F8B` for chart bars, focus rings, checked controls and the mark dot. Hover is `800`.
  - **Negative deltas / errors:** destructive red scale (`destructive`).
  - **Warnings / partial data:** amber warning scale (`warning`).
- **Where tokens live:** `apps/web/src/ui/supabase/build/css/themes/dark.css` and `light.css` (`--hue: 180`, `--brand-*`, `--primary*`, `--brand-ink`), plus `config/css/colors.css` and `build/css/source/semantic.css`. `apps/api/src/brand.ts` mirrors these tokens for server pages and the MCP `brand_kit` report, and `apps/api/src/brand.test.ts` keeps them in sync with the CSS files.

## Typography

- **Geist** for UI text and numbers; **Geist Mono** for code, IDs, paths, dates in logs and commands.
- Fonts are bundled in the app via the `geist` package (no external font requests at view time).
- Numbers use tabular figures (`tabular` / `font-variant-numeric: tabular-nums`) so tables and live counters align cleanly without shifting.

## UI foundation and charts

- **Web stack:** React 19, Vite, TypeScript, Tailwind CSS v4, TanStack Router, TanStack Query, Radix primitives, Lucide icons (`lucide-react`), bundled Simple Icons (`simple-icons`) for source logos, Vaul drawers for mobile sheets, and Apache ECharts for charts.
- **UI components:** base primitives and theme structure adapted from Supabase's open-source UI package (`apps/web/src/ui/supabase/`, licences preserved in `LICENSE` and `THIRD_PARTY_NOTICES.md`), styled with Pragnatics' teal accent.
- **Chart palette:** series 1 is Pragnatics teal (`--chart-1`); series 2 (comparison line or Bing beside Google) is violet (`--chart-2`) rather than blue so both lines stay clearly separated across colour-vision types. Amber and orange are reserved for warnings, not default chart series.
- **Themes & devices:** every screen supports both light and dark themes (following system preference with an in-app override saved in `pragnatics-theme`) and both phone (`375px`+) and desktop layouts.

## Core UI rules

- **Exact or honest:** show exact numbers when available. When a number cannot be exact (for example GA4 multi-day unique visitors without BigQuery), label it plainly (`≥` / "at least …") with a one-sentence explanation. Never display `"vs 0"` when there is no prior-period data, never mix incompatible currencies, and never sum overlapping traffic connectors (Umami + GA4 + Pragnatics script).
- **Short, plain messages:** on-screen notes and error states use one or two plain sentences a non-technical site owner understands. Technical details stay behind a disclosure or in the API/MCP metadata.
- **Controls never move:** repeatedly clicked controls (date-range picker, period arrows, Compare selector, snippet Copy button, Reload check button) keep fixed positions and reserved dimensions across loading, empty, and error states.
- **One visual style per chart:** never mix incompatible chart styles on the same plot, and never compare an estimate against an exact figure on the same tile.
- **Privacy first:** no external requests for fonts or icons at view time.

## Cards and Filters

- **Cards:** report tiles (`QuickGlance`, `TopList`, `TableCard`, `StackedBar`, `Note`, `InfoTip`) name their data source clearly and keep consistent height across loading, loaded, empty and error states.
- **Filters:** shared filter bar (`apps/web/src/components/dashboard/Filters.tsx` and `FilterChips.tsx`) shows active filters as removable chips (`is` / `is not`), opens a popover on desktop and a bottom sheet on phones, keeps field tabs at a fixed height, and disables incompatible fields with an inline reason.
- **Live updates:** open project screens poll `GET /api/projects/:id/updates` roughly once a minute while visible and refetch queries in place when project data changes or midnight rolls over, keeping open menus, filters and scroll position intact.

## Addresses

Projects use unique URL slugs (`projects.slug`) generated on creation while API routes address projects by ID.

| Area | Route |
| --- | --- |
| Auth & first-run setup | `/setup`, `/sign-in`, `/change-password`, `/approve` |
| Home & project list | `/` (opens first project or `/new`), `/p` |
| Create project & add connector | `/new`, `/new/connector?project=SLUG` |
| Website sections | `/p/SLUG/traffic`, `/search`, `/indexing`, `/revenue`, `/insights`, `/groups`, `/page-report` |
| GitHub sections | `/p/SLUG/overview`, `/reach`, `/activity`, `/actions` |
| Connector data | `/p/SLUG/connectors/CONNECTOR_ID` |
| Project settings | `/p/SLUG/settings`, `/settings/connectors`, `/settings/connectors/new`, `/settings/connectors/CONNECTOR_ID`, `/settings/connectors/CONNECTOR_ID/syncs`, `/settings/members` |
| Account | `/account` |
| Component gallery (admins) | `/components`, `/components/SLUG` |

Screen selections (date range, comparison, filters, step, selected page) live in the URL query string so browser navigation and shared links preserve the exact view.
