// The list of a way's saved pages ("Pages added by hand", "Sent by API").

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Search, Undo2, X } from "lucide-react";
import { useState } from "react";
import { Note } from "../../../components/dashboard/Note.tsx";
import { useSettled } from "../../../hooks/use-settled.ts";
import {
  type GroupDraft,
  isUnlisted,
  LIST_PAGE_SIZE,
  LISTED_WORDS,
  listedBodies,
  listedPagesApi,
  pagesText,
  relistPage,
  type Source,
  unlistPage,
} from "../../../lib/group-setup.ts";
import { pageRange, views } from "../../../lib/page-groups.ts";
import { Button } from "../../../ui/supabase/src/components/Button/Button.tsx";
import { Input } from "../../../ui/supabase/src/components/shadcn/ui/input.tsx";
import { cn } from "../../../ui/supabase/src/lib/utils/cn.ts";
import { CountedNumber, fieldText, usePreviewSum } from "../setup-parts.tsx";
import { BackButton, Frame, Lead, MainButton, type MethodProps } from "./Frame.tsx";

// ---------------------------------------------------------------------------
// A way's saved pages ("Pages added by hand", "Sent by API"…)
// ---------------------------------------------------------------------------

export function ListedScreen({
  project,
  savedId,
  draft,
  name,
  onBack,
  source,
  onEditNew,
  onDone,
}: MethodProps & {
  source: Source;
  /** Opens Paste a list with the new pages, to change them; the draft so far goes along. */
  onEditNew: (draft: GroupDraft) => void;
  onDone: (draft: GroupDraft) => void;
}) {
  const [local, setLocal] = useState(draft);
  const [search, setSearch] = useState("");
  const settled = useSettled(search.trim(), 300);
  const [offset, setOffset] = useState(0);
  const state = usePreviewSum(project.id, listedBodies(savedId, local, source), { keep: true });
  const list = useQuery({
    queryKey: ["groups", project.id, "listed", savedId, source, settled, offset],
    queryFn: () =>
      listedPagesApi(project.id, savedId as string, { source, search: settled, offset }),
    enabled: savedId !== null,
    placeholderData: keepPreviousData,
  });
  const data = list.data;
  const fresh = source === "manual" ? local.pages.length : 0;

  return (
    <Frame
      back={onBack}
      backLabel={name}
      title={LISTED_WORDS[source]}
      lead={
        <Lead>
          {source === "manual"
            ? "Pages pasted, uploaded or added by hand. Take single pages off here."
            : source === "import"
              ? "Pages your script sent. Take single pages off here."
              : "Pages on the group's list. Take single pages off here."}
        </Lead>
      }
      number={<CountedNumber state={state} tone="add" />}
      left={<BackButton onClick={onBack} />}
      right={<MainButton onClick={() => onDone(local)}>Done</MainButton>}
    >
      {fresh > 0 && (
        <p className="mb-3 text-xs leading-4 text-foreground-lighter">
          Plus {pagesText(fresh)} you added, saved with the group.{" "}
          <button
            type="button"
            onClick={() => onEditNew(local)}
            className="underline hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted"
          >
            Change them
          </button>
        </p>
      )}
      {savedId && (
        <>
          <div className="flex items-center gap-2">
            <div className="relative min-w-0 flex-1">
              <Search
                aria-hidden
                size={14}
                className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-foreground-lighter"
              />
              <Input
                type="search"
                aria-label="Search these pages"
                placeholder="Search these pages"
                autoComplete="off"
                spellCheck={false}
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setOffset(0);
                }}
                className={cn(fieldText, "h-10 pl-8 md:h-[34px]")}
              />
            </div>
            <span className="w-24 shrink-0 text-right text-xs tabular text-foreground-lighter">
              {data ? pageRange(offset, data.pages.length, data.total) : ""}
            </span>
            <Button
              type="button"
              variant="default"
              size="tiny"
              className="h-10 w-10 shrink-0 px-0 md:h-8 md:w-8"
              aria-label="Previous pages"
              disabled={offset === 0}
              onClick={() => setOffset(Math.max(0, offset - LIST_PAGE_SIZE))}
              icon={<ChevronLeft />}
            />
            <Button
              type="button"
              variant="default"
              size="tiny"
              className="h-10 w-10 shrink-0 px-0 md:h-8 md:w-8"
              aria-label="Next pages"
              disabled={!data?.more}
              onClick={() => setOffset(offset + LIST_PAGE_SIZE)}
              icon={<ChevronRight />}
            />
          </div>
          {list.isError && !data ? (
            <Note look="quiet" className="mt-3">
              Couldn't load the pages: {(list.error as Error).message}
            </Note>
          ) : data && data.pages.length === 0 ? (
            <Note look="quiet" className="mt-3">
              {settled ? "No pages match." : "No pages yet."}
            </Note>
          ) : (
            <ul
              aria-label={LISTED_WORDS[source]}
              aria-busy={list.isFetching || undefined}
              className={cn(
                "mt-2 divide-y divide-default rounded-md border border-default",
                list.isPlaceholderData && "opacity-60",
              )}
            >
              {(data?.pages ?? []).map((p) => {
                const off = isUnlisted(local, source, p.page);
                return (
                  <li key={p.page} className="flex h-9 items-center gap-2 pr-1 pl-3">
                    <span
                      title={p.page}
                      className={cn(
                        "min-w-0 flex-1 truncate font-mono text-xs",
                        off ? "text-foreground-muted line-through" : "text-foreground",
                      )}
                    >
                      {p.page}
                    </span>
                    <span className="w-16 shrink-0 text-right text-xs tabular text-foreground-lighter">
                      {views(p.pageviews)}
                    </span>
                    <Button
                      type="button"
                      variant="text"
                      size="tiny"
                      className="h-8 w-8 shrink-0 px-0"
                      icon={off ? <Undo2 /> : <X />}
                      aria-label={off ? `Keep ${p.page}` : `Take ${p.page} off`}
                      title={off ? "Keep it" : "Take off when saved"}
                      onClick={() =>
                        setLocal(
                          off
                            ? relistPage(local, source, p.page)
                            : unlistPage(local, source, p.page),
                        )
                      }
                    />
                  </li>
                );
              })}
            </ul>
          )}
          <Note look="quiet" className="mt-2">
            A page a rule also matches stays in the group.
          </Note>
        </>
      )}
    </Frame>
  );
}
