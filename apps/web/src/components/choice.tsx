// A radio group for choice cards, used by every screen that picks one of a few
// cards (project type, role, projects, access, connector, site or property,
// Umami sign-in). It behaves like native radio buttons: the arrow keys move to
// the next or previous card AND select it (Home and End: the first and last),
// Tab enters and leaves the group on the selected card, Space selects, and
// disabled cards are skipped. Radix's radio group selects on arrow keys only
// while the key is still held when its timer moves the focus, so a quick press
// only moved the focus.

import { Check } from "lucide-react";
import {
  type ComponentProps,
  createContext,
  type KeyboardEvent,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useRef,
} from "react";
import { cn } from "../ui/supabase/src/lib/utils/cn.ts";

const GroupContext = createContext<{
  value: string | undefined;
  select: (v: string) => void;
  disabled?: boolean;
}>({ value: undefined, select: () => {} });
const ItemContext = createContext(false);

const STEP: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

const radios = (group: HTMLElement) =>
  [...group.querySelectorAll<HTMLButtonElement>('[role="radio"]')].filter(
    (b) => b.closest('[role="radiogroup"]') === group,
  );

export function ChoiceGroup({
  value,
  onValueChange,
  disabled,
  className,
  children,
  "aria-label": ariaLabel,
}: {
  value: string | undefined;
  onValueChange: (value: string) => void;
  /** Every card disabled (a fieldset's disabled does the same). */
  disabled?: boolean;
  className?: string;
  children: ReactNode;
  "aria-label": string;
}) {
  const ref = useRef<HTMLDivElement>(null);

  // One tab stop: the selected card, or the first enabled one when none is.
  // Runs after every render, so it follows the value and disabled cards.
  useLayoutEffect(() => {
    const group = ref.current;
    if (!group) return;
    const all = radios(group);
    const enabled = all.filter((b) => !b.matches(":disabled"));
    const stop = enabled.find((b) => b.getAttribute("aria-checked") === "true") ?? enabled[0];
    for (const b of all) b.tabIndex = b === stop ? 0 : -1;
  });

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const group = ref.current;
    const target = event.target as HTMLElement;
    if (!group || target.getAttribute("role") !== "radio") return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const items = radios(group).filter((b) => !b.matches(":disabled"));
    const at = items.indexOf(target as HTMLButtonElement);
    if (!items.length || at < 0) return;
    let next: HTMLButtonElement | undefined;
    if (event.key === "Home") next = items[0];
    else if (event.key === "End") next = items[items.length - 1];
    else if (STEP[event.key]) next = items[(at + STEP[event.key] + items.length) % items.length];
    if (!next) return;
    event.preventDefault();
    next.focus();
    const v = next.dataset.value;
    if (v !== undefined && v !== value) onValueChange(v);
  };

  return (
    <GroupContext.Provider
      value={{ value, disabled, select: (v) => v !== value && onValueChange(v) }}
    >
      <div
        ref={ref}
        role="radiogroup"
        aria-label={ariaLabel}
        onKeyDown={onKeyDown}
        className={className}
      >
        {children}
      </div>
    </GroupContext.Provider>
  );
}

/** One card in a ChoiceGroup: a button with role radio. Style the selected card with data-[state=checked]. */
export function ChoiceItem({
  value,
  className,
  children,
  ...props
}: { value: string } & Omit<ComponentProps<"button">, "value" | "type" | "role">) {
  const group = useContext(GroupContext);
  const checked = group.value === value;
  return (
    <ItemContext.Provider value={checked}>
      {/* biome-ignore lint/a11y/useSemanticElements: a card holds more than a native radio can be styled to show; it acts like one (see the top of the file). */}
      <button
        {...props}
        type="button"
        role="radio"
        aria-checked={checked}
        data-state={checked ? "checked" : "unchecked"}
        data-value={value}
        disabled={props.disabled || group.disabled}
        className={className}
        onClick={(event) => {
          props.onClick?.(event);
          group.select(value);
        }}
        onKeyDown={(event) => {
          props.onKeyDown?.(event);
          // Like a native radio: Enter does not select.
          if (event.key === "Enter") event.preventDefault();
        }}
      >
        {children}
      </button>
    </ItemContext.Provider>
  );
}

/** Shown only inside the selected card. */
export function ChoiceIndicator({
  className,
  children,
}: {
  className?: string;
  children?: ReactNode;
}) {
  const checked = useContext(ItemContext);
  if (!checked) return null;
  return <span className={className}>{children}</span>;
}

/** The brand tick in a card's top right corner. */
export function CardCheck() {
  return (
    <ChoiceIndicator className="absolute top-3 right-3 flex size-4 items-center justify-center rounded-full bg-brand text-background">
      <Check size={11} strokeWidth={3} />
    </ChoiceIndicator>
  );
}

export const choiceCard = cn(
  "group relative rounded-md border border-strong bg-surface-200 text-left shadow-xs",
  "transition-colors hover:border-control-hover hover:bg-surface-300",
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-control",
  "data-[state=checked]:border-brand-500 data-[state=checked]:bg-selection",
);

/** A small card with a title and one line (role, projects, access, Umami sign-in). */
export function OptionCard({
  value,
  label,
  line,
  disabled,
}: {
  value: string;
  label: string;
  line: string;
  disabled?: boolean;
}) {
  return (
    <ChoiceItem
      value={value}
      disabled={disabled}
      className={cn(
        choiceCard,
        "flex flex-col items-start gap-0.5 p-3 pr-8",
        "disabled:cursor-not-allowed disabled:opacity-50",
      )}
    >
      <span className="text-sm text-foreground">{label}</span>
      <span className="text-xs leading-snug text-foreground-lighter">{line}</span>
      <CardCheck />
    </ChoiceItem>
  );
}
