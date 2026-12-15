// Date range picker: one button with the range's name ("Last 30 days") that
// opens the picker. Laptop and tablet: a popover with the presets on the
// left, two months on the right and typed From and To days under them.
// Phone (a window under 720px wide): a bottom sheet with the presets as
// chips and one month. Nothing changes outside until Apply; Escape or Cancel
// closes without a change, and focus goes back to the button.
// With `arrows`, a previous and a next period button sit together after it
// and move the range at once (no Apply): by a month for the month presets
// and custom days with `per: "month"`, by a year for This year and
// `per: "year"`, otherwise by the range's own length. An arrow whose new
// range fails the picker's own limits is off, its title saying why.
// The group never changes size with the range: it has one fixed width (room
// for the longest name, "28 Dec 2025 – 28 May 2026"), the button fills what
// the arrows leave, and the dates sit on a line of their own under it. So the
// arrows, and whatever comes after the group, stay in one place press after
// press.
// The rules (presets to days, typed dates, limits, labels, steps) are in
// lib/date-range.ts.

import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { Fragment, type ReactNode, useId, useRef, useState, useSyncExternalStore } from "react";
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
  rangeName,
  resolvedDates,
  resolveRange,
  type Step,
  spanLabel,
  stepRange,
  todayIn,
} from "../../lib/date-range.ts";
import { Button } from "../../ui/supabase/src/components/Button/Button.tsx";
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
} from "../../ui/supabase/src/components/shadcn/ui/drawer.tsx";
import { Input } from "../../ui/supabase/src/components/shadcn/ui/input.tsx";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "../../ui/supabase/src/components/shadcn/ui/popover.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";

export type { DatePreset, DateRangeValue } from "../../lib/date-range.ts";

export interface DateRangePickerProps {
  /** The range: a preset (`{ preset: "30d" }`) or two days (`{ from, to }`, YYYY-MM-DD, both included). */
  value: DateRangeValue;
  /** Called on Apply, and on an arrow press. */
  onChange: (value: DateRangeValue) => void;
  /** The project's time zone: whose days these are, and when today is. */
  timeZone: string;
  /** Today in that time zone (YYYY-MM-DD). Worked out from the clock when left out. */
  today?: string;
  /** The day the project's weeks start on: 1 Monday (default), 0 Sunday, 6 Saturday. */
  weekStart?: 0 | 1 | 6;
  /** The first day with data: earlier days can't be picked, and presets start there at the earliest. */
  minDate?: string;
  /**
   * The newest day with data, for a connector that is days behind (Bing):
   * Last 7, 30, 90 days and All time end on it, calendar presets stop at it,
   * later days can't be picked and the next arrow stops there. Custom days
   * already picked (from the address) stay as picked. Default today.
   */
  lastDay?: string;
  /** The most days a range may cover; longer presets leave the list. */
  maxDays?: number;
  /** The presets to offer (all by default), always in the list's order. */
  presets?: DatePreset[];
  /**
   * The exact days in muted text next to the button (default true). With
   * `arrows`, on a line under it, and the day count for custom days; false
   * leaves the line out (a page that shows the dates elsewhere).
   */
  showDates?: boolean;
  /** Which edge of the button the popover lines up with (default "start"). */
  align?: "start" | "end";
  /**
   * Previous and next period buttons after the button (default false), in a
   * box of one fixed width (`ARROWS_GROUP_WIDTH`, at most its container's)
   * with the dates on a line under them. Hidden for All time (the button
   * takes their room); next is off when it would pass today (or `lastDay`), previous when
   * the whole range would be before minDate.
   */
  arrows?: boolean;
  /**
   * Greyed out in place, with this reason in its title and for screen
   * readers ("Crawl data is the newest check, not a range"): the page's
   * numbers aren't a range right now. The button and arrows keep their
   * places and sizes, so nothing moves; nothing opens.
   */
  off?: string;
  /** Classes for the picker's outer box (its place in the parent's layout). */
  className?: string;
}

/**
 * The width of the picker with `arrows`: the button and the two 34px arrows.
 * Fits the longest name a range can have ("28 Dec 2025 – 28 May 2026", about
 * 172px at 13px) with room to spare, and a 375px phone's 343px of content.
 * In rem, so it grows with the text when someone makes the text bigger.
 */
export const ARROWS_GROUP_WIDTH = "21.25rem";

/** Under this window width the picker opens as a bottom sheet. */
const PHONE_QUERY = "(max-width: 719px)";

function subscribePhone(onChange: () => void) {
  const media = window.matchMedia(PHONE_QUERY);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

/** True on a phone-sized window. The picker is an overlay, so the window decides, not the container. */
function useIsPhone() {
  return useSyncExternalStore(
    subscribePhone,
    () => window.matchMedia(PHONE_QUERY).matches,
    () => false,
  );
}

const toDate = (day: string) => {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return new Date(y, m - 1, d);
};
const toDay = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/** The picker's choice before Apply. Typed text, so a half-typed day stays as it is. */
interface Draft {
  /** A preset, or null for custom days. */
  preset: DatePreset | null;
  fromText: string;
  toText: string;
}

const zoneName = (z: string) => z.replaceAll("_", " ");

const END = "bg-[hsl(var(--brand-default))] text-black font-medium";
const BETWEEN = "bg-[color-mix(in_srgb,hsl(var(--brand-default))_16%,transparent)]";

export function DateRangePicker({
  value,
  onChange,
  timeZone,
  today: todayProp,
  weekStart = 1,
  minDate,
  lastDay,
  maxDays,
  presets,
  showDates = true,
  align = "start",
  arrows = false,
  off,
  className,
}: DateRangePickerProps) {
  const today = todayProp ?? todayIn(timeZone);
  const limits: Limits = { today, lastDay, minDate, maxDays };
  const phone = useIsPhone();
  const [open, setOpen] = useState(false);
  const resolved = resolveRange(value, limits);
  const name = rangeName(resolved);
  const dates = resolvedDates(resolved);

  const trigger = (
    <Button
      variant="default"
      size="small"
      icon={<CalendarDays />}
      iconRight={<ChevronDown />}
      aria-label={
        off
          ? `Date range: ${off}`
          : resolved.preset
            ? `Date range: ${name}, ${dates}`
            : `Date range: ${name}`
      }
      aria-haspopup="dialog"
      // Off: still focusable and hoverable, so its title says why.
      disabled={!!off}
      focusableWhenDisabled={!!off}
      // With arrows: fills the group's fixed width, the name on the left and
      // the chevron on the right, so its size never follows the name.
      title={off ?? (arrows ? name : undefined)}
      className={
        arrows
          ? "min-w-0 flex-1 justify-start text-[0.8125rem] [&>span]:tabular [&>span]:flex-1 [&>span]:text-left"
          : undefined
      }
    >
      {name}
    </Button>
  );

  const body = (
    <PickerBody
      phone={phone}
      value={value}
      limits={limits}
      timeZone={timeZone}
      weekStart={weekStart}
      presets={presets}
      onCancel={() => setOpen(false)}
      onApply={(next) => {
        setOpen(false);
        onChange(next);
      }}
    />
  );

  // A new value or new limits while open start the draft again from them, so
  // Apply never sends a draft made from old props.
  const bodyKeyed = (
    <Fragment
      key={[
        JSON.stringify(value),
        limits.today,
        limits.minDate ?? "",
        limits.lastDay ?? "",
        limits.maxDays ?? "",
        timeZone,
        (presets ?? []).join(","),
      ].join("|")}
    >
      {body}
    </Fragment>
  );

  const offStep: Step | null = off ? { ok: false, reason: off } : null;
  const earlier = arrows ? (offStep ?? stepRange(value, -1, limits)) : null;
  const later = arrows ? (offStep ?? stepRange(value, 1, limits)) : null;
  // All time never moves: no arrows rather than two that are always off.
  const showArrows = arrows && resolved.preset !== "all";

  const picker = phone ? (
    // autoFocus: focus moves into the sheet when it opens (vaul's default is off).
    <Drawer open={open && !off} onOpenChange={(o) => setOpen(o && !off)} autoFocus>
      <DrawerTrigger asChild>{trigger}</DrawerTrigger>
      <DrawerContent>{open && bodyKeyed}</DrawerContent>
    </Drawer>
  ) : (
    <Popover open={open && !off} onOpenChange={(o) => setOpen(o && !off)}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        align={align}
        collisionPadding={16}
        onOpenAutoFocus={(e) => {
          // Start on the picked preset, not the first one.
          const picked = (e.currentTarget as HTMLElement).querySelector<HTMLElement>(
            '[aria-pressed="true"]',
          );
          if (picked) {
            e.preventDefault();
            picked.focus();
          }
        }}
        className="w-auto max-w-[calc(100vw-32px)] overflow-hidden p-0"
        aria-label="Date range"
      >
        {bodyKeyed}
      </PopoverContent>
    </Popover>
  );

  if (!arrows) {
    return (
      <div className={cn("flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1", className)}>
        {picker}
        {showDates && resolved.preset && (
          <span aria-hidden className="tabular text-xs text-foreground-lighter">
            {dates}
          </span>
        )}
      </div>
    );
  }

  // With arrows: one box of a fixed width (never wider than its container),
  // the button and the arrows on one line that never wraps, and under them a
  // line that is always there: the dates for a preset, the day count for
  // custom days (whose dates are the button's name).
  const under =
    resolved.preset !== null
      ? dates
      : resolved.from
        ? daysText(countDays(resolved.from, resolved.to))
        : "";
  return (
    <div
      className={cn("flex min-w-0 max-w-full flex-col gap-1", className)}
      style={{ width: ARROWS_GROUP_WIDTH }}
    >
      <div className="flex min-w-0 items-center gap-1">
        {picker}
        {showArrows && (
          <>
            <StepButton
              label="Previous period"
              icon={<ChevronLeft />}
              step={earlier}
              onStep={onChange}
            />
            <StepButton
              label="Next period"
              icon={<ChevronRight />}
              step={later}
              onStep={onChange}
            />
          </>
        )}
      </div>
      {/* Always there when shown (a fixed height), so the box never changes size. */}
      {showDates && (
        <span
          aria-hidden
          className="tabular h-4 truncate text-xs leading-4 text-foreground-lighter"
        >
          {under}
        </span>
      )}
    </div>
  );
}

/** A previous or next period button: square, the same height as the picker's button. */
function StepButton({
  label,
  icon,
  step,
  onStep,
}: {
  label: string;
  icon: ReactNode;
  /** Where it goes, or why it is off (said in its title). */
  step: Step | null;
  onStep: (value: DateRangeValue) => void;
}) {
  const to = step?.ok ? step.value : null;
  return (
    <Button
      variant="default"
      size="small"
      icon={icon}
      aria-label={label}
      title={step && !step.ok ? `${label}: ${step.reason.toLowerCase()}` : label}
      // Still focusable and hoverable when off, so the title says why.
      disabled={!to}
      focusableWhenDisabled
      onClick={() => to && onStep(to)}
      className="w-[34px] shrink-0 justify-center px-0"
    />
  );
}

/** The inside of the popover or the sheet. Mounted on open, so each opening starts from the value. */
function PickerBody({
  phone,
  value,
  limits,
  timeZone,
  weekStart,
  presets: only,
  onCancel,
  onApply,
}: {
  phone: boolean;
  value: DateRangeValue;
  limits: Limits;
  timeZone: string;
  weekStart: 0 | 1 | 6;
  presets?: DatePreset[];
  onCancel: () => void;
  onApply: (value: DateRangeValue) => void;
}) {
  const id = useId();
  const { today, minDate, maxDays } = limits;
  // Today, or the newest day with data: no later day can be picked.
  const last = lastDayOf(limits);
  const fromRef = useRef<HTMLInputElement>(null);
  const presets = availablePresets(limits, only);

  const draftOf = (v: DateRangeValue): Draft => {
    const r = resolveRange(v, limits);
    // A preset this picker doesn't offer (longer than maxDays, or not in
    // `presets`) opens as its dates, so the usual checks apply to it.
    const offered = r.preset !== null && presets.some((p) => p.id === r.preset);
    return { preset: offered ? r.preset : null, fromText: r.from ?? "", toText: r.to };
  };
  const [opened] = useState<Draft>(() => draftOf(value));
  const [draft, setDraft] = useState<Draft>(opened);
  /** The calendar's first month on screen. */
  const monthFor = (to: string) => monthStart(to, phone ? 0 : -1);
  const [month, setMonth] = useState(() => monthFor(resolveRange(value, limits).to));

  const from = parseDay(draft.fromText);
  const to = parseDay(draft.toText);
  // Custom days picked before (in the address) may run past lastDay: they
  // stay as picked, so Apply takes them unchanged. Any change is a new pick,
  // which lastDay limits.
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
  // An offered preset is always a good range, even All time with no first day (no From).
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

  // What the calendar shows. A half-picked range shows its first day only.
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
    <div className="flex flex-col">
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
    // The modifiers style the cell; its button inherits the colours.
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
