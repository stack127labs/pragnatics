// Shown when a route cannot load (for example the project list failed: no
// network, the server answered 500, or an unexpected reply broke rendering).
// Shows one plain sentence and Retry, with technical details tucked behind a disclosure.

import { type ErrorComponentProps, useRouter } from "@tanstack/react-router";
import { ChevronRight, TriangleAlert } from "lucide-react";
import { describeError } from "../lib/errors.ts";
import { Button } from "../ui/supabase/src/components/shadcn/ui/button.tsx";
import { EmptyStatePresentational } from "../ui/supabase/ui-patterns/src/EmptyStatePresentational/index.tsx";

export function RouteError({ error, reset }: ErrorComponentProps) {
  const router = useRouter();
  const { summary, detail } = describeError(error);
  return (
    <main
      className="mx-auto flex max-w-xl flex-col gap-6 px-4 pb-6"
      style={{ paddingTop: "calc(var(--safe-top) + 24px)" }}
    >
      <EmptyStatePresentational icon={TriangleAlert} title="Could not load" description={summary}>
        <Button
          onClick={() => {
            reset();
            void router.invalidate();
          }}
        >
          Retry
        </Button>
        {detail && (
          <details className="group mt-2 w-full max-w-md rounded-md border border-default bg-surface-75 text-left text-xs">
            <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-md px-3 py-2 text-foreground-lighter hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted [&::-webkit-details-marker]:hidden">
              <ChevronRight
                size={13}
                aria-hidden
                className="shrink-0 transition-transform group-open:rotate-90 motion-reduce:transition-none"
              />
              Technical details
            </summary>
            <p className="border-t border-default px-3 py-2.5 font-mono text-foreground-light break-words">
              {detail}
            </p>
          </details>
        )}
      </EmptyStatePresentational>
    </main>
  );
}
