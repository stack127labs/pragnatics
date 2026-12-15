// /components/filters: the whole Filter row (Filters.tsx) on made-up data
// with a fake API: a group of one field (no tabs) and a group of seven tabs
// (the row scrolls), lists that load after a pause and page by 20 as you
// scroll, a field greyed with its reason, one greyed only with another
// field, and one that fails to load until Retry.

import { MonitorSmartphone, Search } from "lucide-react";
import { type ReactNode, useState } from "react";
import { DropdownButton } from "../../components/dashboard/DropdownButton.tsx";
import {
  type FieldState,
  type Filter,
  type FilterGroup,
  Filters,
  type ValuePage,
  type ValueSource,
} from "../../components/dashboard/Filters.tsx";
import { applyChanges } from "../../lib/filters.ts";
import { Example } from "./showcase.tsx";

type Field = "query" | "country" | "device" | "browser" | "os" | "language" | "screen" | "referrer";

const GROUPS: FilterGroup<Field>[] = [
  {
    id: "search",
    title: "Search",
    icon: Search,
    fields: [{ id: "query", label: "Query", what: "queries" }],
  },
  {
    id: "audience",
    title: "Audience",
    icon: MonitorSmartphone,
    fields: [
      { id: "country", label: "Country", what: "countries" },
      { id: "device", label: "Device", what: "devices" },
      { id: "browser", label: "Browser", what: "browsers" },
      { id: "os", label: "Operating system", what: "operating systems" },
      { id: "language", label: "Language", what: "languages" },
      { id: "screen", label: "Screen size", what: "screen sizes" },
      { id: "referrer", label: "Referrer", what: "referrers" },
    ],
  },
];

const COUNTRIES: Record<string, string> = {
  US: "United States",
  IN: "India",
  GB: "United Kingdom",
  DE: "Germany",
  BR: "Brazil",
  FR: "France",
  CA: "Canada",
  JP: "Japan",
};
const flag = (cc: string) =>
  String.fromCodePoint(...[...cc].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));

/** Every value of a field, biggest first; null: a row that can't be a filter. */
const ALL: Record<Field, (string | null)[]> = {
  query: Array.from({ length: 120 }, (_, i) =>
    i === 0 ? "running shoes" : `${["trail", "hiking", "road", "track"][i % 4]} shoes ${i}`,
  ),
  country: [...Object.keys(COUNTRIES), null],
  device: ["desktop", "mobile", "tablet"],
  browser: ["Chrome", "Safari", "Firefox", "Edge", "Samsung Internet", "Opera"],
  os: ["Windows", "Android", "iOS", "macOS", "Linux", "ChromeOS"],
  language: ["en-US", "en-GB", "hi", "de", "pt-BR", "fr", "ja"],
  screen: ["1920x1080", "390x844", "1440x900"],
  referrer: Array.from({ length: 45 }, (_, i) => `site-${i + 1}.example.com`),
};

const name = (field: Field, value: string) =>
  field === "country" ? (COUNTRIES[value] ?? value) : value;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The fake API: 400ms, then 20 rows from `offset`, matched by name. */
async function fakeLoad(field: Field, search: string, offset: number): Promise<ValuePage> {
  await wait(400);
  const q = search.toLowerCase();
  const all = ALL[field].filter((v) => !q || (v && name(field, v).toLowerCase().includes(q)));
  return {
    rows: all.slice(offset, offset + 20).map((v, i) => ({
      value: v,
      name: v === null ? "Unknown" : undefined,
      number: Math.round(48_000 / (offset + i + 1)),
    })),
    more: offset + 20 < all.length,
  };
}

/** Screen size isn't in the data; Browser can't go with Query (the fake API's own rule). */
function fieldState(field: Field, active: Field[]): FieldState {
  if (active.includes(field)) return { off: null, note: null };
  if (field === "screen") return { off: "Not in this site's data", note: null };
  if (field === "browser" && active.includes("query")) return { off: "Not with Query", note: null };
  if (field === "referrer") return { off: null, note: "Only the last 7 days" };
  return { off: null, note: null };
}

function Demo({
  first,
  failing = false,
  lead,
}: {
  first: Filter<Field>[];
  failing?: boolean;
  lead?: ReactNode;
}) {
  const [filters, setFilters] = useState(first);
  const [applies, setApplies] = useState(0);
  const [broken, setBroken] = useState(failing);
  const values = (field: Field): ValueSource => {
    const numberLabel = field === "query" ? "Clicks" : "Visitors";
    if (broken && field === "country")
      return {
        numberLabel,
        error: new Error("The fake API is down."),
        onRetry: () => setBroken(false),
      };
    return {
      numberLabel,
      key: ["components-filters", JSON.stringify(filters)],
      load: ({ search, offset }) => fakeLoad(field, search, offset),
    };
  };
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <Filters
        groups={GROUPS}
        filters={filters}
        values={values}
        fieldState={fieldState}
        describe={(field, value) => ({
          name: name(field, value),
          icon: field === "country" ? flag(value) : undefined,
        })}
        note="Some fields can't be filtered here, or only on some days."
        hint="or click a row in any card"
        scope={JSON.stringify(filters)}
        onApply={(changes) => {
          setFilters((now) => applyChanges(now, changes));
          setApplies((n) => n + 1);
        }}
        onRemove={(field) => setFilters((now) => now.filter((f) => f.field !== field))}
        onClearAll={() => setFilters([])}
        aside="Last 28 days, 3 – 30 Nov 2026 vs the period before"
        lead={lead}
      />
      <p className="text-xs text-foreground-lighter">
        {applies === 1 ? "1 Apply" : `${applies} Applies`} so far (one change each, however many
        tabs).
      </p>
    </div>
  );
}

const TYPES = [
  { value: "web", label: "Web" },
  { value: "image", label: "Image" },
  { value: "discover", label: "Discover" },
  { value: "webMultimodal", label: "Web multimodal" },
];

function TypeDemo() {
  const [type, setType] = useState("web");
  return (
    <DropdownButton
      label="Search type"
      menuTitle="Search type"
      options={TYPES}
      value={type}
      onChange={setType}
      className="h-[26px] w-[12.5rem] px-2 text-xs [&>svg]:ml-auto"
    />
  );
}

export function FiltersExamples() {
  return (
    <>
      <Example
        title="Two groups, no filters yet"
        note="+ Filter: Search has one field (no tabs); Audience has seven tabs that scroll. Lists load after 400ms, 20 at a time as you scroll. Screen size is greyed; tick a Query and Browser greys too."
      >
        <Demo first={[]} />
      </Example>
      <Example
        title="With filters"
        note="A chip opens its group on its own tab. Several values read “or”; is not reads “is not”."
      >
        <Demo
          first={[
            { field: "query", values: ["running shoes"] },
            { field: "country", values: ["US", "IN", "GB", "DE"] },
            { field: "device", values: ["tablet"], not: true },
          ]}
        />
      </Example>
      <Example
        title="A control before the chips"
        note="lead: Search Console's search type, a Dropdown button at a chip's height and a fixed width (12.5rem), so picking a type never moves + Filter."
      >
        <Demo first={[]} lead={<TypeDemo />} />
      </Example>
      <Example
        title="A list that can't load"
        note="Audience opens on Country, whose list fails: the page's error with Retry, which brings it back."
      >
        <Demo first={[{ field: "query", values: ["running shoes"] }]} failing />
      </Example>
    </>
  );
}
