// The dashboard web app. Built into dist/ and served by the API at the root
// of the address (apps/api/src/app.ts). In dev, Vite serves the app and passes the API's
// addresses to the API running on this machine, so the session cookie works.

import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin, type ProxyOptions } from "vite";
import { buildVersion } from "../../packages/core/src/build.ts";

export const BASE_PATH = "/";

/** Injects a preload hint for the bundled Geist sans variable font into built index.html. */
function preloadGeistFont(): Plugin {
  return {
    name: "preload-geist-font",
    transformIndexHtml: {
      order: "post",
      handler(html, ctx) {
        if (!ctx.bundle) return html;
        const font = Object.keys(ctx.bundle).find((name) => /Geist-Variable.*\.woff2$/i.test(name));
        if (!font) return html;
        return {
          html,
          tags: [
            {
              tag: "link",
              attrs: {
                rel: "preload",
                href: `${BASE_PATH}${font}`,
                as: "font",
                type: "font/woff2",
                crossorigin: "",
              },
              injectTo: "head",
            },
          ],
        };
      },
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, fileURLToPath(new URL("../..", import.meta.url)), "PRAGNATICS_");
  const target = `http://127.0.0.1:${env.PRAGNATICS_API_PORT || 3100}`;
  // The API accepts changes only from its own pages: send its own origin.
  const origin = new URL(env.PRAGNATICS_PUBLIC_URL || target).origin;
  const toApi: ProxyOptions = {
    target,
    configure: (proxy) => proxy.on("proxyReq", (req) => req.setHeader("origin", origin)),
  };
  // The Pragnatics tag's script: its snippet points at PRAGNATICS_PUBLIC_URL, this
  // dev server in dev, so the file is passed on to the API like /api (where
  // the tag's hits go by default, PRAGNATICS_COLLECT_PATH /api/p).
  const scriptPath = env.PRAGNATICS_SCRIPT_PATH || "/p.js";
  return {
    base: BASE_PATH,
    plugins: [react(), tailwindcss(), preloadGeistFont()],
    // The build this app is (src/build.d.ts): the same value the server
    // answers at GET /api/version, so a page knows when a new one was deployed.
    define: { __PRAGNATICS_BUILD__: JSON.stringify(buildVersion()) },
    server: {
      port: 5173,
      proxy: {
        // The API, with Better Auth under /api/auth (AUTH_PATH in packages/auth).
        "/api": toApi,
        "/mcp": toApi,
        [scriptPath]: toApi,
        "/.well-known": toApi,
        // The server's sign-out page and the icons (apps/api/src/pages.ts, brand.ts).
        // Every other address is the app (the approve screen too).
        "^/(sign-out|favicon\\.(ico|svg)|apple-touch-icon\\.png|icon-\\d+\\.png|site\\.webmanifest)($|[/?])":
          toApi,
      },
    },
    build: {
      outDir: "dist",
      assetsDir: "assets",
      sourcemap: false,
      rolldownOptions: {
        output: {
          // Screens are split by route (src/router.tsx). Big libraries get files of
          // their own, so an app change doesn't make browsers download them again:
          // React, TanStack and the class-name merger `cn` (on every screen), and
          // ECharts (only the screens with charts load it).
          codeSplitting: {
            groups: [
              { name: "react", test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ },
              { name: "tanstack", test: /node_modules[\\/]@tanstack[\\/]/ },
              {
                name: "radix",
                test: /node_modules[\\/](radix-ui|@radix-ui|@floating-ui|aria-hidden|react-remove-scroll|react-style-singleton|use-callback-ref|use-sidecar)[\\/]/,
              },
              { name: "icons", test: /node_modules[\\/]lucide-react[\\/]/ },
              {
                name: "cn",
                test: /node_modules[\\/](cn|clsx|tailwind-merge|class-variance-authority)[\\/]/,
              },
              { name: "echarts", test: /node_modules[\\/](echarts|zrender)[\\/]/ },
              { name: "calendar", test: /node_modules[\\/](react-day-picker|date-fns)[\\/]/ },
              { name: "drawer", test: /node_modules[\\/]vaul[\\/]/ },
              // Consolidate widely-shared UI primitives (except vaul's drawer) and core
              // helpers into two cached chunks without pulling niche route helpers into entry.
              {
                name: "ui-kit",
                minShareCount: 3,
                test: /apps[\\/]web[\\/]src[\\/]ui[\\/]supabase[\\/](?!.*drawer\.tsx)/,
              },
              {
                name: "app-core",
                minShareCount: 5,
                test: /apps[\\/]web[\\/]src[\\/](lib|hooks)[\\/]/,
              },
            ],
          },
        },
      },
    },
  };
});
