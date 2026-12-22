// The Sitemap screen.

import { Link } from "@tanstack/react-router";
import { RefreshCw } from "lucide-react";
import { useId, useState } from "react";
import { Note, noteActionClass } from "../../../components/dashboard/Note.tsx";
import { InfoTip } from "../../../components/report/InfoTip.tsx";
import { useSettled } from "../../../hooks/use-settled.ts";
import {
  methodBodies,
  type SitemapDraft,
  sameSitemap,
  sitemapPathShown,
} from "../../../lib/group-setup.ts";
import {
  count,
  DEFAULT_SITEMAP_REFRESH_HOURS,
  type GroupRule,
  groupApi,
  parseCustomRefresh,
  refreshGroups,
  refreshLabel,
  SITEMAP_REFRESH_PRESETS,
  type SitemapOption,
  sitemapLabel,
  sitemapShown,
  sitemapTaken,
  splitRefreshHours,
  typedSitemap,
} from "../../../lib/page-groups.ts";
import { queryClient } from "../../../lib/query.ts";
import { Button } from "../../../ui/supabase/src/components/Button/Button.tsx";
import { Input } from "../../../ui/supabase/src/components/shadcn/ui/input.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../../ui/supabase/src/components/shadcn/ui/select.tsx";
import { cn } from "../../../ui/supabase/src/lib/utils/cn.ts";
import { CountedNumber, Fold, fieldText, usePreviewSum } from "../setup-parts.tsx";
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
