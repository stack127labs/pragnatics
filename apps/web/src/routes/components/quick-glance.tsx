// /components/quick-glance: every state of Quick glance, with sample data.

import { useEffect, useState } from "react";
import { Note } from "../../components/dashboard/Note.tsx";
import { QuickGlance, type QuickGlanceProps } from "../../components/dashboard/QuickGlance.tsx";
import { bingMetrics, chartNote } from "../../lib/bing-page.ts";
import { freshNote, gscMetrics } from "../../lib/gsc-page.ts";
import { bingTotals } from "./bing-sample.ts";
import { gscTotals } from "./gsc-sample.ts";
import {
  bing,
  CURRENT,
  EARLIER,
  extremes,
  github,
  oneRangedWeek,
  PERIOD,
  search,
  website,
  websiteEmpty,
  websiteMissing,
  weeklyRanges,
} from "./sample-data.ts";
import { Example } from "./showcase.tsx";

const BING_METRICS = bingMetrics(bingTotals, "previous", "day", false);

/** Bing's four tiles: position is weekly, with a quiet sub-label and the chart's note. */
function BingDemo() {
  const [selected, setSelected] = useState("position");
  const note = chartNote(
    bingTotals.meta,
    selected,
    false,
    selected === "position" ? "week" : "day",
  );
  return (
    <QuickGlance
      metrics={BING_METRICS}
      selected={selected}
      onSelect={setSelected}
      periodLabel="Last 30 days, 30 Oct – 28 Nov 2026 vs 30 Sep – 29 Oct"
      currentLabel={selected === "position" ? "Weeks 30 Oct – 26 Nov" : "30 Oct – 28 Nov"}
      earlierLabel={selected === "position" ? "2 – 29 Oct" : "30 Sep – 29 Oct"}
      step={selected === "position" ? "week" : "day"}
      note={note && <Note look="quiet">{note}</Note>}
    />
  );
}

const GSC_METRICS = gscMetrics(gscTotals, "previous");
const GSC_FRESH = freshNote(gscTotals.meta);

/** A Quick glance that keeps its own selection, as a page would. */
function Demo({
  metrics,
  first,
  ...rest
}: Omit<QuickGlanceProps, "selected" | "onSelect" | "periodLabel"> & { first?: string }) {
  const [selected, setSelected] = useState(first ?? metrics[0]?.id ?? "");
  return (
    <QuickGlance
      metrics={metrics}
      selected={selected}
      onSelect={setSelected}
      periodLabel={PERIOD}
      currentLabel={CURRENT}
      earlierLabel={EARLIER}
      {...rest}
    />
  );
}

/** The error state: Retry shows the placeholders for a moment, then the same error again. */
function FailedDemo() {
  const [retrying, setRetrying] = useState(false);
  useEffect(() => {
    if (!retrying) return;
    const t = setTimeout(() => setRetrying(false), 900);
    return () => clearTimeout(t);
  }, [retrying]);
  return (
    <Demo
      metrics={[]}
      loading={retrying}
      loadingCount={5}
      error={retrying ? undefined : new Error("The API didn't answer in time.")}
      onRetry={() => setRetrying(true)}
    />
  );
}

export function QuickGlanceExamples() {
  return (
    <>
      <Example
        title="Normal, 5 metrics"
        note="Website: visitors down 13%, bounce rate up (worse). The settings button (top right of the chart) switches between line and bar."
      >
        <Demo metrics={website} />
      </Example>
      <Example
        title="Bar chart"
        note="The settings button on the chart picks Line or Bar; this one starts as bars. Earlier period in light grey on the left of each day."
      >
        <Demo metrics={website} defaultChartType="bar" />
      </Example>
      <Example title="4 metrics" note="Search: position going down is better.">
        <Demo metrics={search} />
      </Example>
      <Example title="Loading" note="Placeholders the same size as the real tiles and chart.">
        <Demo metrics={website} loading />
      </Example>
      <Example
        title="No number, no earlier period"
        note="Bounce rate has no number (—, no chip); visit duration has no earlier period (no chip, no vs, no dashed line)."
      >
        <Demo metrics={websiteMissing} first="duration" />
      </Example>
      <Example
        title="No change"
        note="0% is a grey chip with no arrow. Three numbers: on phones the first takes the whole row."
      >
        <Demo metrics={github} />
      </Example>
      <Example
        title="Very big and very small numbers, long label"
        note="Six metrics: 12.5M impressions, 0.3% CTR, and a label that is cut short."
      >
        <Demo metrics={extremes} />
      </Example>
      <Example title="Error" note="Retry shows the placeholders, then this sample error again.">
        <FailedDemo />
      </Example>
      <Example title="Empty period" note="Every day is 0: the tiles show 0, the chart says so.">
        <Demo metrics={websiteEmpty} emptyText="No visits in this period." />
      </Example>
      <Example
        title="Bing: a quiet second label, changes that aren't %"
        note="sub: “top 100 pages” after Avg position, in the lighter colour. changeLabel: CTR changes in points (0.89 pt) and position by its difference (0.2, worse: better is down), worked out from the numbers shown. Position is weekly, with the chart's note as a quiet Note."
      >
        <BingDemo />
      </Example>
      <Example
        title="Search Console: days not final yet"
        note="Points with fresh: true (30 Nov, which Google is still processing) draw lighter and dotted from the last final day, as paler bars in the bar chart, named in the legend and the tooltip by freshLabel (“Still processing”), with the quiet note over the chart."
      >
        <Demo
          metrics={GSC_METRICS}
          currentLabel="1 – 30 Nov"
          earlierLabel="2 – 31 Oct"
          freshLabel="Still processing"
          note={GSC_FRESH ? <Note look="quiet">{GSC_FRESH}</Note> : undefined}
        />
      </Example>
      <Example
        title="Visitors as a range for some weeks"
        note="Totals days by week, where GA4 couldn't be asked for some weeks' visitors (two pages together): those weeks are a faint band from the lowest to the highest, joined to the line at the exact weeks next to them, with the quiet note over the chart. The tooltip gives lowest – highest. In the bar chart, a pale bar from lowest to highest. The year before's ranged weeks get the same band in its grey. The note's place is fixed (fixedNote), so nothing under the chart moves when the note comes and goes."
      >
        <Demo
          metrics={weeklyRanges}
          step="week"
          currentLabel="This year"
          earlierLabel="Last year"
          note={
            <Note look="quiet">
              Visitors for 16 weeks and 8 earlier weeks are shown as a lowest–highest range: GA4
              couldn't give exact numbers.
            </Note>
          }
          fixedNote
        />
      </Example>
      <Example
        title="One week alone as a range"
        note="A range with no exact or ranged step next to it (here the only step) would be a band of no width. On the line chart it is a short vertical bar from lowest to highest, in the band's colour; the year before's in its grey. The bar chart draws its pale bar as usual."
      >
        <Demo
          metrics={oneRangedWeek}
          step="week"
          currentLabel="This year"
          earlierLabel="Last year"
          note={
            <Note look="quiet">
              Visitors for 1 week and 1 earlier week are shown as a lowest–highest range: GA4
              couldn't give exact numbers.
            </Note>
          }
          fixedNote
        />
      </Example>
      <Example title="2 metrics" note="Bing: two numbers side by side at every width.">
        <Demo metrics={bing} />
      </Example>
    </>
  );
}
