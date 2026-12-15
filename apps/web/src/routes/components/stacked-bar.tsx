// /components/stacked-bar: one whole split into parts at one moment, with
// its legend. Bing's HTTP responses and Search Console's index status.

import { useState } from "react";
import { Note } from "../../components/dashboard/Note.tsx";
import { StackedBar } from "../../components/dashboard/StackedBar.tsx";
import { httpParts, statusParts } from "../../lib/crawl.ts";
import { httpSample, inspectionSample } from "./crawl-sample.ts";
import { Example } from "./showcase.tsx";

function FailedDemo() {
  const [loading, setLoading] = useState(false);
  return (
    <StackedBar
      title="HTTP responses"
      parts={[]}
      loading={loading}
      error={loading ? undefined : new Error("The server didn't answer.")}
      onRetry={() => {
        setLoading(true);
        setTimeout(() => setLoading(false), 900);
      }}
    />
  );
}

export function StackedBarExamples() {
  return (
    <>
      <Example
        title="With shares (Bing's HTTP responses)"
        note="One day's codes in a fixed order; 302 is 0 and stays (a real 0). A part too small to see still gets 2px. Under 360px of card the share column hides (try Phone). Colours from the theme: brand, chart blue and violet, warning, destructive, muted."
      >
        <StackedBar
          title="HTTP responses"
          aside="Bing holds on 29 Nov"
          parts={httpParts(httpSample)}
          note={
            <Note look="quiet">
              Counts Bing holds on 29 Nov 2026 (36,309 in all), not pages crawled that day. Never
              added over days.
            </Note>
          }
        />
      </Example>
      <Example
        title="A checklist (Search Console's index status)"
        note="shares={false} subBelow: plain words with a second line under each label; Not indexed names Google's own reason."
      >
        <StackedBar
          title="Index status"
          aside="12 pages checked"
          parts={statusParts(inspectionSample)}
          shares={false}
          subBelow
        />
      </Example>
      <Example title="Loading" note="A placeholder bar and rows.">
        <StackedBar title="HTTP responses" parts={[]} loading />
      </Example>
      <Example title="Empty" note="No parts: one plain line, never zeros.">
        <StackedBar
          title="HTTP responses"
          parts={[]}
          emptyText="Bing gave no HTTP codes for this range."
        />
      </Example>
      <Example title="Error" note="Retry shows the placeholder, then this sample error again.">
        <FailedDemo />
      </Example>
    </>
  );
}
