// "New version available. Reload": shown after a deploy, when the server runs
// another build than this page (lib/updates.ts, isNewVersion). A quiet note
// (plain small muted text, no box, border, background or icon) in a spot that
// is always empty, so it never moves a control and never covers content:
//
// - phones: the right end of the top bar (PhoneNav); the project's name
//   before it is cut short with "…" instead
// - desktop: fixed at the top right of the window, in the page's top padding
//   (pages start 40px or more down). Content scrolled under it shows through
//   a soft halo in the page's colour, so the line stays readable
// - SimpleShell: its top bar, before the theme button
//
// Its status region is always there, even empty, so screen readers announce
// the line when it appears (components/dashboard/Note.tsx).

import { isNewVersion } from "../../lib/updates.ts";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { Note, NoteAction } from "../dashboard/Note.tsx";

/** This page's own build (src/build.d.ts). */
const PAGE_BUILD = typeof __PRAGNATICS_BUILD__ === "string" ? __PRAGNATICS_BUILD__ : "dev";

/** Whether the server's build (from hooks/use-live-data.ts) is a new version. */
export const newVersionOut = (server: string | null | undefined) =>
  isNewVersion(server, PAGE_BUILD);

/** The halo for the desktop line, over content scrolling under it. */
export const HALO =
  "[text-shadow:0_0_2px_var(--color-background),0_0_4px_var(--color-background),0_0_8px_var(--color-background),0_0_12px_var(--color-background)]";

export function NewVersionLine({ show, className }: { show: boolean; className?: string }) {
  return (
    <div role="status" className={cn("shrink-0", className)}>
      {show && (
        <Note
          look="quiet"
          className="whitespace-nowrap"
          action={<NoteAction onClick={() => window.location.reload()}>Reload</NoteAction>}
        >
          New version available.
        </Note>
      )}
    </div>
  );
}
