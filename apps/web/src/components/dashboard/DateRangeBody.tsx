// Lazily loaded calendar body & phone drawer for DateRangePicker so
// react-day-picker, date-fns and vaul stay out of the initial page bundle.

import { Fragment, useEffect, useId, useRef, useState } from "react";
import { DayPicker, type DayPickerProps, type Matcher } from "react-day-picker";
import {
  addDays,
  availablePresets,
  checkRange,
  clickDay,
  countDays,
  DAY_FORMAT,
  type DatePreset,
  type DateRangeValue,
  daysText,
  type Limits,
  lastDayOf,
  monthStart,
  parseDay,
  pickedDays,
  resolveRange,
  spanLabel,
} from "../../lib/date-range.ts";
import { Button } from "../../ui/supabase/src/components/Button/Button.tsx";
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from "../../ui/supabase/src/components/shadcn/ui/drawer.tsx";
import { Input } from "../../ui/supabase/src/components/shadcn/ui/input.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";

const toDate = (day: string) => {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return new Date(y, m - 1, d);
};
const toDay = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

interface Draft {
  preset: DatePreset | null;
  fromText: string;
  toText: string;
}

const zoneName = (z: string) => z.replaceAll("_", " ");

const END = "bg-[hsl(var(--brand-default))] text-black font-medium";
const BETWEEN = "bg-[color-mix(in_srgb,hsl(var(--brand-default))_16%,transparent)]";

export interface DateRangeBodyProps {
  phone: boolean;
  value: DateRangeValue;
  limits: Limits;
  timeZone: string;
  weekStart: 0 | 1 | 6;
  presets?: DatePreset[];
  onCancel: () => void;
  onApply: (value: DateRangeValue) => void;
}

export function DateRangePhoneDrawer({
  open,
  onOpenChange,
  bodyKey,
  ...bodyProps
}: DateRangeBodyProps & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bodyKey: string;
}) {
  return (
    <Drawer open={open} onOpenChange={onOpenChange} autoFocus>
      <DrawerContent>
        {open && (
          <Fragment key={bodyKey}>
            <PickerBody {...bodyProps} />
          </Fragment>
        )}
      </DrawerContent>
    </Drawer>
  );
}

/** The inside of the popover or the sheet. Mounted on open, so each opening starts from the value. */
export function PickerBody({
  phone,
  value,
  limits,
  timeZone,
  weekStart,
  presets: only,
  onCancel,
  onApply,
}: DateRangeBodyProps) {
  const id = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const { today, minDate, maxDays } = limits;
  const last = lastDayOf(limits);
  const fromRef = useRef<HTMLInputElement>(null);
  const presets = availablePresets(limits, only);

  // If the lazy chunk loaded after the popover opened, move focus to the picked preset.
  useEffect(() => {
    if (phone) return;
    const picked = rootRef.current?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (picked && !rootRef.current?.contains(document.activeElement)) picked.focus();
  }, [phone]);

  const draftOf = (v: DateRangeValue): Draft => {
    const r = resolveRange(v, limits);
    const offered = r.preset !== null && presets.some((p) => p.id === r.preset);
    return { preset: offered ? r.preset : null, fromText: r.from ?? "", toText: r.to };
  };
  const [opened] = useState<Draft>(() => draftOf(value));
  const [draft, setDraft] = useState<Draft>(opened);
  const monthFor = (to: string) => monthStart(to, phone ? 0 : -1);
  const [month, setMonth] = useState(() => monthFor(resolveRange(value, limits).to));

  const from = parseDay(draft.fromText);
  const to = parseDay(draft.toText);
  const unchanged =
    draft.preset === null &&
    opened.preset === null &&
    draft.fromText === opened.fromText &&
    draft.toText === opened.toText;
  const check = checkRange(
    draft.fromText,
    draft.toText,
    unchanged ? { ...limits, lastDay: undefined } : limits,
  );
  const canApply = draft.preset !== null || check.ok;
  const error = draft.preset === null && !check.ok ? check.error : null;

  const pickPreset = (preset: DatePreset) => {
    const next = draftOf({ preset });
    setDraft(next);
    setMonth(monthFor(next.toText));
  };
  const pickCustom = () => {
    setDraft((d) => ({ ...d, preset: null }));
    if (!phone) fromRef.current?.focus();
  };
  const type = (key: "fromText" | "toText", text: string) => {
    setDraft((d) => ({ ...d, preset: null, [key]: text }));
    const day = parseDay(text);
    if (day && day <= last) setMonth(monthFor(day));
  };
  const apply = () => {
    if (draft.preset) onApply({ preset: draft.preset });
    else if (check.ok) onApply(pickedDays(check.from, check.to, value));
  };

  const selFrom = from ?? null;
  const selTo = selFrom && to && to >= selFrom ? to : null;
  const picking = draft.preset === null && selFrom !== null && !draft.toText.trim();

  const disabled: Matcher[] = [{ after: toDate(last) }];
  if (minDate) disabled.push({ before: toDate(minDate) });
  if (picking && maxDays && selFrom)
    disabled.push({ after: toDate(addDays(selFrom, maxDays - 1)) });

  const count = draft.preset
    ? selFrom && to
      ? daysText(countDays(selFrom, to))
      : "All days"
    : check.ok
      ? daysText(check.days)
      : null;
  const note =
    error ??
    (picking ? "Now pick the last day." : `Both days included. Days in ${zoneName(timeZone)}.`);

  const calendar = (
    <RangeCalendar
      phone={phone}
      month={month}
      onMonth={setMonth}
      from={selFrom}
      to={selTo}
      today={today}
      weekStart={weekStart}
      minDate={minDate}
      disabled={disabled}
      onDay={(day) => {
        const next = clickDay(
          {
            from: draft.preset === null ? selFrom : null,
            to: draft.preset === null ? selTo : null,
          },
          day,
        );
        setDraft({ preset: null, fromText: next.from, toText: next.to ?? "" });
      }}
    />
  );

  const applyButton = (
    <Button
      variant="primary"
      size={phone ? "small" : "tiny"}
      disabled={!canApply}
      focusableWhenDisabled
      aria-describedby={`${id}-note`}
      onClick={apply}
    >
      Apply
    </Button>
  );

  const noteLine = (
    <p
      id={`${id}-note`}
      aria-live="polite"
      className={cn("text-xs", error ? "text-destructive" : "text-foreground-lighter")}
    >
      {note}
    </p>
  );

  if (phone) {
    const summary =
      selFrom && (selTo || draft.preset)
        ? `${spanLabel(selFrom, selTo ?? selFrom, { year: false })}${count ? ` · ${count}` : ""}`
        : draft.preset
          ? `Up to ${spanLabel(last, last, { year: false })}`
          : "Pick the first day";
    return (
      <>
        <DrawerHeader className="pb-2 text-left">
          <DrawerTitle className="text-base">Date range</DrawerTitle>
          <DrawerDescription className="sr-only">
            Pick a preset or two days in the calendar, then Apply.
          </DrawerDescription>
        </DrawerHeader>
        <div className="flex flex-col gap-3 overflow-y-auto px-4">
          <ul className="flex flex-wrap gap-2" aria-label="Presets">
            {presets.map((p) => (
              <li key={p.id}>
                <Chip on={draft.preset === p.id} onClick={() => pickPreset(p.id)}>
                  {p.short}
                </Chip>
              </li>
            ))}
            <li>
              <Chip on={draft.preset === null} onClick={pickCustom}>
                Custom…
              </Chip>
            </li>
          </ul>
          <div className="flex justify-center">{calendar}</div>
          {noteLine}
        </div>
        <DrawerFooter className="flex-row items-center justify-between gap-3 border-t">
          <span className="tabular min-w-0 text-sm text-foreground-light">{summary}</span>
          {applyButton}
        </DrawerFooter>
      </>
    );
  }

  return (
    <div ref={rootRef} className="flex flex-col">
      <div className="flex">
        <ul className="flex w-36 shrink-0 flex-col gap-0.5 border-r p-2" aria-label="Presets">
          {presets.map((p) => (
            <li key={p.id}>
              <PresetButton on={draft.preset === p.id} onClick={() => pickPreset(p.id)}>
                {p.label}
              </PresetButton>
            </li>
          ))}
          <li role="presentation" className="my-1.5 border-t" />
          <li>
            <PresetButton on={draft.preset === null} onClick={pickCustom}>
              Custom…
            </PresetButton>
          </li>
        </ul>
        <div className="p-3">{calendar}</div>
      </div>
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3 border-t px-3 py-2.5">
        <fieldset className="flex min-w-0 flex-col gap-1.5">
          <legend className="sr-only">Custom days</legend>
          <div className="flex items-center gap-2">
            <label htmlFor={`${id}-from`} className="sr-only">
              From
            </label>
            <Input
              ref={fromRef}
              id={`${id}-from`}
              size="tiny"
              inputMode="numeric"
              autoComplete="off"
              placeholder={DAY_FORMAT}
              value={draft.fromText}
              onChange={(e) => type("fromText", e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && canApply && apply()}
              aria-invalid={error ? true : undefined}
              aria-describedby={`${id}-note`}
              className="tabular w-28"
            />
            <span aria-hidden className="text-foreground-lighter">
              –
            </span>
            <label htmlFor={`${id}-to`} className="sr-only">
              To
            </label>
            <Input
              id={`${id}-to`}
              size="tiny"
              inputMode="numeric"
              autoComplete="off"
              placeholder={DAY_FORMAT}
              value={draft.toText}
              onChange={(e) => type("toText", e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && canApply && apply()}
              aria-invalid={error ? true : undefined}
              aria-describedby={`${id}-note`}
              className="tabular w-28"
            />
          </div>
          {noteLine}
        </fieldset>
        <div className="ml-auto flex items-center gap-2">
          {count && <span className="tabular mr-1 text-xs text-foreground-light">{count}</span>}
          <Button variant="default" size="tiny" onClick={onCancel}>
            Cancel
          </Button>
          {applyButton}
        </div>
      </div>
    </div>
  );
}

function PresetButton({
  on,
  onClick,
  children,
}: {
  on: boolean;
  onClick: () => void;
  children: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={cn(
        "w-full rounded-md px-2 py-1.5 text-left text-xs text-foreground-light transition-colors hover:bg-surface-200 hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand",
        on && "bg-surface-300 text-foreground",
      )}
    >
      {children}
    </button>
  );
}

function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: string }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={cn(
        "h-8 rounded-full border px-3 text-sm text-foreground-light transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand",
        on ? "border-strong bg-surface-300 text-foreground" : "bg-surface-100",
      )}
    >
      {children}
    </button>
  );
}

/** Two months (one on phones), weeks from the project's week start, the range in the brand teal. */
function RangeCalendar({
  phone,
  month,
  onMonth,
  from,
  to,
  today,
  weekStart,
  minDate,
  disabled,
  onDay,
}: {
  phone: boolean;
  month: string;
  onMonth: (month: string) => void;
  from: string | null;
  to: string | null;
  today: string;
  weekStart: 0 | 1 | 6;
  minDate?: string;
  disabled: Matcher[];
  onDay: (day: string) => void;
}) {
  const cell = phone ? "size-10" : "size-8";
  const classNames: DayPickerProps["classNames"] = {
    root: "relative",
    months: "relative flex gap-6",
    month: "flex flex-col gap-2",
    month_caption: "flex h-7 items-center justify-center",
    caption_label: "text-sm font-medium text-foreground",
    nav: "absolute inset-x-0 top-0 z-10 flex h-7 items-center justify-between",
    button_previous:
      "flex size-7 items-center justify-center rounded-md text-foreground-light hover:bg-surface-200 hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand aria-disabled:pointer-events-none aria-disabled:opacity-30",
    button_next:
      "flex size-7 items-center justify-center rounded-md text-foreground-light hover:bg-surface-200 hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand aria-disabled:pointer-events-none aria-disabled:opacity-30",
    chevron: "size-4 fill-current",
    month_grid: "border-collapse",
    weekdays: "flex",
    weekday: cn(
      cell,
      "flex items-center justify-center text-[11px] font-normal text-foreground-lighter",
    ),
    week: "mt-0.5 flex",
    day: cn(cell, "p-0 text-center"),
    day_button: cn(
      "tabular flex size-full items-center justify-center rounded-md text-xs text-foreground hover:bg-surface-300 focus-visible:relative focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-brand disabled:cursor-not-allowed disabled:hover:bg-transparent",
      phone && "text-sm",
    ),
    range_middle: cn(BETWEEN, "[&>button]:rounded-none [&>button]:hover:bg-transparent"),
    range_start: cn(END, "rounded-l-md [&>button]:text-black [&>button]:hover:bg-transparent"),
    range_end: cn(END, "rounded-r-md [&>button]:text-black [&>button]:hover:bg-transparent"),
    selected: "",
    today: "[&>button]:underline [&>button]:decoration-2 [&>button]:underline-offset-4",
    disabled: "[&>button]:opacity-30",
    outside: "invisible",
    hidden: "invisible",
  };

  return (
    <DayPicker
      mode="range"
      selected={from ? { from: toDate(from), to: toDate(to ?? from) } : undefined}
      onSelect={(_range, picked) => onDay(toDay(picked))}
      month={toDate(month)}
      onMonthChange={(m) => onMonth(toDay(m))}
      numberOfMonths={phone ? 1 : 2}
      startMonth={minDate ? toDate(monthStart(minDate)) : undefined}
      endMonth={toDate(monthStart(today))}
      today={toDate(today)}
      weekStartsOn={weekStart}
      showOutsideDays={false}
      disabled={disabled}
      classNames={classNames}
    />
  );
}

export default PickerBody;
