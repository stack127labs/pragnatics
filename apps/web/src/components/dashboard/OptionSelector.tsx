// Option selector: a few choices, all visible, one picked ("Line · Bar",
// "Hour · Day · Week · Month"). Plain text; the picked one in the foreground
// colour with a 2px brand line under it, the others muted.
//
// It is a radio group, not tabs (it changes a setting, it doesn't show a
// panel): Radix RadioGroup, so role="radiogroup" and "radio" with
// aria-checked, one Tab stop, and the arrow keys move and pick, skipping
// disabled choices, with a brand focus ring.
//
// When the choices don't fit the space it has, it turns into the Dropdown
// button (quiet look) by itself. How it decides: a hidden copy of the row,
// kept in the layout with no height, gives the row's natural width, and a
// ResizeObserver compares it with the selector's own width whenever either
// changes (window, container, font load). A container query can't do this:
// it knows the container's width but not how wide the labels are.
// Because the hidden copy always takes its width in the layout, the
// selector's own width never depends on which look shows, so it doesn't
// flip back and forth. In a flex row give it `min-w-0` (and `flex-1` if it
// should take the space left) so it can shrink below the row's width.

import { RadioGroup as RadioGroupPrimitive } from "radix-ui";
import { useLayoutEffect, useRef, useState } from "react";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { type ChoiceOption, DropdownButton } from "./DropdownButton.tsx";

export type { ChoiceOption } from "./DropdownButton.tsx";

export interface OptionSelectorProps<T extends string = string> {
  /** Two to about five short choices. */
  options: ChoiceOption<T>[];
  value: T;
  onChange: (value: T) => void;
  /** What is picked: "Chart type". The group's name for screen readers, and the dropdown's. */
  label: string;
  /** Title of the menu once it has turned into a dropdown. Default: no title. */
  menuTitle?: string;
  /** Which edge the dropdown's menu lines up with. Default `start`. */
  align?: "start" | "end";
  className?: string;
}

const rowClass = "inline-flex items-center gap-3 whitespace-nowrap text-xs";
const itemPad = "px-0.5";

export function OptionSelector<T extends string>({
  options,
  value,
  onChange,
  label,
  menuTitle,
  align = "start",
  className,
}: OptionSelectorProps<T>) {
  const rootRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLSpanElement>(null);
  const [collapsed, setCollapsed] = useState(false);
  const collapsedRef = useRef(false);
  // The control being swapped out had focus: hand it to the new one.
  const refocus = useRef(false);

  useLayoutEffect(() => {
    const root = rootRef.current;
    const measure = measureRef.current;
    if (!root || !measure) return;
    const check = () => {
      const next = measure.offsetWidth > root.clientWidth + 0.5;
      if (next === collapsedRef.current) return;
      if (root.contains(document.activeElement)) refocus.current = true;
      collapsedRef.current = next;
      setCollapsed(next);
    };
    check();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(check);
    observer.observe(root);
    observer.observe(measure);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    const root = rootRef.current;
    const target = collapsed
      ? root?.querySelector<HTMLElement>("button")
      : (root?.querySelector<HTMLElement>('[role="radio"][data-state="checked"]') ??
        root?.querySelector<HTMLElement>('[role="radio"]:not([disabled])'));
    target?.focus();
  }, [collapsed]);

  const pick = (v: string) => {
    const o = options.find((x) => x.value === v);
    if (o && !o.disabled && o.value !== value) onChange(o.value);
  };

  return (
    <div ref={rootRef} className={cn("min-w-0 max-w-full", className)}>
      {/* The row at its natural width, unseen: what the check measures. */}
      <div aria-hidden className="invisible h-0 overflow-hidden">
        <span ref={measureRef} className={cn(rowClass, "w-max")}>
          {options.map((o) => (
            <span key={o.value} className={cn(itemPad, "font-medium")}>
              {o.label}
            </span>
          ))}
        </span>
      </div>

      {collapsed ? (
        <DropdownButton
          variant="quiet"
          options={options}
          value={value}
          onChange={onChange}
          label={label}
          menuTitle={menuTitle}
          align={align}
        />
      ) : (
        <RadioGroupPrimitive.Root
          value={value}
          onValueChange={pick}
          aria-label={label}
          className={cn(rowClass, "h-[26px]")}
        >
          {options.map((o) => (
            <RadioGroupPrimitive.Item
              key={o.value}
              value={o.value}
              disabled={o.disabled}
              title={o.disabled ? o.reason : undefined}
              className={cn(
                itemPad,
                "relative h-[22px] rounded-sm text-foreground-lighter transition-colors",
                "after:absolute after:inset-x-0.5 after:-bottom-0.5 after:h-0.5 after:rounded-full after:bg-transparent",
                "hover:text-foreground-light focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand",
                "data-[state=checked]:font-medium data-[state=checked]:text-foreground data-[state=checked]:after:bg-brand",
                "data-disabled:cursor-not-allowed data-disabled:text-foreground-muted data-disabled:hover:text-foreground-muted",
              )}
            >
              {/* A bold copy, unseen, keeps the width the same when the picked one turns bold. */}
              <span className="grid">
                <span className="col-start-1 row-start-1">{o.label}</span>
                <span aria-hidden className="invisible col-start-1 row-start-1 h-0 font-medium">
                  {o.label}
                </span>
              </span>
              {o.disabled && o.reason && <span className="sr-only">, {o.reason}</span>}
            </RadioGroupPrimitive.Item>
          ))}
        </RadioGroupPrimitive.Root>
      )}
    </div>
  );
}
