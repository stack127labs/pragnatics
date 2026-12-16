import { QueryClient } from "@tanstack/react-query";
import { ApiError } from "./api.ts";

/** One cache for the app. Pull to refresh will call `refetch` / `invalidateQueries`. */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Live updates (hooks/use-live-data.ts) poll GET /updates every minute
      // and on tab focus, invalidating only what actually changed. Keeping
      // cached pages warm for 5 min (and in memory 30 min) makes switching
      // pages instant without hammering the API on every tab switch.
      staleTime: 5 * 60_000,
      gcTime: 30 * 60_000,
      refetchOnWindowFocus: false,
      // Signing in or a missing project won't change on a retry.
      retry: (count, error) =>
        !(error instanceof ApiError && error.status >= 400 && error.status < 500) && count < 2,
    },
  },
});
