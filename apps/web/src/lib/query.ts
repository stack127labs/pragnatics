import { QueryClient } from "@tanstack/react-query";
import { ApiError } from "./api.ts";

/** One cache for the app. Pull to refresh will call `refetch` / `invalidateQueries`. */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 60_000,
      // Signing in or a missing project won't change on a retry.
      retry: (count, error) =>
        !(error instanceof ApiError && error.status >= 400 && error.status < 500) && count < 2,
    },
  },
});
