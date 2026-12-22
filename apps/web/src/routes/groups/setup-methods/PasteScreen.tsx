// The Paste a list screen, with the lines that aren't pages and the note for very long lists (both also used by Upload a file).

import { useId, useMemo, useState } from "react";
import { Note } from "../../../components/dashboard/Note.tsx";
import { useSettled } from "../../../hooks/use-settled.ts";
import {
  lineNumbers,
  MAX_PAGES,
  methodBodies,
  type PageLines,
  pagesText,
  readPageLines,
} from "../../../lib/group-setup.ts";
import { count } from "../../../lib/page-groups.ts";
import { Textarea } from "../../../ui/supabase/src/components/shadcn/ui/textarea.tsx";
import { cn } from "../../../ui/supabase/src/lib/utils/cn.ts";
import { CountedNumber, fieldText, usePreviewSum } from "../setup-parts.tsx";
import {
  BackButton,
  CountError,
  Frame,
  idle,
  Lead,
  MainButton,
  type MethodProps,
} from "./Frame.tsx";

// ---------------------------------------------------------------------------
// Paste a list and Upload a file
// ---------------------------------------------------------------------------

/** The lines that aren't pages, in red with their line numbers. */
export function BadLines({ read }: { read: PageLines }) {
  const bad = read.invalid;
  if (!bad.length) return null;
  return (
    <div className="mt-2 flex flex-col gap-1">
      <p className="text-xs leading-4 text-foreground-lighter">
        <span className="text-destructive">
          {count(bad.length)} {bad.length === 1 ? "line isn't a page" : "lines aren't pages"}
        </span>{" "}
        ({lineNumbers(bad)}) and {bad.length === 1 ? "is" : "are"} skipped.
      </p>
      <ul aria-label="Lines that aren't pages" className="flex flex-col gap-0.5">
        {bad.slice(0, 5).map((b) => (
          <li key={b.line} className="flex min-w-0 gap-2 text-xs leading-4">
            <span className="w-14 shrink-0 text-right tabular text-foreground-lighter">
              line {count(b.line)}
            </span>
            <span title={b.text} className="min-w-0 truncate font-mono text-destructive">
              {b.text}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Over 10,000 pages: counted in parts. */
export function ManyNote({ n }: { n: number }) {
  if (n <= MAX_PAGES) return null;
  return (
    <Note look="quiet" className="mt-2">
      Sent in {count(Math.ceil(n / MAX_PAGES))} parts of up to {count(MAX_PAGES)} pages.
    </Note>
  );
}

export function PasteScreen({
  project,
  savedId,
  draft,
  name,
  onBack,
  start,
  onDone,
}: MethodProps & {
  /** Edit: the new pages already in the draft, to change. */
  start: string[] | null;
  onDone: (pages: string[]) => void;
}) {
  const id = useId();
  const [text, setText] = useState(start ? start.join("\n") : "");
  const settled = useSettled(text, 400);
  const read = useMemo(() => readPageLines(settled), [settled]);
  const now = useMemo(() => readPageLines(text), [text]);
  const state = usePreviewSum(
    project.id,
    methodBodies(savedId, { pages: read.pages }, draft.excludes),
    { keep: true },
  );
  return (
    <Frame
      back={onBack}
      backLabel={name}
      title="Paste a list"
      lead={<Lead>URLs or paths, one per line. From a spreadsheet, paste the column.</Lead>}
      number={<CountedNumber state={read.pages.length ? state : idle} tone="add" />}
      left={<BackButton onClick={onBack} />}
      right={
        <MainButton disabled={!now.pages.length && !start} onClick={() => onDone(now.pages)}>
          {start ? "Done" : "Add to group"}
        </MainButton>
      }
    >
      <Textarea
        id={`${id}-paste`}
        aria-label="Pages, one per line"
        placeholder={"/blog/first-post\nhttps://example.com/docs/setup"}
        rows={8}
        spellCheck={false}
        autoFocus
        value={text}
        onChange={(e) => setText(e.target.value)}
        className={cn(fieldText, "h-48 resize-none font-mono md:text-xs")}
      />
      <p className="mt-1.5 min-h-4 text-xs leading-4 tabular text-foreground-lighter">
        {now.lines
          ? `${pagesText(now.pages.length)} in ${count(now.lines)} ${now.lines === 1 ? "line" : "lines"}`
          : "Repeats and blank lines are skipped."}
      </p>
      <BadLines read={now} />
      <ManyNote n={now.pages.length} />
      {state.error && read.pages.length > 0 && <CountError message={state.error} />}
    </Frame>
  );
}
