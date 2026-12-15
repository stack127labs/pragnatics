// /components/date-picker: every state of the Date range picker, with a fixed
// today (29 Nov 2026) so the page reads the same every day.

import { useState } from "react";
import {
  DateRangePicker,
  type DateRangePickerProps,
  type DateRangeValue,
} from "../../components/dashboard/DateRangePicker.tsx";
import { todayIn } from "../../lib/date-range.ts";
import { Example } from "./showcase.tsx";

const TODAY = "2026-11-29";
const ZONE = "Asia/Kolkata";

const valueText = (v: DateRangeValue) =>
  "preset" in v
    ? `{ preset: "${v.preset}" }`
    : `{ from: "${v.from}", to: "${v.to}"${v.per ? `, per: "${v.per}"` : ""} }`;

/** A picker that keeps its own value, as a page would, with the value shown under it. */
function Demo({
  first,
  ...props
}: Omit<DateRangePickerProps, "value" | "onChange" | "timeZone"> & {
  first: DateRangeValue;
  timeZone?: string;
}) {
  const [value, setValue] = useState<DateRangeValue>(first);
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <DateRangePicker timeZone={ZONE} today={TODAY} value={value} onChange={setValue} {...props} />
      <p className="text-xs text-foreground-lighter">
        Value: <code className="tabular">{valueText(value)}</code>
      </p>
    </div>
  );
}

/**
 * A fixed moment, 29 Nov 2026 at 12:00 UTC: still the 29th in India, already
 * the 30th in Auckland, so Auckland's today is a day later.
 */
const NOW = Date.UTC(2026, 10, 29, 12, 0);

function AucklandDemo() {
  const zone = "Pacific/Auckland";
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Demo first={{ preset: "today" }} timeZone={zone} today={todayIn(zone, NOW)} />
      <p className="text-xs text-foreground-lighter">
        At 12:00 UTC on 29 Nov it is already 01:00 on 30 Nov in Auckland, so Today is 30 Nov there:
        the last day that can be picked, and the one underlined.
      </p>
    </div>
  );
}

export function DatePickerExamples() {
  return (
    <>
      <p className="text-sm text-foreground-light">
        Today is fixed at 29 Nov 2026 (30 Nov in the Auckland example). In a window under 720px wide
        the picker opens as a bottom sheet with the presets as chips and one month; the width switch
        can't show that, because the picker is an overlay and follows the window. Narrow the window
        to see it.
      </p>
      <Example
        title="Default: Last 30 days"
        note="Open it to see the presets and two months. Nothing changes until Apply."
      >
        <Demo first={{ preset: "30d" }} />
      </Example>
      <Example title="Custom range across two months" note="28 Oct to 9 Nov 2026.">
        <Demo first={{ from: "2026-10-28", to: "2026-11-09" }} />
      </Example>
      <Example
        title="With a first day of data"
        note="minDate 12 Oct 2026: earlier days are greyed out, Last 90 days starts on 12 Oct."
      >
        <Demo first={{ preset: "90d" }} minDate="2026-10-12" />
      </Example>
      <Example
        title="With previous and next arrows"
        note="arrows: the arrows move Last 30 days by 30 days, the month presets (and a whole month picked as custom days) by a month, This year by a year, at once (no Apply). A step keeps its unit, so back then next always returns to the start. Next is off when it would pass today."
      >
        <Demo first={{ preset: "30d" }} arrows />
      </Example>
      <Example
        title="Arrows with a first day of data"
        note="Last month (October) with minDate 12 Oct 2026: Previous is off, because the whole of September is before the first day with data. Next goes to This month, then is off. All time has no arrows."
      >
        <Demo first={{ preset: "last-month" }} minDate="2026-10-12" arrows />
      </Example>
      <Example
        title="Arrows with maxDays"
        note="February 2026 (a whole month, per month) with maxDays 28: both arrows are off, because January and March have 31 days; the title says why."
      >
        <Demo first={{ from: "2026-02-01", to: "2026-02-28", per: "month" }} maxDays={28} arrows />
      </Example>
      <Example
        title="A connector days behind (lastDay)"
        note="lastDay 26 Nov 2026 (Bing's newest day; today is 29 Nov), the presets Bing offers: Last 30 days is 28 Oct – 26 Nov, later days can't be picked, and Next is off at the newest day. This month and Last month keep their calendar days and stop at it."
      >
        <Demo
          first={{ preset: "30d" }}
          lastDay="2026-11-26"
          minDate="2025-06-01"
          presets={["7d", "30d", "90d", "month", "last-month", "year", "all"]}
          arrows
        />
      </Example>
      <Example
        title="Greyed out in place (off)"
        note={
          'off="Crawl data is the newest check, not a range": the button and arrows keep their places and sizes, stay focusable, and their titles say why; nothing opens. Search Console\'s Crawl tab.'
        }
      >
        <Demo
          first={{ preset: "30d" }}
          arrows
          showDates={false}
          off="Crawl data is the newest check, not a range"
        />
      </Example>
      <Example title="Limited presets" note="Only 7, 30 and 90 days, then Custom.">
        <Demo first={{ preset: "7d" }} presets={["7d", "30d", "90d"]} />
      </Example>
      <Example title="Without the dates" note="showDates={false}: only the button.">
        <Demo first={{ preset: "30d" }} showDates={false} />
      </Example>
      <Example
        title="At most 31 days"
        note="maxDays 31: longer presets leave the list, and after a first day only 31 days can be picked."
      >
        <Demo first={{ preset: "7d" }} maxDays={31} />
      </Example>
      <Example title="A time zone far from UTC" note="Pacific/Auckland, 13 hours ahead of UTC.">
        <AucklandDemo />
      </Example>
    </>
  );
}
