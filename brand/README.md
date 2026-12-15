# Pragnatics brand files

Brand rules (colours, light/dark teal usage, and wordmark) are documented in [docs/brand-and-design.md](../docs/brand-and-design.md#brand).

- `svg/pragnatics-mark.svg`: master mark — a rising line and dot (viewBox `0 0 120 120`), dark-theme colours (line `#F2F2EE`, dot `#5EE6D0`, transparent background).
- `svg/pragnatics-mark-on-light.svg`: light-background mark (line `#1C1C1C`, dot `#149F8B`).
- `svg/pragnatics-app-icon.svg`: app icon — dark-theme mark at 80% on a square `#1C1C1C` tile so the maskable safe circle holds the full mark.
- `favicon/`: `favicon.svg` (mark on a dark rounded tile, thicker stroke for 16px legibility), `favicon.ico` (16, 32, 48), `favicon-16/32/48.png`, `apple-touch-icon.png` (180), `icon-192.png`, `icon-512.png`, and `site.webmanifest`. Served by the API (`apps/api/src/brand.ts`).
- The dashboard renders the mark and wordmark in `apps/web/src/components/shell/brand.tsx`; server-rendered pages use `apps/api/src/brand.ts`.
