// Date range picker: one button with the range's name ("Last 30 days") that
// opens the picker. The heavy calendar (react-day-picker, date-fns) and phone
// sheet (vaul) live in DateRangeBody.tsx and load on hover/focus/click so cold
// dashboard loads stay tiny.

import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { Fragment, lazy, type ReactNode, Suspense, useState, useSyncExternalStore } from "react";
import {
  countDays,
  type DatePreset,
  type DateRangeValue,
  daysText,
  type Limits,
  rangeName,
  resolvedDates,
  resolveRange,
  type Step,
  stepRange,
  todayIn,
} from "../../lib/date-range.ts";
import { Button } from "../../ui/supabase/src/components/Button/Button.tsx";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "../../ui/supabase/src/components/shadcn/ui/popover.tsx";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";

export type { DatePreset, DateRangeValue } from "../../lib/date-range.ts";

const loadDateRangeBody = () => import("./DateRangeBody.tsx");
const PickerBody = lazy(() => loadDateRangeBody().then((m) => ({ default: m.PickerBody })));
const DateRangePhoneDrawer = lazy(() =>
  loadDateRangeBody().then((m) => ({ default: m.DateRangePhoneDrawer })),
);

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
  const [drawerLoaded, setDrawerLoaded] = useState(false);
  const resolved = resolveRange(value, limits);
  const name = rangeName(resolved);
  const dates = resolvedDates(resolved);

  const preload = () => {
    if (!off) void loadDateRangeBody();
  };

  const triggerProps = {
    variant: "default" as const,
    size: "small" as const,
    icon: <CalendarDays />,
    iconRight: <ChevronDown />,
    "aria-label": off
      ? `Date range: ${off}`
      : resolved.preset
        ? `Date range: ${name}, ${dates}`
        : `Date range: ${name}`,
    "aria-haspopup": "dialog" as const,
    disabled: !!off,
    focusableWhenDisabled: !!off,
    title: off ?? (arrows ? name : undefined),
    onMouseEnter: preload,
    onFocus: preload,
    className: arrows
      ? "min-w-0 flex-1 justify-start text-[0.8125rem] [&>span]:tabular [&>span]:flex-1 [&>span]:text-left"
      : undefined,
  };

  const bodyKey = [
    JSON.stringify(value),
    limits.today,
    limits.minDate ?? "",
    limits.lastDay ?? "",
    limits.maxDays ?? "",
    timeZone,
    (presets ?? []).join(","),
  ].join("|");

  const bodyProps = {
    phone,
    value,
    limits,
    timeZone,
    weekStart,
    presets,
    onCancel: () => setOpen(false),
    onApply: (next: DateRangeValue) => {
      setOpen(false);
      onChange(next);
    },
  };

  const offStep: Step | null = off ? { ok: false, reason: off } : null;
  const earlier = arrows ? (offStep ?? stepRange(value, -1, limits)) : null;
  const later = arrows ? (offStep ?? stepRange(value, 1, limits)) : null;
  // All time never moves: no arrows rather than two that are always off.
  const showArrows = arrows && resolved.preset !== "all";

  const picker = phone ? (
    <>
      <Button
        {...triggerProps}
        aria-expanded={open && !off}
        onClick={() => {
          if (off) return;
          setDrawerLoaded(true);
          setOpen(true);
        }}
      >
        {name}
      </Button>
      {(drawerLoaded || open) && (
        <Suspense fallback={null}>
          <DateRangePhoneDrawer
            open={open && !off}
            onOpenChange={(o) => setOpen(o && !off)}
            bodyKey={bodyKey}
            {...bodyProps}
          />
        </Suspense>
      )}
    </>
  ) : (
    <Popover open={open && !off} onOpenChange={(o) => setOpen(o && !off)}>
      <PopoverTrigger asChild>
        <Button {...triggerProps}>{name}</Button>
      </PopoverTrigger>
      <PopoverContent
        align={align}
        collisionPadding={16}
        onOpenAutoFocus={(e) => {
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
        {open && (
          <Suspense
            fallback={
              <div className="flex h-[340px] w-[540px] max-w-full flex-col gap-3 p-4">
                <Skeleton className="h-full w-full" />
              </div>
            }
          >
            <Fragment key={bodyKey}>
              <PickerBody {...bodyProps} />
            </Fragment>
          </Suspense>
        )}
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
      disabled={!to}
      focusableWhenDisabled
      onClick={() => to && onStep(to)}
      className="w-[34px] shrink-0 justify-center px-0"
    />
  );
}
