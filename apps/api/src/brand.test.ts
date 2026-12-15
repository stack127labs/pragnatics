import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { brandKit, httpsBaseUrl, mcpServerIcons } from "./brand.ts";

const webCss = (rel: string) =>
  readFileSync(new URL(`../../web/src/ui/supabase/${rel}`, import.meta.url), "utf8");

describe("MCP brand icons and visual brand kit", () => {
  it("extracts https base URLs (preserving subpaths) and ignores http or invalid URLs", () => {
    expect(httpsBaseUrl("https://analytics.example.com")).toBe("https://analytics.example.com");
    expect(httpsBaseUrl("https://analytics.example.com/")).toBe("https://analytics.example.com");
    expect(httpsBaseUrl("https://analytics.example.com/pragnatics/")).toBe(
      "https://analytics.example.com/pragnatics",
    );
    expect(httpsBaseUrl("https://analytics.example.com/pragnatics?x=1#top")).toBe(
      "https://analytics.example.com/pragnatics",
    );
    expect(httpsBaseUrl("http://localhost:3100")).toBeUndefined();
    expect(httpsBaseUrl("http://127.0.0.1:3100")).toBeUndefined();
    expect(httpsBaseUrl("not a url")).toBeUndefined();
  });

  it("returns inline data URI icons on plain http and adds https URLs on https", () => {
    const local = mcpServerIcons("http://localhost:3100");
    expect(local).toHaveLength(2);
    expect(local[0]).toMatchObject({ mimeType: "image/png", sizes: ["192x192"] });
    expect(local[0]?.src.startsWith("data:image/png;base64,")).toBe(true);
    const pngBytes = Buffer.from(
      local[0]?.src.slice("data:image/png;base64,".length) ?? "",
      "base64",
    );
    // Standard PNG magic header.
    expect(pngBytes.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    expect(local[1]).toMatchObject({ mimeType: "image/svg+xml", sizes: ["any"] });
    expect(local[1]?.src.startsWith("data:image/svg+xml;base64,")).toBe(true);
    const svgText = Buffer.from(
      local[1]?.src.slice("data:image/svg+xml;base64,".length) ?? "",
      "base64",
    ).toString("utf8");
    expect(svgText).toContain("<svg ");
    expect(svgText).toContain("#5ee6d0");

    const remote = mcpServerIcons("https://stats.example.com/sub/");
    expect(remote).toHaveLength(4);
    expect(remote.slice(0, 2)).toEqual(local);
    expect(remote[2]).toEqual({
      src: "https://stats.example.com/sub/icon-192.png",
      mimeType: "image/png",
      sizes: ["192x192"],
    });
    expect(remote[3]).toEqual({
      src: "https://stats.example.com/sub/favicon.svg",
      mimeType: "image/svg+xml",
      sizes: ["any"],
    });
  });

  it("provides frozen Pragnatics tokens matching the CSS theme files, standalone SVGs and honesty rules", () => {
    const kit = brandKit();
    expect(kit.name).toBe("Pragnatics");
    expect(kit.developer).toBe("stack127");
    expect(kit.website).toBe("https://stack127.com/pragnatics");
    expect(kit.default_theme).toBe("dark");
    expect(kit.credit).toBe("Data from Pragnatics");

    // Immutability: cached brand kit is recursively frozen.
    expect(Object.isFrozen(kit)).toBe(true);
    expect(Object.isFrozen(kit.colors.dark)).toBe(true);
    expect(Object.isFrozen(kit.colors.dark.series)).toBe(true);
    expect(Object.isFrozen(kit.logo.dark)).toBe(true);

    // Stay in sync with the single-source CSS files in apps/web.
    const darkCss = webCss("build/css/themes/dark.css");
    const lightCss = webCss("build/css/themes/light.css");
    const chartsCss = webCss("config/css/charts.css");
    expect(darkCss).toContain(`--primary: ${kit.colors.dark.accent};`);
    expect(darkCss).toContain(`--brand-ink: #f2f2ee;`);
    expect(lightCss).toContain(`--primary: ${kit.colors.light.accent_text};`);
    expect(lightCss).toContain(`--primary-bright: ${kit.colors.light.accent};`);
    expect(lightCss).toContain(`--brand-ink: #1c1c1c;`);
    expect(chartsCss).toContain("--chart-1: hsl(var(--brand-default));");
    expect(chartsCss).toContain("--chart-2: var(--color-violet-900);");
    expect(chartsCss).toContain("--chart-2: var(--color-violet-1100);");
    expect(kit.colors.dark.series[0]).toBe(kit.colors.dark.accent);
    expect(kit.colors.dark.series[1]).toBe("#9e8cfc");
    expect(kit.colors.light.series[0]).toBe(kit.colors.light.accent);
    expect(kit.colors.light.series[1]).toBe("#6e56cf");

    // Every SVG is standalone XML with inline colors and no CSS class hooks or external links.
    for (const theme of ["dark", "light"] as const) {
      for (const svg of [
        kit.logo[theme].wordmark_svg,
        kit.logo[theme].mark_svg,
        kit.logo[theme].app_icon_svg,
        kit.logo[theme].badge_svg,
      ]) {
        expect(svg).toMatch(/^<svg\s[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"[^>]*>.*<\/svg>$/);
        expect(svg).not.toContain('class="');
        expect(svg.replace('xmlns="http://www.w3.org/2000/svg"', "")).not.toMatch(/https?:\/\//);
      }
    }
    expect(kit.logo.dark.wordmark_svg).toContain('fill="#5ee6d0">Prag</tspan>');
    expect(kit.logo.light.wordmark_svg).toContain('fill="#0b7a6a">Prag</tspan>');
    // app_icon_svg is the square app icon (no rounded rx); badge_svg is the rounded favicon tile.
    expect(kit.logo.dark.app_icon_svg).not.toContain('rx="26"');
    expect(kit.logo.dark.badge_svg).toContain('rx="26"');

    const rules = [...kit.chart_rules, ...kit.ui_rules].join("\n");
    expect(rules).toContain("never mix line styles on one chart");
    expect(rules).toContain("missing data as 0");
    expect(rules).toContain("at least X");
    expect(rules).toContain("never add two website analytics connectors");
    expect(rules).toContain("HTML-escape");
    expect(rules).toContain("never load external fonts");
  });
});
