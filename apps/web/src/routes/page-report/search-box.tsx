// The Page report's search box, at the top of the page: a combobox (the
// ARIA 1.2 pattern: the input owns a listbox, the active option is
// `aria-activedescendant`, focus never leaves the input). Typing part of a
// path lists the site's matching pages, most viewed first
// (`GET …/page-report/suggest`, asked once typing pauses); pasting a full
// address and pressing Enter opens it. With an empty box the list is the
// recent searches. Up and Down move through the list, Enter opens the
// active row (or the text), Escape closes the list.
//
// The box is one height in every state (the list opens over the page, never
// pushing it down), so nothing under it moves.

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Loader2, Search, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { useSettled } from "../../hooks/use-settled.ts";
import { api } from "../../lib/api.ts";
import {
  type BoxOption,
  boxKey,
  looksLikeUrl,
  recentOptions,
  SUGGEST_DELAY_MS,
  type SuggestAnswer,
  suggestionOptions,
  suggestPath,
} from "../../lib/page-report.ts";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";

export function SearchBox({
  projectId,
  value,
  recent,
  onOpen,
}: {
  projectId: string;
  /** The page shown now (the box starts with it). */
  value: string;
  recent: string[];
  onOpen: (page: string) => void;
}) {
  const id = useId();
  const listId = `${id}-list`;
  const inputRef = useRef<HTMLInputElement>(null);
  const [text, setText] = useState(value);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);

  // Another page opened (a recent search, Back): the box shows it.
  useEffect(() => setText(value), [value]);

  const typed = text.trim();
  const settled = useSettled(typed, SUGGEST_DELAY_MS);
  const asking = settled !== "" && !looksLikeUrl(settled) && settled !== value;
  const suggest = useQuery({
    queryKey: ["page-report", projectId, "suggest", settled],
    queryFn: () => api<SuggestAnswer>(suggestPath(projectId, settled)),
    enabled: asking,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });

  const options: BoxOption[] = useMemo(() => {
    if (!typed) return recentOptions(recent);
    // While typing goes on, the last answer's rows stay until the next one comes.
    return asking ? suggestionOptions(suggest.data?.pages ?? []) : [];
  }, [typed, asking, recent, suggest.data]);

  const shown = open && options.length > 0;
  const loading = asking && suggest.isFetching;

  // A new list starts with no row active.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the options are the trigger.
  useEffect(() => setActive(-1), [options]);

  const openPage = (page: string) => {
    setOpen(false);
    setActive(-1);
    setText(page);
    onOpen(page);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    const action = boxKey(e.key, { active, count: options.length, open: shown, text });
    switch (action.type) {
      case "move":
        e.preventDefault();
        setOpen(true);
        setActive(action.active);
        return;
      case "pick": {
        e.preventDefault();
        const o = options[action.index];
        if (o) openPage(o.value);
        return;
      }
      case "open":
        e.preventDefault();
        openPage(action.value);
        return;
      case "close":
        e.preventDefault();
        setOpen(false);
        setActive(-1);
        return;
    }
  };

  return (
    <div className="relative min-w-0 flex-1 @min-[55rem]:max-w-[40rem]">
      <label htmlFor={`${id}-input`} className="sr-only">
        Page address or path
      </label>
      <Search
        aria-hidden
        className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-foreground-lighter"
      />
      <input
        ref={inputRef}
        id={`${id}-input`}
        type="text"
        role="combobox"
        aria-expanded={shown}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={shown && active >= 0 ? `${id}-opt-${active}` : undefined}
        autoComplete="off"
        spellCheck={false}
        inputMode="url"
        enterKeyHint="go"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={onKeyDown}
        placeholder="Paste a page address, or type part of a path"
        // 34px: the same height as the date picker beside it.
        className="h-[34px] w-full rounded-md border border-control bg-field pl-9 pr-9 text-sm text-foreground placeholder:text-foreground-muted focus:border-control-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-brand"
      />
      <span className="absolute right-1.5 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center">
        {loading ? (
          <Loader2 aria-hidden className="size-3.5 animate-spin text-foreground-lighter" />
        ) : text ? (
          <button
            type="button"
            aria-label="Clear the box"
            // Before the input's blur, so the click lands.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setText("");
              setOpen(true);
              inputRef.current?.focus();
            }}
            className="flex size-6 items-center justify-center rounded text-foreground-lighter hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
          >
            <X size={14} />
          </button>
        ) : null}
      </span>
      <div
        className={cn(
          "absolute inset-x-0 top-full z-30 mt-1 overflow-hidden rounded-md border bg-overlay shadow-md",
          !shown && "hidden",
        )}
      >
        {!typed && options.length > 0 && (
          <p className="border-b px-3 py-1.5 text-xs text-foreground-lighter">Recent</p>
        )}
        <div id={listId} role="listbox" aria-label={typed ? "Matching pages" : "Recent searches"}>
          {options.map((o, i) => (
            // The input keeps the focus and handles the keys (aria-activedescendant).
            // biome-ignore lint/a11y/useKeyWithClickEvents: the keys are the input's.
            <div
              key={o.value}
              id={`${id}-opt-${i}`}
              role="option"
              tabIndex={-1}
              aria-selected={i === active}
              // Before the input's blur, so the click lands.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => openPage(o.value)}
              onMouseMove={() => i !== active && setActive(i)}
              className={cn(
                "flex cursor-pointer items-center justify-between gap-3 px-3 py-1.5 text-[13px]",
                i === active ? "bg-surface-300 text-foreground" : "text-foreground-light",
              )}
            >
              <span className="min-w-0 truncate font-mono text-xs" title={o.label}>
                {o.label}
              </span>
              {o.detail && typed && (
                <span className="tabular shrink-0 text-xs text-foreground-lighter">{o.detail}</span>
              )}
            </div>
          ))}
        </div>
      </div>
      {/* What the list holds, for screen readers, as it changes. */}
      <span role="status" className="sr-only">
        {open && typed && settled === typed && asking && !suggest.isFetching
          ? options.length
            ? `${options.length} matching ${options.length === 1 ? "page" : "pages"}`
            : "No matching pages. Press Enter to open it as typed."
          : ""}
      </span>
    </div>
  );
}
