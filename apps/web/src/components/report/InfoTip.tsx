// The quiet way a card says why: a small ⓘ after a label or a number, its
// words in a tooltip. Cards and tiles show only the label, the source, the
// number and the change; a reason ("≥" is a lowest count, "—" has no
// number, the days a number covers) lives here instead of a line under the
// number (docs/brand-and-design.md, "Cards").
//
// It opens on hover, on keyboard focus (it is a button in the tab order) and
// on a tap, so phones reach it too; Escape or a second tap closes it. Screen
// readers hear the words as the button's description.

import { Info } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../../ui/supabase/src/components/shadcn/ui/tooltip.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";

/** The tooltip's box: a short paragraph, never wider than a phone's card. */
export const tipClass = "max-w-[18rem] text-pretty leading-snug text-foreground-light";

export function InfoTip({
  children,
  label = "Why?",
  tone = "default",
  className,
}: {
  /** The words: one or two short sentences. Nothing (no mark) when empty. */
  children: ReactNode;
  /** The button's name for screen readers: "About revenue". */
  label?: string;
  /** "warning" tints the ⓘ amber when the tip flags incomplete or partial numbers. */
  tone?: "default" | "warning";
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  // Open before this tap: Radix closes on pointerdown, so the click must
  // toggle from the state the tap started with, or a second tap reopens it.
  const openAtTap = useRef(false);
  const id = useId();
  if (children === null || children === undefined || children === false || children === "")
    return null;
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          aria-describedby={id}
          // A tap opens it (touch has no hover); Radix would close it on click.
          onPointerDown={() => {
            openAtTap.current = open;
          }}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            // A keyboard click (Enter/Space) has no pointerdown: toggle from now.
            const was = e.detail === 0 ? open : openAtTap.current;
            setOpen(!was);
          }}
          className={cn(
            "-m-1 inline-grid size-[22px] shrink-0 place-items-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-brand",
            tone === "warning"
              ? "text-warning-600 hover:text-warning-600 data-[state=delayed-open]:text-warning-600 data-[state=instant-open]:text-warning-600"
              : "text-foreground-muted hover:text-foreground-light data-[state=delayed-open]:text-foreground-light data-[state=instant-open]:text-foreground-light",
            className,
          )}
        >
          <Info aria-hidden className="size-3" strokeWidth={2.25} />
        </button>
      </TooltipTrigger>
      {/* Always in the page for screen readers (the button's description). */}
      <span id={id} className="sr-only">
        {children}
      </span>
      <TooltipContent side="top" align="start" collisionPadding={12} className={tipClass}>
        {children}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The same tooltip inside something already clickable (a Quick glance tile,
 * a group's card link), where a button can't go: the trigger is the words
 * or the ⓘ itself (hover), and `focused` opens it while the clickable thing
 * around it has keyboard focus. The parent gives screen readers the words
 * (aria-describedby); this adds nothing for them.
 */
export function HoverTip({
  tip,
  focused = false,
  children,
  className,
}: {
  tip: string | null | undefined;
  /** The clickable thing around it has keyboard focus. */
  focused?: boolean;
  /** The trigger. Without it, a small ⓘ. */
  children?: ReactNode;
  className?: string;
}) {
  const [hover, setHover] = useState(false);
  // Escape closes it even while the tile keeps keyboard focus, until the
  // next focus or hover.
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => {
    if (!focused) setDismissed(false);
  }, [focused]);
  if (!tip) return <>{children}</>;
  return (
    <Tooltip
      open={hover || (focused && !dismissed)}
      onOpenChange={(o) => {
        setHover(o);
        setDismissed(!o);
      }}
    >
      <TooltipTrigger asChild>
        <span aria-hidden={children ? undefined : true} className={cn("cursor-help", className)}>
          {children ?? <Info className="inline size-3 text-foreground-muted" strokeWidth={2.25} />}
        </span>
      </TooltipTrigger>
      <TooltipContent side="top" align="start" collisionPadding={12} className={tipClass}>
        {tip}
      </TooltipContent>
    </Tooltip>
  );
}

/** Whether an element has keyboard focus (not a click's focus). */
export const keyboardFocus = (el: Element) => {
  try {
    return el.matches(":focus-visible");
  } catch {
    return false;
  }
};

/**
 * A number as cards write it. "≥" (a lowest count) is read as "at least" by
 * screen readers; the rest is the text as given.
 */
export function NumberText({ text }: { text: string }) {
  if (!text.startsWith("≥")) return <>{text}</>;
  return (
    <>
      <span aria-hidden>≥</span>
      <span className="sr-only">at least </span>
      {text.slice(1)}
    </>
  );
}
