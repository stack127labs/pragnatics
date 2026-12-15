// Parts of the page group setup pop-up (setup.tsx): the big number block, the
// preview counts behind it, a rule's kind-and-text input with its chips, and
// the "Leave out some pages" fold.
//
// The big number block has one size and one place on every screen, so nothing
// moves while counts load ("—") or change.

import { keepPreviousData, useQueries } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, X } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useId, useState } from "react";
import {
  type Counted,
  chipText,
  chipWords,
  type PreviewBody,
  previewApi,
  reaskAfter,
  sumPreviews,
} from "../../lib/group-setup.ts";
import {
  count,
  EXCLUDE_KINDS,
  type GroupRule,
  INCLUDE_KINDS,
  type PreviewAnswer,
  RULE_PLACEHOLDER,
  type RuleKind,
  sameRule,
  typedRule,
  views,
} from "../../lib/page-groups.ts";
import { Button } from "../../ui/supabase/src/components/Button/Button.tsx";
import { Input } from "../../ui/supabase/src/components/shadcn/ui/input.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../ui/supabase/src/components/shadcn/ui/select.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";

/** 16px text on phones, so iOS does not zoom into the field. */
export const fieldText = "text-base md:text-sm";

// ---------------------------------------------------------------------------
// Counts
// ---------------------------------------------------------------------------

export interface PreviewState {
  /** Null while loading or with nothing to count. */
  counted: Counted | null;
  loading: boolean;
  error: string | null;
}

/**
 * The sum of a few previews (POST …/groups/preview), each asked once and kept
 * a minute. `keep` holds the last numbers while new ones load (typing), so
 * they don't blink to "—". A preview whose sitemap file is still being read
 * is asked again by itself (reaskAfter), with its numbers so far kept.
 */
export function usePreviewSum(
  projectId: string,
  bodies: PreviewBody[],
  options: { keep?: boolean; enabled?: boolean; every?: number } = {},
): PreviewState {
  const enabled = options.enabled ?? true;
  const results = useQueries({
    queries: bodies.map((body) => ({
      queryKey: ["groups", projectId, "setup-preview", JSON.stringify(body)],
      queryFn: ({ signal }: { signal: AbortSignal }) => previewApi(projectId, body, signal),
      staleTime: 60_000,
      enabled,
      refetchInterval: (query: { state: { data?: PreviewAnswer } }) =>
        reaskAfter(query.state.data) || (options.every ?? false),
      ...(options.keep ? { placeholderData: keepPreviousData } : {}),
    })),
  });
  const failed = results.find((r) => r.isError);
  return {
    counted: enabled ? sumPreviews(results.map((r) => r.data)) : null,
    loading: enabled && results.some((r) => r.isPending || r.isPlaceholderData),
    error: failed ? (failed.error as Error).message : null,
  };
}

// ---------------------------------------------------------------------------
// The big number
// ---------------------------------------------------------------------------

/**
 * The number block: `total` (the group, on home), `add` (teal "+N", what a
 * method brings in) or `out` (orange "−N", what exclude rules leave out).
 * Pageviews in the last 30 days on the right. One fixed size everywhere.
 */
export function BigNumber({
  tone,
  value,
  unit,
  pageviews,
  aside,
  busy,
}: {
  tone: "total" | "add" | "out";
  /** Null: not counted yet ("—"). */
  value: number | null;
  /** "pages", "pages received". */
  unit?: string;
  /** Pageviews in the last 30 days; null when they can't be counted, undefined while loading. */
  pageviews?: number | null;
  /** Instead of the pageviews: a line of its own. */
  aside?: ReactNode;
  busy?: boolean;
}) {
  const sign =
    value === null || value === 0 ? "" : tone === "add" ? "+" : tone === "out" ? "−" : "";
  const shown = value === null ? "—" : `${sign}${count(value)}`;
  const words = unit ?? (value === 1 ? "page" : "pages");
  return (
    <div
      className={cn(
        "flex h-16 shrink-0 items-center gap-2.5 rounded-lg bg-surface-200 px-4 transition-opacity",
        busy && "opacity-70",
      )}
      aria-busy={busy || undefined}
    >
      <span
        className={cn(
          "text-2xl leading-none font-semibold tracking-tight tabular sm:text-[28px]",
          value === null || value === 0
            ? "text-foreground"
            : tone === "add"
              ? "text-brand-600"
              : tone === "out"
                ? "text-warning-600"
                : "text-foreground",
        )}
      >
        {shown}
      </span>
      <span className="min-w-0 text-sm leading-4 text-foreground">{words}</span>
      <span className="ml-auto w-24 shrink-0 text-right text-xs leading-4 text-foreground-lighter sm:w-40">
        {aside ?? (
          <>
            <span className="tabular">{pageviews === undefined ? "—" : views(pageviews)}</span>{" "}
            {pageviews === 1 ? "pageview" : "pageviews"}
            <br />
            last 30 days
          </>
        )}
      </span>
    </div>
  );
}

/** The block from a preview's state. */
export function CountedNumber({
  state,
  tone,
  unit,
  aside,
  field = "pages",
}: {
  state: PreviewState;
  tone: "total" | "add" | "out";
  unit?: string;
  /** Instead of the pageviews. */
  aside?: ReactNode;
  /** `excluded`: what exclude rules leave out. */
  field?: "pages" | "excluded";
}) {
  const c = state.counted;
  // A sitemap file still being read: the count so far ("pages so far"), and
  // why in place of the pageviews (same size and place, so nothing moves).
  const reading = field === "pages" ? c?.reading : null;
  return (
    <BigNumber
      tone={tone}
      unit={unit ?? (reading ? (c?.pages === 1 ? "page so far" : "pages so far") : undefined)}
      value={c ? (field === "excluded" ? c.excluded : c.pages) : null}
      pageviews={field === "excluded" ? undefined : c ? c.pageviews : undefined}
      aside={
        reading ? (
          <>
            {reading === "reading" ? "Still reading" : "Waiting for"}
            <br />
            {reading === "reading" ? "the sitemap file" : "the site reader"}
          </>
        ) : (
          (aside ?? (field === "excluded" ? "Left out of the group" : undefined))
        )
      }
      busy={state.loading && c !== null}
    />
  );
}

// ---------------------------------------------------------------------------
// Rules: kind and text, Enter adds a chip
// ---------------------------------------------------------------------------

const KIND_WORDS: Record<Exclude<RuleKind, "sitemap">, string> = {
  starts_with: "Starts with",
  ends_with: "Ends with",
  contains: "Contains",
  exclude_starts_with: "Starts with",
  exclude_ends_with: "Ends with",
  exclude_contains: "Contains",
  exclude_exact: "One exact page",
};

/**
 * A kind dropdown and a text box; Enter (or the Add button on phones, where
 * Enter is hard to find) adds the rule as a chip. A line under it always
 * holds the hint or the error, so nothing moves when an error shows.
 */
export function RuleInput({
  kinds,
  rules,
  onAdd,
  onTyping,
  hint,
  label,
}: {
  kinds: "include" | "exclude";
  /** Rules already there: the same one twice is an error. */
  rules: GroupRule[];
  onAdd: (rule: GroupRule) => void;
  /** The rule as typed so far (for the count), or null. */
  onTyping?: (rule: GroupRule | null) => void;
  hint: string;
  /** For screen readers: "Path rule". */
  label: string;
}) {
  const id = useId();
  const list = kinds === "include" ? INCLUDE_KINDS : EXCLUDE_KINDS;
  const [kind, setKind] = useState<Exclude<RuleKind, "sitemap">>(list[0]);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);

  const change = (k: typeof kind, v: string) => {
    setError(null);
    onTyping?.(typedRule(k, v).rule ?? null);
  };
  const add = () => {
    const t = typedRule(kind, text);
    if (t.error) return setError(t.error);
    if (!t.rule) return setError("Type the text to match.");
    if (rules.some((r) => sameRule(r, t.rule as GroupRule)))
      return setError("That rule is already there.");
    onAdd(t.rule);
    setText("");
    onTyping?.(null);
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      add();
    }
  };

  return (
    <fieldset aria-label={label} className="m-0 min-w-0 border-0 p-0">
      <div className="flex gap-2">
        <Select
          value={kind}
          onValueChange={(v) => {
            const k = v as typeof kind;
            setKind(k);
            change(k, text);
          }}
        >
          <SelectTrigger
            size="small"
            aria-label="Match pages that"
            className={cn(fieldText, "h-10 w-36 shrink-0 md:h-[34px] md:w-40")}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {list.map((k) => (
              <SelectItem key={k} value={k}>
                {KIND_WORDS[k]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Input
          id={`${id}-text`}
          aria-label="Text to match"
          aria-invalid={error ? true : undefined}
          aria-describedby={`${id}-hint`}
          autoComplete="off"
          spellCheck={false}
          maxLength={2000}
          enterKeyHint="done"
          placeholder={RULE_PLACEHOLDER[kind]}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            change(kind, e.target.value);
          }}
          onKeyDown={onKey}
          className={cn(fieldText, "h-10 min-w-0 flex-1 font-mono md:h-[34px]")}
        />
        <Button
          type="button"
          variant="default"
          className="h-10 w-14 shrink-0 md:hidden"
          onClick={add}
        >
          Add
        </Button>
      </div>
      <p
        id={`${id}-hint`}
        role={error ? "alert" : undefined}
        className={cn(
          "mt-1.5 min-h-4 text-xs leading-4",
          error ? "text-destructive" : "text-foreground-lighter",
        )}
      >
        {error ?? hint}
      </p>
    </fieldset>
  );
}

/** One rule as a chip with its ✕, and an optional count after it ("−14 pages"). */
export function Chip({
  rule,
  onRemove,
  after,
}: {
  rule: GroupRule;
  onRemove: () => void;
  after?: ReactNode;
}) {
  const text = chipText(rule);
  return (
    <li className="flex max-w-full items-center gap-2">
      <span className="inline-flex h-7 max-w-full min-w-0 items-center gap-1 rounded-md border border-default bg-surface-100 pl-2.5 pr-0.5 text-xs text-foreground">
        <span title={text} className="truncate">
          {chipWords(rule)} <span className="font-mono">{rule.value}</span>
        </span>
        <button
          type="button"
          aria-label={`Remove ${text}`}
          onClick={onRemove}
          className="grid h-6 w-6 shrink-0 place-items-center rounded-sm text-foreground-lighter hover:bg-surface-300 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted"
        >
          <X size={12} aria-hidden />
        </button>
      </span>
      {after}
    </li>
  );
}

/** "−14 pages" in orange (what an exclude rule leaves out), "—" while counting. */
export function OutCount({ state }: { state: PreviewState }) {
  const n = state.counted?.excluded;
  return (
    <span className="shrink-0 text-xs tabular text-warning-600">
      {n === undefined ? "—" : n === 0 ? "0 pages" : `−${count(n)} ${n === 1 ? "page" : "pages"}`}
    </span>
  );
}

/** "Leave out some pages": closed until opened, unless it has rules. */
export function Fold({
  title,
  open,
  onToggle,
  className,
  children,
}: {
  title: string;
  open: boolean;
  onToggle: () => void;
  className?: string;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <div className={cn("mt-4 rounded-lg border border-dashed border-default", className)}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={onToggle}
        className="flex h-10 w-full items-center gap-1.5 rounded-lg px-3 text-left text-sm text-foreground-light hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted"
      >
        {open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
        {title}
      </button>
      {open && (
        <div id={id} className="px-3 pb-3">
          {children}
        </div>
      )}
    </div>
  );
}

/** A small uppercase section label: "Pages come from". */
export function SectionLabel({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <p
      id={id}
      className="mb-2 text-[11px] font-medium tracking-wider text-foreground-lighter uppercase"
    >
      {children}
    </p>
  );
}
