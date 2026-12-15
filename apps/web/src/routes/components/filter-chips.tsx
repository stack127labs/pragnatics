// /components/filter-chips: Filter chips with 0, 1 and 3 filters, "is not",
// several values and a very long value.

import { useState } from "react";
import { type ChipFilter, FilterChips } from "../../components/dashboard/FilterChips.tsx";
import { Example } from "./showcase.tsx";

const THREE: ChipFilter[] = [
  { id: "page", field: "Page", values: ["/blog"] },
  { id: "country", field: "Country", values: ["India"] },
  { id: "source", field: "Source", values: ["google.com"] },
];

const MIXED: ChipFilter[] = [
  { id: "page", field: "Page", values: ["/about"], not: true },
  { id: "country", field: "Country", values: ["India", "United States"] },
  { id: "browser", field: "Browser", values: ["Chrome", "Safari", "Firefox", "Edge"] },
  { id: "referrer", field: "Referrer", values: [""] },
];

const LONG: ChipFilter[] = [
  {
    id: "page",
    field: "Page",
    values: [
      "/blog/first-post/everything-we-shipped-in-november-2026-with-examples-and-how-to-try-them",
    ],
  },
  { id: "country", field: "Country", values: ["India"] },
];

/** Chips that keep their own filters, with a button to bring them back. */
function Demo({ first }: { first: ChipFilter[] }) {
  const [filters, setFilters] = useState(first);
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <FilterChips
        filters={filters}
        onRemove={(id) => setFilters((fs) => fs.filter((f) => f.id !== id))}
        onClearAll={() => setFilters([])}
      />
      <p className="flex items-center gap-2 text-xs text-foreground-lighter">
        {filters.length === 0
          ? "No filters: the row renders nothing."
          : `${filters.length} ${filters.length === 1 ? "filter" : "filters"}.`}
        {filters.length < first.length && (
          <button
            type="button"
            onClick={() => setFilters(first)}
            className="underline underline-offset-2 hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
          >
            Put them back
          </button>
        )}
      </p>
    </div>
  );
}

export function FilterChipsExamples() {
  return (
    <>
      <Example
        title="Three filters"
        note="✕ removes one and focus moves to the next; Clear all removes every one."
      >
        <Demo first={THREE} />
      </Example>
      <Example title="One filter" note="No Clear all with a single chip.">
        <Demo first={THREE.slice(0, 1)} />
      </Example>
      <Example title="No filters" note="Nothing renders; the line under it is the example's.">
        <Demo first={[]} />
      </Example>
      <Example
        title='"is not" and several values'
        note="Up to three values are listed, then “or N more”; the chip's title has them all. An empty value reads (none)."
      >
        <Demo first={MIXED} />
      </Example>
      <Example
        title="A very long value"
        note="Cut short with …; the whole filter is in the chip's title. Try the Phone width."
      >
        <Demo first={LONG} />
      </Example>
    </>
  );
}
