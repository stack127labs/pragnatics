// Traffic by hour: a weekday × hour grid of average visitors per hour, from
// `over-time?step=hour` for the chosen range. Shades of the brand teal, one
// hue. Hours exist only on raw days, so totals days and long ranges get a
// short note instead. What the grid counts (its time zone, the days it is
// based on) is in an ⓘ by the title, not lines under it.

import { useMemo, useRef, useState } from "react";
import { Failed } from "../../components/dashboard/Failed.tsx";
import { InfoTip } from "../../components/report/InfoTip.tsx";
import { reloading, useDelayedBusy, useHeldHeight } from "../../hooks/use-delayed-busy.ts";
import {
  heatLevel,
  hourGrid,
  hourLong,
  hourShort,
  leftOutNote,
  type OverTimeAnswer,
  WEEKDAYS,
  wallNow,
} from "../../lib/analytics.ts";
import { hourDays } from "../../lib/analytics-glance.ts";
import { Card } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { brandMix, cannotAnswer, Plain, useStats } from "./parts.tsx";

const SHADES = ["", brandMix(22), brandMix(45), brandMix(70), brandMix(100)];
const HOURS = Array.from({ length: 24 }, (_, h) => h);
const gridCols = "grid grid-cols-[2.25rem_repeat(24,minmax(0,1fr))] gap-[2px] sm:gap-[3px]";

const dayFormat = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});
const dayText = (day: string) => dayFormat.format(new Date(`${day}T00:00:00Z`));
/** "24 Nov – 5 Dec", or "7 Dec" for one day. */
const spanText = (first: string, last: string) =>
  first === last ? dayText(first) : `${dayText(first)} – ${dayText(last)}`;

const average = (v: number) => (v < 10 ? v.toFixed(1).replace(/\.0$/, "") : String(Math.round(v)));

export function HoursCard({
  projectId,
  params,
  unavailable,
  timeZone,
}: {
  projectId: string;
  /** The range's hourly over-time query. */
  params: URLSearchParams | null;
  /** Why there are no hours for this range; null when there may be. */
  unavailable: string | null;
  timeZone: string;
}) {
  const answer = useStats<OverTimeAnswer>(projectId, "over-time", params, {
    enabled: !unavailable,
  });
  const data = answer.data;
  const zone = (data?.meta.timeZone ?? timeZone).replaceAll("_", " ");
  // A slow reload: after a moment the placeholder, at the card's height.
  const card = useRef<HTMLDivElement>(null);
  const late = useDelayedBusy(reloading(answer)) && !unavailable;
  const held = useHeldHeight(card, late);

  let body: React.ReactNode;
  if (unavailable) body = <Plain>{unavailable}</Plain>;
  else if (answer.isPending || late) body = <Skeleton className="aspect-[25/7] w-full" />;
  else if (answer.isError && !data)
    body = cannotAnswer(answer.error) ? (
      <Plain>There's no hourly data for these dates.</Plain>
    ) : (
      <Failed what="traffic by hour" error={answer.error} onRetry={() => void answer.refetch()} />
    );
  else if (data) body = <Grid answer={data} busy={reloading(answer)} />;

  const about = [
    `Average visitors in each hour, by day of the week, in ${zone} time.`,
    // The older answer's days go with it while its placeholder shows.
    data && !unavailable && !late ? coveredNote(data) : null,
  ]
    .filter(Boolean)
    .join(" ");

  // The same frame as the Top list cards it sits next to.
  return (
    <Card ref={card} className="flex min-w-0 flex-col gap-3 px-3.5 pb-3 pt-3.5" style={held}>
      <div className="flex items-center gap-1.5">
        <h2 className="text-[15px] font-medium leading-6 text-foreground">Traffic by hour</h2>
        <InfoTip label="About traffic by hour">{about}</InfoTip>
      </div>
      {body}
    </Card>
  );
}

/**
 * Averages only of days with visitors by hour (not the days before the
 * connector's first data, nor daily totals): said when that's fewer days,
 * and the days the answer leaves out.
 */
function coveredNote(answer: OverTimeAnswer): string | null {
  const covered = hourDays(answer.points);
  return (
    [
      leftOutNote(answer.meta, true),
      covered && !covered.all
        ? `Based on ${spanText(covered.first, covered.last)}: the other days have no visitors by hour.`
        : null,
    ]
      .filter(Boolean)
      .join(" ") || null
  );
}

function Grid({ answer, busy }: { answer: OverTimeAnswer; busy: boolean }) {
  const grid = useMemo(() => hourGrid(answer.points, wallNow(answer.meta.timeZone)), [answer]);
  // The cell under the pointer or last tapped; its value shows in the line under the grid.
  const [picked, setPicked] = useState<{ day: number; hour: number } | null>(null);
  if (!grid.busiest)
    return (
      <Plain>
        {grid.unfinished
          ? "The visits so far are in the current hour. They show here once it is over."
          : "No visits in this range."}
      </Plain>
    );
  const b = grid.busiest;
  return (
    <div aria-busy={busy || undefined} className="flex flex-col gap-3">
      <figure
        className="m-0"
        aria-label={`Busiest hour: ${WEEKDAYS[b.weekday]} ${hourLong(b.hour)}, ${average(b.value)} visitors on average.`}
      >
        <div className={cn(gridCols, "text-[10px] text-foreground-lighter sm:text-[11px]")}>
          <span />
          {HOURS.map((h) => (
            <span key={h} aria-hidden className="text-center">
              {h % 3 === 0 ? hourShort(h) : ""}
            </span>
          ))}
          {grid.cells.map((row, d) => (
            <Row
              key={WEEKDAYS[d]}
              day={d}
              row={row}
              max={grid.max}
              picked={picked?.day === d ? picked.hour : null}
              onPick={(hour) => setPicked({ day: d, hour })}
            />
          ))}
        </div>
        <figcaption aria-hidden className="mt-2 min-h-4 text-xs text-foreground-light">
          {cellText(
            picked ?? { day: b.weekday, hour: b.hour },
            picked ? (grid.cells[picked.day]?.[picked.hour] ?? null) : b.value,
          )}
          {!picked && " (busiest)"}
        </figcaption>
        <HoursTable cells={grid.cells} />
      </figure>
      <div
        aria-hidden
        className="flex items-center justify-end gap-1 text-[11px] text-foreground-lighter"
      >
        Fewer
        {SHADES.map((shade) => (
          <span
            key={shade || "none"}
            className={cn("size-3 rounded-[3px]", !shade && "bg-surface-300")}
            style={shade ? { background: shade } : undefined}
          />
        ))}
        More
      </div>
    </div>
  );
}

const cellText = ({ day, hour }: { day: number; hour: number }, value: number | null) =>
  `${WEEKDAYS[day]} ${hourLong(hour)}: ${
    value === null ? "no hours in this range" : `${average(value)} visitors on average`
  }`;

function Row({
  day,
  row,
  max,
  picked,
  onPick,
}: {
  day: number;
  row: (number | null)[];
  max: number;
  picked: number | null;
  onPick: (hour: number) => void;
}) {
  const name = WEEKDAYS[day] as string;
  return (
    <>
      <span aria-hidden className="flex items-center">
        {name}
      </span>
      {HOURS.map((h) => {
        const value = row[h] ?? null;
        const level = heatLevel(value, max);
        return (
          <span
            key={h}
            aria-hidden
            title={cellText({ day, hour: h }, value)}
            onPointerEnter={() => onPick(h)}
            onClick={() => onPick(h)}
            className={cn(
              "aspect-square max-h-7 min-w-0 rounded-[3px] hover:outline hover:outline-1 hover:outline-foreground-light",
              picked === h && "outline outline-1 outline-foreground",
              level === 0 && "bg-surface-300",
            )}
            style={level ? { background: SHADES[level] } : undefined}
          />
        );
      })}
    </>
  );
}

/** The same numbers for screen readers, as a table. */
function HoursTable({ cells }: { cells: (number | null)[][] }) {
  return (
    <table className="sr-only">
      <caption>Average visitors in each hour, by day of the week</caption>
      <thead>
        <tr>
          <th scope="col">Hour</th>
          {WEEKDAYS.map((d) => (
            <th key={d} scope="col">
              {d}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {HOURS.map((h) => (
          <tr key={h}>
            <th scope="row">{hourLong(h)}</th>
            {cells.map((row, d) => (
              <td key={WEEKDAYS[d]}>{row[h] == null ? "none" : average(row[h] as number)}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
