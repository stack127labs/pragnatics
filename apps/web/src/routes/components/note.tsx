// /components/note: both kinds and the three looks of Note, with sample text.

import { useState } from "react";
import { Note, NoteAction } from "../../components/dashboard/Note.tsx";
import { Example } from "./showcase.tsx";

/** Shows what a Details action would open, for the examples. */
function Details() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <NoteAction onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        {open ? "Hide details" : "Details"}
      </NoteAction>
      {open && (
        <span className="mt-1 block text-xs text-foreground-lighter">
          Copied up to 11 Nov · about 2 hours left. Settings → Connectors → Umami shows the copy.
        </span>
      )}
    </>
  );
}

/** A note that appears after a button, as a live one would when a copy starts. */
function LiveDemo() {
  const [shown, setShown] = useState(false);
  return (
    <div className="flex flex-col items-start gap-3">
      <button
        type="button"
        onClick={() => setShown((s) => !s)}
        className="h-[30px] rounded-md border border-control bg-surface-100 px-2.5 text-[13px] text-foreground hover:bg-surface-200 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-brand"
      >
        {shown ? "Hide the note" : "Start a copy"}
      </button>
      {/* The live region is always there, so screen readers announce what goes into it. */}
      <div role="status" className="w-full">
        {shown && (
          <Note kind="warning">
            Copying 12–20 Nov now. Those days look low until it's done; that isn't low traffic.
          </Note>
        )}
      </div>
    </div>
  );
}

export function NoteExamples() {
  return (
    <>
      <Example
        title="Warning box with an action"
        note='kind="warning" look="box": page-level, numbers missing or not exact.'
      >
        <Note kind="warning" action={<Details />}>
          Still copying 12–20 Nov from Umami. Those days look low; that isn't low traffic.
        </Note>
      </Example>
      <Example title="Info box" note='kind="info" look="box": good to know. No action.'>
        <Note>Days in Asia/Kolkata. Both days are included.</Note>
      </Example>
      <Example
        title="Plain, inside a card"
        note='look="plain": no box, small text, for notes inside cards. Info and warning.'
      >
        <div className="flex max-w-md flex-col gap-3 rounded-lg border bg-surface-100 p-3">
          <h4 className="text-sm text-foreground">Traffic by hour</h4>
          <div className="flex h-20 items-center justify-center rounded-md border border-dashed border-border-muted text-xs text-foreground-lighter">
            Grid
          </div>
          <Note look="plain">Pick 90 days or less to see traffic by hour.</Note>
          <Note look="plain" kind="warning" action={<NoteAction>Details</NoteAction>}>
            12–20 Nov are still copying, so their hours are low.
          </Note>
        </div>
      </Example>
      <Example
        title="Quiet"
        note='look="quiet": small muted text only, no box, no border, no background, no icon. The Bing page uses it for every note (the owner asked for it there).'
      >
        <div className="flex max-w-xl flex-col gap-1.5">
          <Note look="quiet">
            Bing's top 100 pages each week, for the 4 full weeks inside the range: 30 Oct – 26 Nov
            2026.
          </Note>
          <Note look="quiet">Days are UTC days, as Bing gives them.</Note>
          <Note look="quiet" kind="warning">
            Pick a From and a To day.
          </Note>
        </div>
      </Example>
      <Example
        title="Long text on a phone"
        note="The text wraps beside the icon; the action stays at the end of the text."
      >
        <div className="flex flex-col gap-3">
          <Note kind="warning" action={<NoteAction>Details</NoteAction>}>
            Visitors on totals days are a range, not one number: Umami counts each day's visitors on
            their own, so the same person on two days is counted twice and the total can't be added
            up exactly.
          </Note>
          <Note>
            Search Console's numbers for the last 2 to 3 days are still being processed by Google
            and can still go up.
          </Note>
        </div>
      </Example>
      <Example
        title="A note that appears while the page is open"
        note='The only case for a live region: an empty role="status" is always there and the note goes into it, so screen readers announce it once.'
      >
        <LiveDemo />
      </Example>
    </>
  );
}
