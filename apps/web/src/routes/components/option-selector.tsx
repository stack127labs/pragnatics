// /components/option-selector: the Option selector, wide and narrow, with
// sample choices.

import { useState } from "react";
import type { ChoiceOption } from "../../components/dashboard/DropdownButton.tsx";
import {
  OptionSelector,
  type OptionSelectorProps,
} from "../../components/dashboard/OptionSelector.tsx";
import { Example } from "./showcase.tsx";

const CHART_TYPES: ChoiceOption[] = [
  { value: "line", label: "Line" },
  { value: "bar", label: "Bar" },
];

const STEPS: ChoiceOption[] = [
  { value: "hour", label: "Hour", disabled: true, reason: "These days have only daily totals" },
  { value: "day", label: "Day" },
  { value: "week", label: "Week" },
  { value: "month", label: "Month" },
];

const SEARCH_TYPES: ChoiceOption[] = [
  { value: "web", label: "Web" },
  { value: "image", label: "Image" },
  { value: "video", label: "Video" },
  { value: "news", label: "News" },
  { value: "discover", label: "Discover" },
];

const LONG: ChoiceOption[] = [
  { value: "visitors", label: "Unique visitors" },
  { value: "views", label: "Page views" },
  { value: "duration", label: "Average visit duration" },
  { value: "bounce", label: "Bounce rate" },
];

/** An Option selector that keeps its own value, with the value shown under it. */
function Demo({
  first,
  showValue = true,
  ...props
}: Omit<OptionSelectorProps, "value" | "onChange"> & { first: string; showValue?: boolean }) {
  const [value, setValue] = useState(first);
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <OptionSelector value={value} onChange={setValue} {...props} />
      {showValue && (
        <p className="text-xs text-foreground-lighter">
          Value: <code>{value}</code>
        </p>
      )}
    </div>
  );
}

/** A card header: the title, then the selector taking the space left, lined up right. */
function CardHeader({
  title,
  options,
  first,
}: {
  title: string;
  options: ChoiceOption[];
  first: string;
}) {
  const [value, setValue] = useState(first);
  return (
    <div className="rounded-lg border bg-surface-100 p-3">
      <div className="flex items-center gap-3">
        <h4 className="shrink-0 text-sm text-foreground">{title}</h4>
        <OptionSelector
          label={title}
          options={options}
          value={value}
          onChange={setValue}
          align="end"
          className="flex flex-1 justify-end"
        />
      </div>
      <p className="mt-3 text-xs text-foreground-lighter">
        Value: <code>{value}</code>
      </p>
    </div>
  );
}

/** A box whose width a slider sets, to watch the selector collapse and come back. */
function Resizable() {
  const [width, setWidth] = useState(320);
  const [value, setValue] = useState("day");
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <label className="flex items-center gap-3 text-xs text-foreground-light">
        Width
        <input
          type="range"
          min={80}
          max={340}
          value={width}
          onChange={(e) => setWidth(Number(e.target.value))}
          className="w-48 accent-[hsl(var(--brand-default))]"
        />
        <span className="tabular w-12">{width}px</span>
      </label>
      <div
        className="max-w-full rounded-md border border-dashed border-border-muted p-2"
        style={{ width }}
      >
        <OptionSelector label="Chart step" options={STEPS} value={value} onChange={setValue} />
      </div>
    </div>
  );
}

export function OptionSelectorExamples() {
  return (
    <>
      <p className="text-sm text-foreground-light">
        A radio group: Tab reaches the picked choice, the arrow keys move and pick (skipping
        disabled ones). When the choices don't fit, it turns into the Dropdown button's quiet look;
        it measures the row with a ResizeObserver, so it follows the space it has, not the window.
      </p>
      <Example title="Two choices" note="Chart type: Line or Bar.">
        <Demo label="Chart type" options={CHART_TYPES} first="line" />
      </Example>
      <Example
        title="A disabled choice"
        note="Hour can't be picked (pointer over it for the reason); the arrow keys skip it."
      >
        <Demo label="Chart step" options={STEPS} first="day" />
      </Example>
      <Example
        title="In a card header, collapses when narrow"
        note="Five search types beside the title. At the Phone width they don't fit and it becomes a dropdown."
      >
        <CardHeader title="Clicks by search type" options={SEARCH_TYPES} first="web" />
      </Example>
      <Example
        title="Any width"
        note="Drag the slider: under about 190px the four steps become a dropdown, and come back when there is room."
      >
        <Resizable />
      </Example>
      <Example
        title="Long labels"
        note="Longer choices collapse sooner: these four fit at Tablet, not at Phone."
      >
        <Demo label="Metric" options={LONG} first="duration" />
      </Example>
    </>
  );
}
