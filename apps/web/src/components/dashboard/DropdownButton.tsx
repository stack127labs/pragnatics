// Dropdown button: picks one value from a list. A menu (Supabase's
// DropdownMenu, a Radix radio group: arrow keys, Enter, Escape, typeahead;
// screen readers hear "menuitemradio, checked") with a brand tick on the
// current value and an optional title at the top.
//
// Two looks of one component:
//   field  a bordered button with the label inside, "Compare: Previous period ▾",
//          for toolbars and the row under a page's header
//   quiet  no border until hover or focus, smaller, "By day ▾", for inside
//          cards (a chart's step, a list's sort); the label is for screen
//          readers only
//
// An option can be disabled with a reason; the reason shows as a small line
// under it in the menu (a disabled menu item gets no pointer events, so a
// tooltip would never show), and screen readers read it with the option.

import { Check, ChevronDown } from "lucide-react";
import { DropdownMenu as DropdownMenuPrimitive } from "radix-ui";
import { useEffect, useState } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuTrigger,
} from "../../ui/supabase/src/components/shadcn/ui/dropdown-menu.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";

export interface ChoiceOption<T extends string = string> {
  value: T;
  /** What the option says: "Previous period", "By day". */
  label: string;
  /** Can't be picked now. */
  disabled?: boolean;
  /** Why it can't: "Pick 90 days or less". Shown with a disabled option. */
  reason?: string;
}

export interface DropdownButtonProps<T extends string = string> {
  options: ChoiceOption<T>[];
  /** The current value. An unknown value shows the label alone with no tick. */
  value: T;
  onChange: (value: T) => void;
  /** What is picked: "Compare", "Chart step". Shown in the field look, read by screen readers in both. */
  label: string;
  /** `field` (default): bordered, label inside. `quiet`: no border until hover, for inside cards. */
  variant?: "field" | "quiet";
  /** A small title at the top of the menu: "Compare with". */
  menuTitle?: string;
  /** Which edge of the button the menu lines up with. Default `start`. */
  align?: "start" | "end";
  disabled?: boolean;
  /** With `disabled`: why, in its title and for screen readers. It stays focusable. */
  reason?: string;
  className?: string;
}

const triggerBase =
  "inline-flex min-w-0 max-w-full shrink-0 items-center whitespace-nowrap rounded-md transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-brand disabled:cursor-not-allowed disabled:opacity-50";

const triggerLook = {
  field:
    "h-[30px] gap-1.5 border border-control bg-surface-100 px-2.5 text-[13px] text-foreground hover:border-control-hover hover:bg-surface-200 data-[state=open]:bg-surface-200",
  quiet:
    "h-[26px] gap-1 px-1.5 text-xs text-foreground-light hover:bg-surface-200 hover:text-foreground focus-visible:text-foreground data-[state=open]:bg-surface-200 data-[state=open]:text-foreground",
} as const;

export function DropdownButton<T extends string>({
  options,
  value,
  onChange,
  label,
  variant = "field",
  menuTitle,
  align = "start",
  disabled,
  reason,
  className,
}: DropdownButtonProps<T>) {
  const offWithReason = !!(disabled && reason);
  // Always controlled (never switching between controlled and not, which
  // React warns about): off with a reason, the menu stays shut.
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (offWithReason) setOpen(false);
  }, [offWithReason]);
  const current = options.find((o) => o.value === value);
  const shown = current?.label ?? "";
  const pick = (v: string) => {
    const o = options.find((x) => x.value === v);
    if (o && !o.disabled && o.value !== value) onChange(o.value);
  };

  return (
    // Off with a reason: the button stays focusable and hoverable (its title
    // says why), and the menu never opens.
    <DropdownMenu open={open && !offWithReason} onOpenChange={(o) => setOpen(o && !offWithReason)}>
      <DropdownMenuTrigger asChild disabled={disabled && !offWithReason}>
        <button
          type="button"
          aria-disabled={offWithReason || undefined}
          aria-label={
            disabled && reason ? `${label}: ${reason}` : shown ? `${label}: ${shown}` : label
          }
          title={
            disabled && reason
              ? reason
              : variant === "field"
                ? `${label}: ${shown}`
                : shown || label
          }
          className={cn(
            triggerBase,
            triggerLook[variant],
            offWithReason && "cursor-not-allowed opacity-50 hover:bg-surface-100",
            className,
          )}
        >
          {variant === "field" && <span className="shrink-0 text-foreground-light">{label}:</span>}
          <span className="min-w-0 truncate">
            {variant === "field" ? shown || "—" : shown || label}
          </span>
          <ChevronDown
            aria-hidden
            className={cn(
              "shrink-0 text-foreground-lighter",
              variant === "field" ? "size-3.5" : "size-3",
            )}
          />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} className="w-auto min-w-40 max-w-72">
        {menuTitle && <DropdownMenuLabel>{menuTitle}</DropdownMenuLabel>}
        <DropdownMenuRadioGroup value={value} onValueChange={pick}>
          {options.map((o) => (
            <DropdownMenuPrimitive.RadioItem
              key={o.value}
              value={o.value}
              disabled={o.disabled}
              className="relative flex cursor-default select-none flex-col items-start rounded-item py-1.5 pl-8 pr-2 text-xs text-foreground outline-hidden transition-colors focus:bg-overlay-hover data-[state=checked]:bg-overlay-hover/60 data-disabled:pointer-events-none data-disabled:text-foreground-muted"
            >
              <span className="absolute left-2 top-1.5 flex size-3.5 items-center justify-center">
                <DropdownMenuPrimitive.ItemIndicator>
                  <Check aria-hidden className="size-3.5 text-brand" />
                </DropdownMenuPrimitive.ItemIndicator>
              </span>
              <span className="leading-[1.15rem]">{o.label}</span>
              {o.disabled && o.reason && (
                <span className="text-[11px] leading-snug text-foreground-lighter">{o.reason}</span>
              )}
            </DropdownMenuPrimitive.RadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
