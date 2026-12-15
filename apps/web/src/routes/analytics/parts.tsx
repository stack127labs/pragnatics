// Small pieces the analytics page's cards share: the stats query hook and the
// plain "can't show this" line. The error with Retry is components/dashboard/Failed.tsx.

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Note, NoteAction } from "../../components/dashboard/Note.tsx";
import { type StatsRoute, statsQuery } from "../../lib/analytics.ts";
import { ApiError } from "../../lib/api.ts";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";

/** The brand teal at a strength, from the chart tokens (Traffic by hour's shades). */
export const brandMix = (percent: number) =>
  `color-mix(in srgb, var(--chart-1) ${percent}%, transparent)`;

/**
 * One stats answer. Null params (custom dates not complete) asks nothing. A
 * new range keeps the old answer until the new one comes (useDelayedBusy), unless
 * `keep` says the old one doesn't fit (another tab's list).
 */
export function useStats<T>(
  projectId: string,
  route: StatsRoute,
  params: URLSearchParams | null,
  { enabled = true, keep = true }: { enabled?: boolean; keep?: boolean } = {},
) {
  return useQuery({
    ...statsQuery<T>(projectId, route, params ?? new URLSearchParams()),
    enabled: !!params && enabled,
    placeholderData: keep ? keepPreviousData : undefined,
  });
}

/** A 400: the connector can't answer this question (its days, its breakdowns). */
export const cannotAnswer = (error: unknown) => error instanceof ApiError && error.status === 400;

/** A short muted line, for what a connector can't show. */
export function Plain({ children, className }: { children: ReactNode; className?: string }) {
  return <p className={cn("text-sm text-foreground-lighter", className)}>{children}</p>;
}

/**
 * A warning in one or two plain sentences, with "Why?" when the API gives the
 * technical reason too (days left out of a mixed range): the reason opens
 * under the text, so the card face never carries a wall of text.
 */
export function WhyNote({
  text,
  why,
  look = "plain",
}: {
  text: string;
  why?: string | null;
  look?: "box" | "plain";
}) {
  const [open, setOpen] = useState(false);
  return (
    <Note
      look={look}
      kind="warning"
      action={
        why ? (
          <NoteAction aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? "Hide why" : "Why?"}
          </NoteAction>
        ) : undefined
      }
    >
      {text}
      {open && why && <span className="mt-1 block text-foreground-lighter">{why}</span>}
    </Note>
  );
}
