// How far a connector's history is: the History copy card (Umami) and the
// first sync's progress (the other services). The connector page and the
// add flow's done screen both show them.
//
//   GET  …/connectors/CONNECTOR/history-copy         → available, note, copy, progress
//   POST …/connectors/CONNECTOR/history-copy  { mode: "all" }   (202)
//   POST …/connectors/CONNECTOR/history-copy/stop
//
// Contract: docs/api.md, "Connectors" and "History copy".

import { useQuery } from "@tanstack/react-query";
import { Square } from "lucide-react";
import { useState } from "react";
import { InfoTip } from "../../components/report/InfoTip.tsx";
import { api, type Connector, type Project } from "../../lib/api.ts";
import {
  COPY_POLL_MS,
  canCopy,
  copyActive,
  copyState,
  firstSyncPhase,
  type HistoryCopyAnswer,
  historyCopyPath,
  historyCopyQuery,
  timeLeft,
} from "../../lib/connector-detail.ts";
import { formatDate, json, type StatusLine, type Tone } from "../../lib/connectors.ts";
import { LOCALE } from "../../lib/locale.ts";
import { queryClient } from "../../lib/query.ts";
import { Button } from "../../ui/supabase/src/components/Button/Button.tsx";
import { Card, CardContent, CardFooter } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { FormError } from "../auth/parts.tsx";

/** The status dot's colour; busy pulses. */
export const DOT: Record<Tone, string> = {
  ok: "bg-brand-600",
  busy: "bg-brand-600 animate-pulse motion-reduce:animate-none",
  warn: "bg-warning-600",
  bad: "bg-destructive-600",
  idle: "bg-foreground-muted",
};

/** How often the history copy is asked again while the first sync copies it. */
const FIRST_SYNC_POLL_MS = 60_000;

/**
 * The connector's history copy. Asked again every 15 seconds while a copy is
 * queued or running, every minute while the first sync copies the history,
 * and only while the tab is visible (TanStack Query skips intervals in a
 * hidden tab).
 */
export function useHistoryCopy(projectId: string, connector: Connector) {
  const copying = firstSyncPhase(connector) !== null;
  return useQuery({
    ...historyCopyQuery(projectId, connector.id),
    refetchInterval: (query) => {
      const data = query.state.data;
      if (copyActive(data?.copy)) return COPY_POLL_MS;
      if (copying && !data?.copy && !data?.progress?.complete) return FIRST_SYNC_POLL_MS;
      return false;
    },
  });
}

/**
 * The state, one line of progress ("Copied up to 3 Mar 2025 · about 2 h
 * left"), and one button: Copy history (everything, event properties
 * included), or Stop while a copy runs.
 */
export function HistoryCard({
  project,
  connector,
  answer,
  canEdit,
}: {
  project: Project;
  connector: Connector;
  answer: HistoryCopyAnswer;
  canEdit: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const { copy, progress } = answer;
  const active = copyActive(copy);
  const state = copyState(copy, progress, firstSyncPhase(connector));
  const left = canCopy(progress);
  const queryKey = historyCopyQuery(project.id, connector.id).queryKey;
  const path = historyCopyPath(project.id, connector.id);

  const send = async (to: string, body?: unknown) => {
    setBusy(true);
    setFailed(null);
    try {
      const next = await api<HistoryCopyAnswer>(to, json("POST", body));
      queryClient.setQueryData(queryKey, next);
    } catch (error) {
      setFailed((error as Error).message);
      // Already running (409) or already finished: show what is true now.
      void queryClient.invalidateQueries({ queryKey });
    } finally {
      setBusy(false);
    }
  };

  const tone: Tone = active || state.busy ? "busy" : progress?.complete ? "ok" : "idle";
  const time = timeLeft(progress);
  const unresolved = progress?.unresolvedDays ?? 0;
  const summary = progress?.complete
    ? unresolved > 0
      ? "Everything is copied."
      : "Everything is copied and checked."
    : [
        progress?.copiedUpTo
          ? `Copied up to ${formatDate(progress.copiedUpTo)}`
          : "Nothing copied yet",
        time,
      ]
        .filter(Boolean)
        .join(" · ");

  return (
    <Card>
      <CardContent className="flex flex-col gap-1 text-sm">
        <span className="flex items-center gap-2 text-foreground">
          <span aria-hidden className={cn("size-2 shrink-0 rounded-full", DOT[tone])} />
          {state.title}
        </span>
        <p className="text-foreground-light leading-normal" aria-live="polite">
          {summary}
          {state.line && (
            <>
              <br />
              <span className="text-foreground-lighter">{state.line}</span>
            </>
          )}
        </p>
        {unresolved > 0 && (
          <p className="leading-snug text-warning-600">
            {unresolved.toLocaleString(LOCALE)} {unresolved === 1 ? "day doesn't" : "days don't"}{" "}
            match Umami exactly yet.
          </p>
        )}
        {failed && (
          <div className="pt-3">
            <FormError title="Could not change the history copy" message={failed} />
          </div>
        )}
      </CardContent>
      {canEdit
        ? (active || left) && (
            <CardFooter className="flex-col items-stretch border-t md:flex-row md:justify-end">
              {active ? (
                <Button
                  type="button"
                  variant="default"
                  icon={<Square />}
                  loading={busy}
                  disabled={busy || copy?.stopRequestedAt !== null}
                  className="h-10 md:h-auto"
                  onClick={() => void send(`${path}/stop`)}
                >
                  {copy?.stopRequestedAt ? "Stopping…" : "Stop"}
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="primary"
                  loading={busy}
                  disabled={busy}
                  className="h-10 md:h-auto"
                  onClick={() => void send(path, { mode: "all" })}
                >
                  Copy history
                </Button>
              )}
            </CardFooter>
          )
        : null}
    </Card>
  );
}

/** The first sync's bar, when its text says "N of M". */
export function FirstSyncBar({ progress, className }: { progress: number; className?: string }) {
  return (
    <div
      role="progressbar"
      aria-label="First sync"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(progress * 100)}
      className={cn("h-1 overflow-hidden rounded-full bg-surface-300", className)}
    >
      <div
        className="h-full rounded-full bg-brand-600 transition-[width] duration-500"
        style={{ width: `${Math.max(4, progress * 100)}%` }}
      />
    </div>
  );
}

/** A dot and the short status ("First sync: 3 of 16 months", "Sync failed. Key doesn't have access."). */
export function StatusDot({ status, className }: { status: StatusLine; className?: string }) {
  const bad = status.tone === "bad";
  return (
    <span className={cn("flex min-w-0 gap-2", bad ? "items-start" : "items-center", className)}>
      <span
        aria-hidden
        className={cn("size-2 shrink-0 rounded-full", bad && "mt-1.5", DOT[status.tone])}
      />
      {bad ? (
        <span className="min-w-0 break-words leading-snug text-destructive">
          {status.short}
          {status.problemDetail && (
            <InfoTip label="Error details" className="ml-1 align-middle">
              <span className="[overflow-wrap:anywhere]">{status.problemDetail}</span>
            </InfoTip>
          )}
        </span>
      ) : (
        <span title={status.short} className="min-w-0 truncate text-foreground-light">
          {status.short}
        </span>
      )}
    </span>
  );
}
