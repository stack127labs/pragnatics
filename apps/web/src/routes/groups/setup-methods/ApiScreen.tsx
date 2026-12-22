// The API screen, with its code snippet in each language.

import { Link } from "@tanstack/react-router";
import { useState } from "react";
import {
  apiSnippet,
  listedBodies,
  receivedUnit,
  type SnippetLang,
} from "../../../lib/group-setup.ts";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "../../../ui/supabase/src/components/shadcn/ui/toggle-group.tsx";
import { CopyButton } from "../../account-parts.tsx";
import { CountedNumber, usePreviewSum } from "../setup-parts.tsx";
import { BackButton, CountError, Frame, Lead, MainButton, type MethodProps } from "./Frame.tsx";

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

const LANGS: { id: SnippetLang; label: string }[] = [
  { id: "curl", label: "curl" },
  { id: "javascript", label: "JavaScript" },
  { id: "python", label: "Python" },
];

export function ApiScreen({
  project,
  savedId,
  draft,
  name,
  onBack,
  onDone,
}: MethodProps & { onDone: () => void }) {
  const [lang, setLang] = useState<SnippetLang>("curl");
  // Counted again every 15 seconds while open, as a script may be sending.
  const state = usePreviewSum(project.id, savedId ? listedBodies(savedId, draft, "import") : [], {
    keep: true,
    every: 15_000,
    enabled: savedId !== null,
  });
  const code = savedId
    ? apiSnippet(lang, { origin: window.location.origin, projectId: project.id, groupId: savedId })
    : "";
  return (
    <Frame
      back={onBack}
      backLabel={name}
      title="API"
      lead={<Lead>Your script sends pages, and the group stays up to date by itself.</Lead>}
      number={
        <CountedNumber
          state={state}
          tone="total"
          unit={receivedUnit(state.counted?.pages)}
          aside={
            <>
              Updates as
              <br />
              your script sends
            </>
          }
        />
      }
      left={<BackButton onClick={onBack} />}
      right={<MainButton onClick={onDone}>{draft.api ? "Done" : "Add to group"}</MainButton>}
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <ToggleGroup
          type="single"
          variant="segmented"
          tone="outline"
          size="sm"
          allowDeselect={false}
          value={lang}
          onValueChange={(v: string) => v && setLang(v as SnippetLang)}
          aria-label="Language"
        >
          {LANGS.map((l) => (
            <ToggleGroupItem key={l.id} value={l.id} className="px-2.5 text-xs">
              {l.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        {savedId && <CopyButton text={code} label="Copy" />}
      </div>
      <pre className="max-h-56 overflow-auto rounded-md border border-default bg-surface-200 px-3 py-2.5 font-mono text-xs leading-relaxed text-foreground">
        {savedId ? code : "Saving the group…"}
      </pre>
      <p className="mt-2 text-xs leading-4 text-foreground-lighter">
        Need a key?{" "}
        <Link to="/account" className="underline hover:text-foreground">
          Make one in Account
        </Link>{" "}
        (write access). Sending a page twice is safe; pages leave only when you remove them.
      </p>
      {state.error && <CountError message={state.error} />}
    </Frame>
  );
}
