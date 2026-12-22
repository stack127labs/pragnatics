// The Path rule screen.

import { useMemo, useState } from "react";
import { useSettled } from "../../../hooks/use-settled.ts";
import { methodBodies } from "../../../lib/group-setup.ts";
import { count, type GroupRule, sameRule } from "../../../lib/page-groups.ts";
import { Chip, CountedNumber, Fold, RuleInput, usePreviewSum } from "../setup-parts.tsx";
import { ExcludeList } from "./ExcludeScreen.tsx";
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
// Path rule
// ---------------------------------------------------------------------------

export function PathScreen({
  project,
  savedId,
  draft,
  name,
  onBack,
  editing,
  onDone,
}: MethodProps & {
  /** The rule its row's Edit opened it with. */
  editing: GroupRule | null;
  onDone: (rules: GroupRule[], excludes: GroupRule[]) => void;
}) {
  const [chips, setChips] = useState<GroupRule[]>(editing ? [editing] : []);
  const [typing, setTyping] = useState<GroupRule | null>(null);
  const [excludes, setExcludes] = useState(draft.excludes);
  const [fold, setFold] = useState(false);
  // The rule being typed counts too, a moment after typing stops.
  const typedKey = useSettled(typing ? JSON.stringify(typing) : "", 400);
  const typed = useMemo(() => (typedKey ? (JSON.parse(typedKey) as GroupRule) : null), [typedKey]);
  const rules = typed && !chips.some((c) => sameRule(c, typed)) ? [...chips, typed] : chips;
  const state = usePreviewSum(project.id, methodBodies(savedId, { rules }, excludes), {
    keep: true,
  });
  const takes = typing && !chips.some((c) => sameRule(c, typing)) ? [...chips, typing] : chips;
  const changedExcludes = JSON.stringify(excludes) !== JSON.stringify(draft.excludes);

  return (
    <Frame
      back={onBack}
      backLabel={name}
      title="Path rule"
      lead={
        <Lead>
          Pages whose path starts with, ends with or contains your text. Any rule matches.
        </Lead>
      }
      number={<CountedNumber state={rules.length ? state : idle} tone="add" />}
      left={<BackButton onClick={onBack} />}
      right={
        <MainButton
          disabled={!takes.length && !changedExcludes && !editing}
          onClick={() => onDone(takes, excludes)}
        >
          {editing ? "Done" : "Add to group"}
        </MainButton>
      }
    >
      <RuleInput
        kinds="include"
        label="Path rule"
        rules={chips}
        onAdd={(r) => setChips([...chips, r])}
        onTyping={setTyping}
        hint="Press Enter to add a rule. Any rule matches."
      />
      {chips.length > 0 && (
        <ul aria-label="Path rules" className="mt-2 flex flex-wrap gap-1.5">
          {chips.map((r) => (
            <Chip
              key={`${r.kind} ${r.value}`}
              rule={r}
              onRemove={() => setChips(chips.filter((x) => !sameRule(x, r)))}
            />
          ))}
        </ul>
      )}
      <Fold
        title={
          excludes.length
            ? `Leave out some pages · ${count(excludes.length)}`
            : "Leave out some pages"
        }
        open={fold}
        onToggle={() => setFold(!fold)}
      >
        <ExcludeList
          project={project}
          excludes={excludes}
          onChange={setExcludes}
          bodiesFor={(r) =>
            rules.length ? methodBodies(savedId, { rules: [...rules, r] }, []) : []
          }
        />
      </Fold>
      {state.error && rules.length > 0 && <CountError message={state.error} />}
    </Frame>
  );
}
