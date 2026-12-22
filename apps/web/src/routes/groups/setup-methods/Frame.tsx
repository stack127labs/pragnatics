// The frame every method screen shares: the pop-up's layout, the lead line, the footer buttons, what each screen gets from home, and the note when pages can't be counted.

import { ArrowLeft } from "lucide-react";
import type { ReactNode } from "react";
import { Note } from "../../../components/dashboard/Note.tsx";
import type { Project } from "../../../lib/api.ts";
import type { GroupDraft } from "../../../lib/group-setup.ts";
import { Button } from "../../../ui/supabase/src/components/Button/Button.tsx";
import {
  DialogDescription,
  DialogTitle,
} from "../../../ui/supabase/src/components/shadcn/ui/dialog.tsx";

// ---------------------------------------------------------------------------
// The frame every screen shares
// ---------------------------------------------------------------------------

/**
 * The footer's buttons: one fixed width each, so they sit in the same place on
 * every screen; narrower on phones, so Delete, Cancel and Save fit in 320px.
 */
export const FOOT_BUTTON = "h-10 w-28 shrink-0 justify-center sm:h-[34px] sm:w-32";
export const FOOT_SMALL = "h-10 w-20 shrink-0 justify-center sm:h-[34px] sm:w-24";

/**
 * The pop-up's layout: header (back link and title), a fixed-height lead (the
 * name field on home, a line on what the method does elsewhere), the number
 * block, the screen's controls (they scroll), and the footer. Header, lead
 * and number block have fixed heights, so the number is in the same place on
 * every screen.
 */
export function Frame({
  back,
  backLabel,
  title,
  headerRight,
  lead,
  number,
  left,
  right,
  status,
  children,
}: {
  /** Home: none. A method screen: back to home. */
  back?: () => void;
  backLabel?: string;
  title: string;
  /** Optional action on the header's right (e.g. Reload on Sitemap). */
  headerRight?: ReactNode;
  /** The name field, or a line on what the method does (62px tall). */
  lead: ReactNode;
  number: ReactNode;
  /** Footer, left: Back or Delete group. */
  left?: ReactNode;
  /** Footer, right: Cancel and the main button. */
  right: ReactNode;
  /** Footer, between: a quiet line (what a save is doing). */
  status?: ReactNode;
  children: ReactNode;
}) {
  return (
    <>
      <div className="flex h-[68px] shrink-0 items-center justify-between gap-3 border-b border-default px-4 md:px-5">
        <div className="min-w-0 flex-1">
          <div className="h-5">
            {back && (
              <button
                type="button"
                onClick={back}
                className="inline-flex max-w-full items-center gap-1 rounded-sm text-xs text-foreground-lighter hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted"
              >
                <ArrowLeft size={12} aria-hidden />
                <span className="truncate">{backLabel}</span>
              </button>
            )}
          </div>
          <DialogTitle className="truncate text-base">{title}</DialogTitle>
        </div>
        {headerRight && <div className="shrink-0">{headerRight}</div>}
      </div>
      <div className="shrink-0 px-4 pt-4 md:px-5">
        <div className="h-[66px]">{lead}</div>
        {number}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-4 pb-6 md:px-5">
        {children}
      </div>
      <div className="flex shrink-0 items-center gap-2 border-t border-default px-4 py-3 pb-[calc(0.75rem+var(--safe-bottom))] sm:pb-3 md:px-5">
        <div className="flex shrink-0 items-center">{left}</div>
        <div className="min-w-0 flex-1 truncate text-right text-xs text-foreground-lighter">
          {status}
        </div>
        {right}
      </div>
    </>
  );
}

/** A method screen's lead: what it does, quiet, in the 62px slot. */
export function Lead({ children }: { children: ReactNode }) {
  return (
    <DialogDescription className="line-clamp-3 text-sm leading-5 text-foreground-light">
      {children}
    </DialogDescription>
  );
}

export function BackButton({ onClick }: { onClick: () => void }) {
  return (
    <Button type="button" variant="default" className={FOOT_SMALL} onClick={onClick}>
      Back
    </Button>
  );
}

export function MainButton({
  children,
  disabled,
  onClick,
}: {
  children: ReactNode;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="primary"
      className={FOOT_BUTTON}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

/** What every method screen gets from home. */
export interface MethodProps {
  project: Project;
  /** The saved group's ID, when there is one. */
  savedId: string | null;
  draft: GroupDraft;
  /** The group's name for the back link. */
  name: string;
  onBack: () => void;
}

/** Nothing to count yet. */
export const idle = {
  counted: { pages: 0, pageviews: 0, excluded: 0, notes: [], reading: null },
  loading: false,
  error: null,
};

export function CountError({ message }: { message: string }) {
  return (
    <Note look="quiet" className="mt-3">
      Couldn't count the pages: {message}
    </Note>
  );
}
