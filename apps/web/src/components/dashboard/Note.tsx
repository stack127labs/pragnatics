// Note: a line of text that explains the numbers around it.
//
// Two kinds:
//   info     grey with ⓘ: good to know ("Days in Asia/Kolkata.")
//   warning  amber with ⚠: numbers are missing or not exact ("Still copying
//            12–20 Nov…"); screen readers hear "Warning:" before it
// Three looks:
//   box      border, tinted background and icon, for page-level notes
//   plain    no box, small text with the icon, for inside cards
//   quiet    small muted text only: no box, no border, no background, no
//            icon (the Bing page's notes, at the owner's ask)
// An optional action at the end ("Details"): pass a NoteAction, or a Link
// with `noteActionClass`.
//
// Never a live region itself. A note that is there when the page or card
// loads is read in its place like any text; making every note role="status"
// would have screen readers announce it again each time the page re-renders
// or the range changes. Only a note that appears while the person is on the
// page, and that they need to hear about (a copy that just started), goes
// inside a role="status" element that is always there, even when empty:
// screen readers often miss a live region that arrives already filled.
// Never role="alert": none of these is urgent.

import { AlertTriangle, Info } from "lucide-react";
import type { ButtonHTMLAttributes, ReactNode } from "react";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";

export interface NoteProps {
  /** `info` (default): good to know. `warning`: numbers missing or not exact. */
  kind?: "info" | "warning";
  /** `box` (default): page-level. `plain`: inside a card. `quiet`: small muted text, no icon. */
  look?: "box" | "plain" | "quiet";
  children: ReactNode;
  /** At the end of the text: a NoteAction, or a link with `noteActionClass`. */
  action?: ReactNode;
  className?: string;
}

const looks = {
  box: {
    info: "rounded-md border bg-surface-75 px-3 py-2 text-sm text-foreground-light",
    warning:
      "rounded-md border border-warning-400 bg-warning-200 px-3 py-2 text-sm text-foreground",
  },
  plain: {
    info: "text-xs text-foreground-lighter",
    warning: "text-xs text-foreground-light",
  },
  quiet: {
    info: "text-xs leading-4 text-foreground-lighter",
    warning: "text-xs leading-4 text-foreground-light",
  },
} as const;

const iconColour = { info: "text-foreground-lighter", warning: "text-warning-600" } as const;

/** For a link at the end of a note, so it looks like NoteAction. */
export const noteActionClass =
  "whitespace-nowrap font-medium text-foreground underline decoration-foreground-muted underline-offset-2 transition-colors hover:decoration-foreground focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand";

/** A text button at the end of a note: "Details". */
export function NoteAction({ className, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" className={cn(noteActionClass, className)} {...props} />;
}

export function Note({ kind = "info", look = "box", children, action, className }: NoteProps) {
  const Icon = kind === "warning" ? AlertTriangle : Info;
  const box = look === "box";
  if (look === "quiet")
    return (
      <p className={cn("m-0 min-w-0", looks.quiet[kind], className)}>
        {kind === "warning" && <span className="sr-only">Warning: </span>}
        {children}
        {action && <> {action}</>}
      </p>
    );
  return (
    <div className={cn("flex items-start gap-2 leading-snug", looks[look][kind], className)}>
      <Icon
        aria-hidden
        className={cn("shrink-0", iconColour[kind], box ? "mt-0.5 size-4" : "mt-px size-3.5")}
      />
      <p className="m-0 min-w-0">
        {kind === "warning" && <span className="sr-only">Warning: </span>}
        {children}
        {action && <> {action}</>}
      </p>
    </div>
  );
}
