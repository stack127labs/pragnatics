// The method screens of the page group setup pop-up (setup.tsx): Path rule,
// Leave out pages, Sitemap, Paste a list, Upload a file, API, and the list of
// a way's saved pages. Each is drawn in the same Frame: a back link to home,
// the title, a line on what it does, the big number block (what this method
// brings in: teal "+N", or orange "−N" for exclude rules), its controls,
// then Back and the main button at fixed places in the footer.
//
// A method screen works on its own copy; "Add to group" (or "Done") hands
// the result to home, Back drops it.

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  FileUp,
  RefreshCw,
  Search,
  Undo2,
  X,
} from "lucide-react";
import { type ChangeEvent, type ReactNode, useId, useMemo, useRef, useState } from "react";
import { Note, noteActionClass } from "../../components/dashboard/Note.tsx";
import { InfoTip } from "../../components/report/InfoTip.tsx";
import { useSettled } from "../../hooks/use-settled.ts";
import type { Project } from "../../lib/api.ts";
import {
  apiSnippet,
  type GroupDraft,
  isTableFile,
  isUnlisted,
  LIST_PAGE_SIZE,
  LISTED_WORDS,
  lineNumbers,
  listedBodies,
  listedPagesApi,
  MAX_PAGES,
  methodBodies,
  type PageLines,
  pagesText,
  readPageLines,
  receivedUnit,
  relistPage,
  type SitemapDraft,
  type SnippetLang,
  type Source,
  sameSitemap,
  sitemapPathShown,
  totalBodies,
  unlistPage,
} from "../../lib/group-setup.ts";
import {
  count,
  DEFAULT_SITEMAP_REFRESH_HOURS,
  type GroupRule,
  groupApi,
  pageRange,
  parseCustomRefresh,
  refreshGroups,
  refreshLabel,
  SITEMAP_REFRESH_PRESETS,
  type SitemapOption,
  sameRule,
  sitemapLabel,
  sitemapShown,
  sitemapTaken,
  splitRefreshHours,
  typedSitemap,
  views,
} from "../../lib/page-groups.ts";
import { queryClient } from "../../lib/query.ts";
import { Button } from "../../ui/supabase/src/components/Button/Button.tsx";
import {
  DialogDescription,
  DialogTitle,
} from "../../ui/supabase/src/components/shadcn/ui/dialog.tsx";
import { Input } from "../../ui/supabase/src/components/shadcn/ui/input.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../ui/supabase/src/components/shadcn/ui/select.tsx";
import { Textarea } from "../../ui/supabase/src/components/shadcn/ui/textarea.tsx";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "../../ui/supabase/src/components/shadcn/ui/toggle-group.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { CopyButton } from "../account-parts.tsx";
import {
  Chip,
  CountedNumber,
  Fold,
  fieldText,
  OutCount,
  RuleInput,
  usePreviewSum,
} from "./setup-parts.tsx";

// ---------------------------------------------------------------------------
// The frame every screen shares
// ---------------------------------------------------------------------------

/**
 * The footer's buttons: one fixed width each, so they sit in the same place on
 * every screen; narrower on phones, so Delete, Cancel and Save fit in 320px.
 */
export const FOOT_BUTTON = "h-10 w-28 shrink-0 justify-center sm:h-[34px] sm:w-32";
export const FOOT_SMALL = "h-10 w-20 shrink-0 justify-center sm:h-[34px] sm:w-24";

/**
 * The pop-up's layout: header (back link and title), a fixed-height lead (the
 * name field on home, a line on what the method does elsewhere), the number
 * block, the screen's controls (they scroll), and the footer. Header, lead
 * and number block have fixed heights, so the number is in the same place on
 * every screen.
 */
export function Frame({
  back,
  backLabel,
  title,
  headerRight,
  lead,
  number,
  left,
  right,
  status,
  children,
}: {
  /** Home: none. A method screen: back to home. */
  back?: () => void;
  backLabel?: string;
  title: string;
  /** Optional action on the header's right (e.g. Reload on Sitemap). */
  headerRight?: ReactNode;
  /** The name field, or a line on what the method does (62px tall). */
  lead: ReactNode;
  number: ReactNode;
  /** Footer, left: Back or Delete group. */
  left?: ReactNode;
  /** Footer, right: Cancel and the main button. */
  right: ReactNode;
  /** Footer, between: a quiet line (what a save is doing). */
  status?: ReactNode;
  children: ReactNode;
}) {
  return (
    <>
      <div className="flex h-[68px] shrink-0 items-center justify-between gap-3 border-b border-default px-4 md:px-5">
        <div className="min-w-0 flex-1">
          <div className="h-5">
            {back && (
              <button
                type="button"
                onClick={back}
                className="inline-flex max-w-full items-center gap-1 rounded-sm text-xs text-foreground-lighter hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted"
              >
                <ArrowLeft size={12} aria-hidden />
                <span className="truncate">{backLabel}</span>
              </button>
            )}
          </div>
          <DialogTitle className="truncate text-base">{title}</DialogTitle>
        </div>
        {headerRight && <div className="shrink-0">{headerRight}</div>}
      </div>
      <div className="shrink-0 px-4 pt-4 md:px-5">
        <div className="h-[66px]">{lead}</div>
        {number}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-4 pb-6 md:px-5">
        {children}
      </div>
      <div className="flex shrink-0 items-center gap-2 border-t border-default px-4 py-3 pb-[calc(0.75rem+var(--safe-bottom))] sm:pb-3 md:px-5">
        <div className="flex shrink-0 items-center">{left}</div>
        <div className="min-w-0 flex-1 truncate text-right text-xs text-foreground-lighter">
          {status}
        </div>
        {right}
      </div>
    </>
  );
}

/** A method screen's lead: what it does, quiet, in the 62px slot. */
export function Lead({ children }: { children: ReactNode }) {
  return (
    <DialogDescription className="line-clamp-3 text-sm leading-5 text-foreground-light">
      {children}
    </DialogDescription>
  );
}

function BackButton({ onClick }: { onClick: () => void }) {
  return (
    <Button type="button" variant="default" className={FOOT_SMALL} onClick={onClick}>
      Back
    </Button>
  );
}

function MainButton({
  children,
  disabled,
  onClick,
}: {
  children: ReactNode;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="primary"
      className={FOOT_BUTTON}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

/** What every method screen gets from home. */
export interface MethodProps {
  project: Project;
  /** The saved group's ID, when there is one. */
  savedId: string | null;
  draft: GroupDraft;
  /** The group's name for the back link. */
  name: string;
  onBack: () => void;
}

// ---------------------------------------------------------------------------
// Leave out some pages (shared by Path rule, Sitemap and Leave out)
// ---------------------------------------------------------------------------

/** The exclude rules being edited, each with what it leaves out of `rules`' pages. */
function ExcludeList({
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

/** Nothing to count yet. */
const idle = {
  counted: { pages: 0, pageviews: 0, excluded: 0, notes: [], reading: null },
  loading: false,
  error: null,
};

function CountError({ message }: { message: string }) {
  return (
    <Note look="quiet" className="mt-3">
      Couldn't count the pages: {message}
    </Note>
  );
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

// ---------------------------------------------------------------------------
// Sitemap
// ---------------------------------------------------------------------------

export function SitemapScreen({
  project,
  savedId,
  draft,
  name,
  onBack,
  sitemaps,
  editing,
  onDone,
}: MethodProps & {
  sitemaps: SitemapOption[] | undefined;
  editing: SitemapDraft | null;
  onDone: (next: SitemapDraft, excludes: GroupRule[]) => void;
}) {
  const id = useId();
  const [input, setInput] = useState(() => (editing ? sitemapPathShown(editing.value) : ""));
  // Immediate value (from Edit, a dropdown pick or Enter), bypassing the typing settle delay.
  const [immediate, setImmediate] = useState<string | null>(() => (editing ? editing.value : null));
  const initialHours = editing?.refreshHours ?? DEFAULT_SITEMAP_REFRESH_HOURS;
  const isPreset = SITEMAP_REFRESH_PRESETS.some((p) => p.hours === initialHours);
  const initialSplit = splitRefreshHours(initialHours);
  const [scheduleMode, setScheduleMode] = useState<string>(() =>
    isPreset ? String(initialHours) : "custom",
  );
  const [customAmount, setCustomAmount] = useState(() => String(initialSplit.amount));
  const [customUnit, setCustomUnit] = useState<"hours" | "days">(initialSplit.unit);
  const [reloading, setReloading] = useState(false);
  const [reloadMsg, setReloadMsg] = useState<{ text: string; error?: boolean } | null>(null);
  const [excludes, setExcludes] = useState(draft.excludes);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [fold, setFold] = useState(false);

  const settled = useSettled(input, 600);
  const checkText = immediate !== null ? immediate : settled;
  const hostnames = project.hostnames ?? [];
  const noDomains = hostnames.length === 0;
  const choices = sitemaps ?? [];
  const taken = draft.sitemaps
    .filter((s) => !editing || s.value !== editing.value)
    .map((s) => ({ kind: "sitemap" as const, value: s.value }));

  const customParsed =
    scheduleMode === "custom" ? parseCustomRefresh(customAmount, customUnit) : null;
  const refreshHours = scheduleMode === "custom" ? customParsed?.hours : Number(scheduleMode);
  const scheduleError = scheduleMode === "custom" ? (customParsed?.error ?? null) : null;

  const now = typedSitemap(input, hostnames);
  const checked = typedSitemap(checkText, hostnames);
  const nowDuplicate = Boolean(now.value && sitemapTaken(taken, now.value, hostnames));
  const checkedDuplicate = Boolean(checked.value && sitemapTaken(taken, checked.value, hostnames));
  // Keep the dropdown synced when the input matches one of the known sitemaps.
  const matchedChoice = now.value
    ? choices.find((s) => sameSitemap(s.path, now.value as string))
    : undefined;
  const active = !noDomains && checked.value && !checkedDuplicate ? checked.value : "";
  const rules: GroupRule[] = active ? [{ kind: "sitemap", value: active }] : [];
  const state = usePreviewSum(project.id, methodBodies(savedId, { rules }, excludes), {
    keep: true,
  });

  const fileState = active
    ? state.counted?.sitemaps?.find((f) => sameSitemap(f.file, active))
    : undefined;
  const otherDomainFailed = Boolean(
    now.value &&
      now.sameDomain === false &&
      fileState?.state === "failed" &&
      fileState?.code === "other_domain",
  );
  // A URL on another host may still be allowed by robots.txt: wait for preview to confirm.
  const otherDomainChecking = Boolean(
    now.value &&
      now.sameDomain === false &&
      !otherDomainFailed &&
      !state.error &&
      (state.loading || !fileState || !active || !sameSitemap(active, now.value)),
  );
  const otherDomainBlocked = Boolean(
    now.value &&
      now.sameDomain === false &&
      (otherDomainFailed || otherDomainChecking || state.error),
  );
  const submitValue =
    matchedChoice && immediate === matchedChoice.path ? matchedChoice.path : now.value;
  const canAdd = Boolean(
    !noDomains &&
      submitValue &&
      !nowDuplicate &&
      !otherDomainBlocked &&
      refreshHours !== undefined &&
      !scheduleError,
  );
  const finish = () => {
    if (!canAdd || !submitValue || refreshHours === undefined) return;
    onDone(
      refreshHours === DEFAULT_SITEMAP_REFRESH_HOURS
        ? { value: submitValue }
        : { value: submitValue, refreshHours },
      excludes,
    );
  };
  const reloadNow = async () => {
    const target = submitValue ?? active;
    if (!target || reloading || noDomains || otherDomainFailed) return;
    setReloading(true);
    setReloadMsg(null);
    setImmediate(input);
    try {
      const res = await groupApi.reloadSitemap(project.id, target);
      const st = res.sitemaps[0];
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["groups", project.id, "setup-preview"] }),
        refreshGroups(project.id),
      ]);
      if (st?.state === "failed" && st.note) setReloadMsg({ text: st.note, error: true });
      else if (st?.state === "reading" || st?.state === "busy")
        setReloadMsg({ text: st.note ?? "Reloading in the background…" });
      else if (st?.note) setReloadMsg({ text: st.note });
      else setReloadMsg({ text: "Sitemap reloaded." });
    } catch (error) {
      setReloadMsg({ text: (error as Error).message, error: true });
    } finally {
      setReloading(false);
    }
  };
  const inlineError = nowDuplicate
    ? "That sitemap is already in this group."
    : input.trim() && checkText.trim() === input.trim() && checked.error
      ? checked.error
      : null;
  const urlTip =
    hostnames.length === 1
      ? `On ${hostnames[0]}, as a full URL or a path like /sitemap.xml.`
      : `Full URL on one of this project's domains, or a path on ${hostnames[0]} like /sitemap.xml.`;
  const urlStatus =
    inlineError ??
    reloadMsg?.text ??
    (otherDomainChecking
      ? `Checking whether ${now.host} is allowed by this site's robots.txt…`
      : null);
  const advancedTitle = scheduleError
    ? "Advanced settings · fix update interval"
    : refreshHours !== undefined
      ? `Advanced settings · Auto-updates ${refreshLabel(refreshHours)}`
      : "Advanced settings";
  const notes = state.counted?.notes ?? [];
  const failedNote = fileState?.state === "failed";
  const canReload = Boolean(
    !noDomains && submitValue && !nowDuplicate && !otherDomainFailed && !reloading,
  );

  return (
    <Frame
      back={onBack}
      backLabel={name}
      title="Sitemap"
      headerRight={
        !noDomains ? (
          <Button
            type="button"
            variant="default"
            size="small"
            disabled={!canReload}
            loading={reloading}
            icon={<RefreshCw />}
            aria-label="Reload sitemap now"
            title="Read this sitemap file again now"
            className="h-9 px-2.5 md:h-[34px]"
            onClick={() => void reloadNow()}
          >
            Reload
          </Button>
        ) : undefined
      }
      lead={<Lead>Every page in one sitemap file.</Lead>}
      number={<CountedNumber state={active ? state : idle} tone="add" />}
      left={<BackButton onClick={onBack} />}
      right={
        <MainButton disabled={!canAdd} onClick={finish}>
          {editing ? "Done" : "Add to group"}
        </MainButton>
      }
    >
      {noDomains ? (
        <Note
          look="quiet"
          kind="warning"
          action={
            <Link
              to="/p/$slug/settings"
              params={{ slug: project.slug }}
              className={noteActionClass}
            >
              Project settings
            </Link>
          }
        >
          This project has no domains yet. Add a domain first in
        </Note>
      ) : (
        <>
          <div className="mb-1.5 flex items-center gap-1.5">
            <label htmlFor={`${id}-pick`} className="text-sm text-foreground-light">
              Select from sitemaps
            </label>
            <InfoTip label="Where known sitemaps come from">
              From Search Console, Bing or this site's robots.txt.
            </InfoTip>
          </div>
          <Select
            disabled={choices.length === 0}
            value={matchedChoice?.path ?? ""}
            onValueChange={(v) => {
              setInput(sitemapPathShown(v));
              setImmediate(v);
              setReloadMsg(null);
            }}
          >
            <SelectTrigger
              id={`${id}-pick`}
              size="small"
              className={cn(fieldText, "h-10 w-full md:h-[34px]")}
            >
              <SelectValue
                placeholder={choices.length ? "Pick a sitemap file" : "No known sitemaps yet"}
              />
            </SelectTrigger>
            <SelectContent>
              {choices.map((s) => {
                const used = sitemapTaken(taken, s.path, hostnames);
                return (
                  <SelectItem key={s.path} value={s.path} disabled={used}>
                    <span className="font-mono text-xs">{sitemapShown(s.path)}</span>
                    <span className="ml-2 text-xs text-foreground-lighter">
                      {sitemapLabel(s, used)}
                    </span>
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>
          <div
            aria-hidden
            className="my-3.5 flex items-center gap-3 text-xs text-foreground-lighter"
          >
            <span className="flex-1 border-t border-default" />
            <span>or</span>
            <span className="flex-1 border-t border-default" />
          </div>

          <div className="mb-1.5 flex items-center gap-1.5">
            <label htmlFor={`${id}-url`} className="text-sm text-foreground-light">
              Sitemap URL or path
            </label>
            <InfoTip label="Allowed sitemap URLs">{urlTip}</InfoTip>
          </div>
          <Input
            id={`${id}-url`}
            aria-invalid={inlineError || otherDomainFailed ? true : undefined}
            aria-describedby={urlStatus ? `${id}-hint` : undefined}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            maxLength={2000}
            enterKeyHint="done"
            placeholder="/sitemap.xml or full URL"
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              setImmediate(null);
              setReloadMsg(null);
            }}
            onBlur={() => {
              if (input.trim()) setImmediate(input);
            }}
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              e.preventDefault();
              if (immediate !== input && settled !== input) {
                setImmediate(input);
              } else {
                finish();
              }
            }}
            className={cn(fieldText, "h-10 w-full font-mono md:h-[34px]")}
          />
          <p
            id={`${id}-hint`}
            role={inlineError || reloadMsg?.error ? "alert" : undefined}
            className={cn(
              "mt-1.5 min-h-8 text-xs leading-4",
              inlineError || reloadMsg?.error ? "text-destructive" : "text-foreground-lighter",
            )}
          >
            {urlStatus}
          </p>

          <Fold
            title={advancedTitle}
            open={advancedOpen || Boolean(scheduleError)}
            onToggle={() => setAdvancedOpen(!advancedOpen)}
            className="mt-2"
          >
            <div className="mb-1.5 flex items-center gap-1.5">
              <label htmlFor={`${id}-schedule`} className="text-sm text-foreground-light">
                Auto-updates
              </label>
              <InfoTip label="About auto-updates">
                From 1 hour to 30 days. Use Reload above to check immediately.
              </InfoTip>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Select
                value={scheduleMode}
                onValueChange={(v) => {
                  setScheduleMode(v);
                  if (v === "custom" && refreshHours !== undefined) {
                    const split = splitRefreshHours(refreshHours);
                    setCustomAmount(String(split.amount));
                    setCustomUnit(split.unit);
                  }
                }}
              >
                <SelectTrigger
                  id={`${id}-schedule`}
                  size="small"
                  className={cn(
                    fieldText,
                    "h-10 md:h-[34px]",
                    scheduleMode === "custom" ? "w-[120px] shrink-0 sm:w-[132px]" : "w-full",
                  )}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SITEMAP_REFRESH_PRESETS.map((p) => (
                    <SelectItem key={p.hours} value={String(p.hours)}>
                      {p.label}
                    </SelectItem>
                  ))}
                  <SelectItem value="custom">Custom…</SelectItem>
                </SelectContent>
              </Select>
              {scheduleMode === "custom" && (
                <>
                  <Input
                    id={`${id}-amount`}
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={customUnit === "days" ? 30 : 720}
                    step={1}
                    aria-label="Update interval number"
                    aria-invalid={scheduleError ? true : undefined}
                    aria-describedby={scheduleError ? `${id}-schedule-hint` : undefined}
                    value={customAmount}
                    onChange={(e) => setCustomAmount(e.target.value)}
                    className={cn(fieldText, "h-10 w-20 tabular md:h-[34px]")}
                  />
                  <Select
                    value={customUnit}
                    onValueChange={(v) => setCustomUnit(v as "hours" | "days")}
                  >
                    <SelectTrigger
                      size="small"
                      aria-label="Update interval unit"
                      className={cn(fieldText, "h-10 w-[88px] shrink-0 sm:w-24 md:h-[34px]")}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="hours">hours</SelectItem>
                      <SelectItem value="days">days</SelectItem>
                    </SelectContent>
                  </Select>
                </>
              )}
            </div>
            {scheduleError && (
              <p
                id={`${id}-schedule-hint`}
                role="alert"
                className="mt-1.5 text-xs leading-4 text-destructive"
              >
                {scheduleError}
              </p>
            )}
          </Fold>

          <Fold
            title={
              excludes.length
                ? `Leave out some pages · ${count(excludes.length)}`
                : "Leave out some pages"
            }
            open={fold}
            onToggle={() => setFold(!fold)}
            className="mt-2.5"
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
          {active &&
            notes.map((n) => (
              <Note
                key={n}
                look="quiet"
                kind={failedNote ? "warning" : "info"}
                className="mt-3"
                action={
                  otherDomainFailed && /is on another domain/i.test(n) ? (
                    <Link
                      to="/p/$slug/settings"
                      params={{ slug: project.slug }}
                      className={noteActionClass}
                    >
                      Open Project settings
                    </Link>
                  ) : undefined
                }
              >
                {n}
              </Note>
            ))}
          {state.error && active && <CountError message={state.error} />}
        </>
      )}
    </Frame>
  );
}

// ---------------------------------------------------------------------------
// Paste a list and Upload a file
// ---------------------------------------------------------------------------

/** The lines that aren't pages, in red with their line numbers. */
function BadLines({ read }: { read: PageLines }) {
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
function ManyNote({ n }: { n: number }) {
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
