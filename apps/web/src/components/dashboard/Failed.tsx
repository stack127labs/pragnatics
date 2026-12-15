// The error a dashboard card shows when its numbers didn't load: what failed,
// the reason in plain words, Retry, and any technical detail tucked behind a
// disclosure. Shared by the analytics page, section boundaries and dashboard cards.

import { ChevronRight, RefreshCw } from "lucide-react";
import { describeError } from "../../lib/errors.ts";
import { Button } from "../../ui/supabase/src/components/Button/Button.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";

/** The error's plain words: a counting copy still being built, the API's plain sentence, or a human fallback. */
export function errorText(error: unknown): string {
  return describeError(error).summary;
}

export function Failed({
  what,
  error,
  onRetry,
  className,
}: {
  what: string;
  error: unknown;
  onRetry: () => void;
  className?: string;
}) {
  const { summary, detail } = describeError(error);
  return (
    <div className={cn("flex flex-col items-start gap-2 text-sm", className)} role="alert">
      <p className="text-foreground">Couldn't load {what}.</p>
      <p className="text-foreground-lighter">{summary}</p>
      <Button type="button" variant="default" size="tiny" icon={<RefreshCw />} onClick={onRetry}>
        Retry
      </Button>
      {detail && (
        <details className="group w-full max-w-md text-xs">
          <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded-sm text-foreground-lighter hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted [&::-webkit-details-marker]:hidden">
            <ChevronRight
              size={12}
              aria-hidden
              className="shrink-0 transition-transform group-open:rotate-90 motion-reduce:transition-none"
            />
            Technical details
          </summary>
          <p className="mt-1.5 rounded-md border border-default bg-surface-75 px-2.5 py-2 font-mono text-foreground-light break-words">
            {detail}
          </p>
        </details>
      )}
    </div>
  );
}
