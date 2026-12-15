// /components/dropdown: both looks of the Dropdown button, with sample choices.

import { useState } from "react";
import {
  type ChoiceOption,
  DropdownButton,
  type DropdownButtonProps,
} from "../../components/dashboard/DropdownButton.tsx";
import { Example } from "./showcase.tsx";

const COMPARE: ChoiceOption[] = [
  { value: "previous", label: "Previous period" },
  { value: "year", label: "Same days last year" },
  { value: "none", label: "Nothing" },
];

const STEPS: ChoiceOption[] = [
  { value: "hour", label: "By hour" },
  { value: "day", label: "By day" },
  { value: "week", label: "By week" },
  { value: "month", label: "By month" },
];

const TOTALS_STEPS: ChoiceOption[] = STEPS.map((s) =>
  s.value === "hour"
    ? { ...s, disabled: true, reason: "These days have only daily totals" }
    : s.value === "month"
      ? { ...s, disabled: true, reason: "Pick 60 days or more" }
      : s,
);

const SEARCH_TYPES: ChoiceOption[] = [
  { value: "web", label: "Web" },
  { value: "discover", label: "Google Discover and Google News together" },
  { value: "image", label: "Image" },
];

/** A Dropdown button that keeps its own value, with the value shown under it. */
function Demo({
  first,
  showValue = true,
  ...props
}: Omit<DropdownButtonProps, "value" | "onChange"> & { first: string; showValue?: boolean }) {
  const [value, setValue] = useState(first);
  return (
    <div className="flex min-w-0 flex-col items-start gap-2">
      <DropdownButton value={value} onChange={setValue} {...props} />
      {showValue && (
        <p className="text-xs text-foreground-lighter">
          Value: <code>{value}</code>
        </p>
      )}
    </div>
  );
}

/** A card header like a chart's: the title on the left, the quiet dropdown on the right. */
function CardWithStep({ options, first }: { options: ChoiceOption[]; first: string }) {
  const [step, setStep] = useState(first);
  return (
    <div className="max-w-md rounded-lg border bg-surface-100 p-3">
      <div className="flex items-center justify-between gap-3">
        <h4 className="truncate text-sm text-foreground">Visitors over time</h4>
        <DropdownButton
          variant="quiet"
          label="Chart step"
          options={options}
          value={step}
          onChange={setStep}
          align="end"
        />
      </div>
      <div className="mt-3 flex h-24 items-center justify-center rounded-md border border-dashed border-border-muted text-xs text-foreground-lighter">
        Chart, {options.find((o) => o.value === step)?.label.toLowerCase()}
      </div>
    </div>
  );
}

export function DropdownExamples() {
  return (
    <>
      <Example
        title="Field look"
        note='variant="field": bordered, the label inside. For toolbars and the row under a page header.'
      >
        <Demo label="Compare" menuTitle="Compare with" options={COMPARE} first="previous" />
      </Example>
      <Example
        title="Quiet look, inside a card"
        note='variant="quiet": no border until hover or focus. The label "Chart step" is for screen readers only.'
      >
        <CardWithStep options={STEPS} first="day" />
      </Example>
      <Example
        title="Disabled options with a reason"
        note="By hour and By month can't be picked; the reason shows under each in the menu."
      >
        <CardWithStep options={TOTALS_STEPS} first="day" />
      </Example>
      <Example
        title="Long labels"
        note="The button is cut short with … (full text in its title); the menu is at most 288px wide and wraps."
      >
        <div className="flex max-w-xs flex-col gap-3">
          <Demo label="Search type" options={SEARCH_TYPES} first="discover" />
          <Demo variant="quiet" label="Search type" options={SEARCH_TYPES} first="discover" />
        </div>
      </Example>
      <Example
        title="In a toolbar"
        note="Several field dropdowns in a row that wraps; try the Phone width."
      >
        <div className="flex flex-wrap items-center gap-2">
          <Demo
            label="Compare"
            menuTitle="Compare with"
            options={COMPARE}
            first="year"
            showValue={false}
          />
          <Demo label="Search type" options={SEARCH_TYPES} first="web" showValue={false} />
          <Demo label="Step" options={STEPS} first="week" showValue={false} align="end" />
        </div>
      </Example>
    </>
  );
}
