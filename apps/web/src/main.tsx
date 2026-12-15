import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { queryClient } from "./lib/query.ts";
import { startTheme } from "./lib/theme.ts";
import { router } from "./router.tsx";
import "./styles.css";

startTheme();

const root = document.getElementById("root");
if (!root) throw new Error("No #root element");
createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      {/* Tooltips' provider is in the shells (components/shell/AppShell.tsx), so the
          sign-in screens don't load the tooltip code. */}
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
