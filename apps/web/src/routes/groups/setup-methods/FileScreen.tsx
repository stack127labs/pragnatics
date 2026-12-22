// The Upload a file screen.

import { FileUp } from "lucide-react";
import { type ChangeEvent, useRef, useState } from "react";
import {
  isTableFile,
  methodBodies,
  type PageLines,
  pagesText,
  readPageLines,
} from "../../../lib/group-setup.ts";
import { count } from "../../../lib/page-groups.ts";
import { CountedNumber, usePreviewSum } from "../setup-parts.tsx";
import {
  BackButton,
  CountError,
  Frame,
  idle,
  Lead,
  MainButton,
  type MethodProps,
} from "./Frame.tsx";
import { BadLines, ManyNote } from "./PasteScreen.tsx";

export function FileScreen({
  project,
  savedId,
  draft,
  name,
  onBack,
  onDone,
}: MethodProps & { onDone: (pages: string[]) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<{ name: string; read: PageLines } | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const state = usePreviewSum(
    project.id,
    methodBodies(savedId, { pages: file?.read.pages ?? [] }, draft.excludes),
    { keep: true },
  );

  const choose = async (event: ChangeEvent<HTMLInputElement>) => {
    const f = event.target.files?.[0];
    event.target.value = "";
    if (!f) return;
    setReadError(null);
    if (f.size > 20 * 1024 * 1024) {
      setFile(null);
      return setReadError("That file is over 20 MB. Split it into smaller files.");
    }
    try {
      setFile({
        name: f.name,
        read: readPageLines(await f.text(), { columns: isTableFile(f.name) }),
      });
    } catch {
      setFile(null);
      setReadError("Could not read that file.");
    }
  };

  return (
    <Frame
      back={onBack}
      backLabel={name}
      title="Upload a file"
      lead={<Lead>A CSV or TXT file: one URL or path per line, or URLs in the first column.</Lead>}
      number={<CountedNumber state={file?.read.pages.length ? state : idle} tone="add" />}
      left={<BackButton onClick={onBack} />}
      right={
        <MainButton
          disabled={!file?.read.pages.length}
          onClick={() => file && onDone(file.read.pages)}
        >
          Add to group
        </MainButton>
      }
    >
      <input
        ref={input}
        type="file"
        accept=".txt,.csv,.tsv,text/plain,text/csv"
        className="sr-only"
        tabIndex={-1}
        aria-hidden
        onChange={(e) => void choose(e)}
      />
      <button
        type="button"
        onClick={() => input.current?.click()}
        className="flex h-24 w-full flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-strong px-4 text-center text-sm text-foreground-light hover:bg-surface-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted"
      >
        {file ? (
          <>
            <span className="max-w-full truncate text-foreground" title={file.name}>
              {file.name} · {count(file.read.lines)} {file.read.lines === 1 ? "line" : "lines"}
            </span>
            <span className="text-xs text-foreground-lighter underline">Choose another file</span>
          </>
        ) : (
          <>
            <FileUp size={16} aria-hidden className="text-foreground-lighter" />
            <span>Choose a CSV or TXT file</span>
          </>
        )}
      </button>
      <p className="mt-1.5 min-h-4 text-xs leading-4 text-foreground-lighter" role="status">
        {readError ? (
          <span className="text-destructive">{readError}</span>
        ) : file ? (
          [pagesText(file.read.pages.length), file.read.header ? "header row skipped" : null]
            .filter(Boolean)
            .join(" · ")
        ) : (
          "Read in your browser; only the pages are sent."
        )}
      </p>
      {file && <BadLines read={file.read} />}
      {file && <ManyNote n={file.read.pages.length} />}
      {state.error && file && <CountError message={state.error} />}
    </Frame>
  );
}
