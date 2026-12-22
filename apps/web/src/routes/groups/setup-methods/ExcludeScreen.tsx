// Leaving out pages: the exclude rule list shared by Path rule and Sitemap, and the Leave out pages screen.

import { useState } from "react";
import type { Project } from "../../../lib/api.ts";
import { type methodBodies, totalBodies } from "../../../lib/group-setup.ts";
import { type GroupRule, sameRule } from "../../../lib/page-groups.ts";
import { Chip, CountedNumber, OutCount, RuleInput, usePreviewSum } from "../setup-parts.tsx";
import { BackButton, CountError, Frame, Lead, MainButton, type MethodProps } from "./Frame.tsx";

// ---------------------------------------------------------------------------
// Leave out some pages (shared by Path rule, Sitemap and Leave out)
// ---------------------------------------------------------------------------

/** The exclude rules being edited, each with what it leaves out of `rules`' pages. */
export function ExcludeList({
  project,
  excludes,
  onChange,
  bodiesFor,
}: {
  project: Project;
  excludes: GroupRule[];
  onChange: (rules: GroupRule[]) => void;
  /** The previews one exclude rule's "−N" comes from. */
  bodiesFor: (rule: GroupRule) => ReturnType<typeof methodBodies>;
}) {
  return (
    <>
      <RuleInput
        kinds="exclude"
        label="Leave out pages"
        rules={excludes}
        onAdd={(r) => onChange([...excludes, r])}
        hint="Left-out pages stay out of the whole group, even when listed."
      />
      {excludes.length > 0 && (
        <ul aria-label="Pages left out" className="mt-2 flex flex-col gap-1.5">
          {excludes.map((r) => (
            <ExcludeChip
              key={`${r.kind} ${r.value}`}
              project={project}
              rule={r}
              bodies={bodiesFor(r)}
              onRemove={() => onChange(excludes.filter((x) => !sameRule(x, r)))}
            />
          ))}
        </ul>
      )}
    </>
  );
}

function ExcludeChip({
  project,
  rule,
  bodies,
  onRemove,
}: {
  project: Project;
  rule: GroupRule;
  bodies: ReturnType<typeof methodBodies>;
  onRemove: () => void;
}) {
  const state = usePreviewSum(project.id, bodies, { keep: true });
  return <Chip rule={rule} onRemove={onRemove} after={<OutCount state={state} />} />;
}

// ---------------------------------------------------------------------------
// Leave out pages (a "Leaves out" row's Edit)
// ---------------------------------------------------------------------------

export function ExcludeScreen({
  project,
  savedId,
  draft,
  name,
  onBack,
  onDone,
}: MethodProps & { onDone: (excludes: GroupRule[]) => void }) {
  const [excludes, setExcludes] = useState(draft.excludes);
  const state = usePreviewSum(project.id, totalBodies(savedId, { ...draft, excludes }), {
    keep: true,
  });
  return (
    <Frame
      back={onBack}
      backLabel={name}
      title="Leave out pages"
      lead={
        <Lead>
          Pages that match stay out of the group, even when listed or taken by another way.
        </Lead>
      }
      number={<CountedNumber state={state} tone="out" field="excluded" />}
      left={<BackButton onClick={onBack} />}
      right={<MainButton onClick={() => onDone(excludes)}>Done</MainButton>}
    >
      <ExcludeList
        project={project}
        excludes={excludes}
        onChange={setExcludes}
        bodiesFor={(r) => totalBodies(savedId, { ...draft, excludes: [r] })}
      />
      {state.error && <CountError message={state.error} />}
    </Frame>
  );
}
