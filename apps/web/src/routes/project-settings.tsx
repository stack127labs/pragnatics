// /p/SLUG/settings: the project's settings, after Supabase Studio's
// project settings page. The General tab (Members is project-members.tsx): a "General" card (name,
// time zone and week start; type and ID read-only), "Page addresses" (website projects: how visits are filed under
// pages, lib/page-rules.ts) and a "Danger zone" alert (delete, admins only).
//
//   PATCH  /api/projects/ID  { name?, timeZone?, weekStart?, rawKeepMonths? }
//          → { id, name, type, timeZone, weekStart, rawKeepMonths, notes }  (admin or manager)
//   GET    /api/projects/ID/raw-data/estimate → RawDataEstimate  (admin or manager)
//   GET    /api/projects/ID/page-rules  → PageRulesAnswer
//   PATCH  /api/projects/ID/page-rules  { changed rules } → PageRulesAnswer (managers of
//          every project that uses its connectors, or an admin)
//   DELETE /api/projects/ID            → { ok: true }                  (admin)

import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { Check, CircleAlert, Copy, Trash2 } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useId, useState } from "react";
import { InfoTip } from "../components/report/InfoTip.tsx";
import { APP_NAME } from "../components/shell/brand.tsx";
import { TimeZoneField } from "../components/time-zone-field.tsx";
import { api, type Project } from "../lib/api.ts";
import { shortConnectorNote } from "../lib/connectors.ts";
import { LOCALE } from "../lib/locale.ts";
import { meQuery } from "../lib/me.ts";
import { projectTypeLabel } from "../lib/nav.ts";
import {
  changedRules,
  fromDraft,
  type PageRulesAnswer,
  type PageRulesDraft,
  toDraft,
} from "../lib/page-rules.ts";
import {
  deleteText,
  diskWarningHere,
  weekChangeNote,
  zoneChangeNote,
} from "../lib/project-settings.ts";
import { projectsQuery, useProjects } from "../lib/projects.ts";
import { queryClient } from "../lib/query.ts";
import {
  dayText,
  estimateText,
  keptFromDay,
  type RawDataEstimate,
  removesData,
} from "../lib/raw-data.ts";
import { readableZone } from "../lib/time-zones.ts";
import { Button } from "../ui/supabase/src/components/Button/Button.tsx";
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "../ui/supabase/src/components/shadcn/ui/alert.tsx";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from "../ui/supabase/src/components/shadcn/ui/alert-dialog.tsx";
import { Card, CardContent, CardFooter } from "../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Input } from "../ui/supabase/src/components/shadcn/ui/input.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../ui/supabase/src/components/shadcn/ui/select.tsx";
import { cn } from "../ui/supabase/src/lib/utils/cn.ts";
import { FormError } from "./auth/parts.tsx";
import { Guide } from "./connectors/parts.tsx";
import { PageRulesFields } from "./page-rules-fields.tsx";
import { SectionTitle, SettingsPage } from "./settings-nav.tsx";

/** 16px text on phones, so iOS does not zoom into the field. */
const fieldText = "text-base md:text-sm";

export function ProjectSettings() {
  const { slug } = useParams({ strict: false });
  const project = useProjects().find((p) => p.slug === slug);
  const me = useQuery(meQuery).data;

  useEffect(() => {
    if (project) document.title = `Settings · ${project.name} · ${APP_NAME}`;
  }, [project]);

  if (!project) return null;
  const isAdmin = me?.isAdmin === true;
  const canEdit = isAdmin || project.role === "manager";

  return (
    <SettingsPage slug={project.slug} tab="general">
      <div className="flex flex-col gap-8 md:gap-10">
        <General key={project.id} project={project} canEdit={canEdit} />
        {project.type === "website" && (
          <PageAddresses key={`pages-${project.id}`} project={project} />
        )}
        {project.type === "website" && (
          <RawData
            key={`raw-${project.id}`}
            project={project}
            canEdit={canEdit}
            isAdmin={isAdmin}
          />
        )}
        <DangerZone project={project} canDelete={isAdmin} known={me !== undefined} />
      </div>
    </SettingsPage>
  );
}

/** Studio's horizontal form row: label left, control right (stacked on phones). */
function Row({
  label,
  htmlFor,
  description,
  children,
}: {
  label: string;
  htmlFor?: string;
  description?: ReactNode;
  children: ReactNode;
}) {
  return (
    <CardContent className="grid gap-2 text-sm md:grid-cols-12 md:gap-6">
      <div className="md:col-span-4 md:pt-1.5">
        {htmlFor ? (
          <label htmlFor={htmlFor} className="text-foreground-light">
            {label}
          </label>
        ) : (
          <span className="text-foreground-light">{label}</span>
        )}
      </div>
      <div className="flex min-w-0 flex-col gap-2 md:col-span-8">
        {children}
        {description && <div className="text-foreground-lighter leading-normal">{description}</div>}
      </div>
    </CardContent>
  );
}

/** A read-only value box. `stacked`: its children are lines, one under the other. */
function ReadOnly({
  children,
  mono,
  stacked,
}: {
  children: ReactNode;
  mono?: boolean;
  stacked?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex min-h-[34px] rounded-md border border-control bg-surface-200 px-3 py-1.5 text-foreground-light",
        stacked ? "flex-col items-start gap-2 leading-normal" : "items-center",
        mono && "font-mono text-xs",
      )}
    >
      {children}
    </div>
  );
}

/** The week starts the API takes (packages/core/src/range.ts, WEEK_STARTS). */
const WEEK_STARTS = [
  { value: 1, label: "Monday" },
  { value: 0, label: "Sunday" },
  { value: 6, label: "Saturday" },
] as const;
type WeekStart = (typeof WEEK_STARTS)[number]["value"];

function General({ project, canEdit }: { project: Project; canEdit: boolean }) {
  const nameId = useId();
  const weekId = useId();
  const [name, setName] = useState(project.name);
  const [timeZone, setTimeZone] = useState(project.timeZone);
  const [weekStart, setWeekStart] = useState<WeekStart>(project.weekStart ?? 1);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [saved, setSaved] = useState<string[] | null>(null);
  const trimmed = name.trim();
  const changes: Record<string, unknown> = {};
  if (trimmed !== "" && trimmed !== project.name) changes.name = trimmed;
  if (timeZone !== project.timeZone) changes.timeZone = timeZone;
  if (weekStart !== (project.weekStart ?? 1)) changes.weekStart = weekStart;
  const changed = Object.keys(changes).length > 0;

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!changed || !canEdit) return;
    setBusy(true);
    setFailed(null);
    setSaved(null);
    try {
      const updated = await api<
        Pick<Project, "id" | "name" | "type" | "timeZone" | "weekStart"> & { notes?: string[] }
      >(`/projects/${encodeURIComponent(project.id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(changes),
      });
      // Show the new settings in the sidebar and switcher at once, then refetch.
      queryClient.setQueryData(projectsQuery.queryKey, (old) =>
        old
          ? {
              projects: old.projects.map((p) =>
                p.id === updated.id
                  ? {
                      ...p,
                      name: updated.name,
                      timeZone: updated.timeZone,
                      weekStart: updated.weekStart,
                    }
                  : p,
              ),
            }
          : old,
      );
      void queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey });
      // Every answer in another time zone or week start is out of date.
      if (changes.timeZone !== undefined || changes.weekStart !== undefined)
        void queryClient.invalidateQueries();
      setName(updated.name);
      setTimeZone(updated.timeZone);
      setWeekStart((updated.weekStart ?? 1) as WeekStart);
      setSaved(updated.notes ?? []);
    } catch (error) {
      setFailed((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const pending = [
    changes.timeZone !== undefined ? zoneChangeNote(project) : null,
    changes.weekStart !== undefined ? weekChangeNote(project) : null,
  ].filter((n): n is string => n !== null);

  return (
    <section aria-labelledby={`${nameId}-title`}>
      <SectionTitle>
        <span id={`${nameId}-title`}>General</span>
      </SectionTitle>
      <form noValidate onSubmit={save}>
        <Card>
          {failed && (
            <CardContent>
              <FormError title="Could not save the project" message={failed} />
            </CardContent>
          )}
          <Row
            label="Project name"
            htmlFor={nameId}
            description={canEdit ? undefined : "Only admins and managers can change this project."}
          >
            <Input
              id={nameId}
              value={name}
              maxLength={100}
              disabled={!canEdit || busy}
              onChange={(e) => {
                setName(e.target.value);
                setSaved(null);
              }}
              className={fieldText}
            />
          </Row>
          <Row label="Type" description="The type can't be changed.">
            <ReadOnly>{projectTypeLabel(project.type)}</ReadOnly>
          </Row>
          <Row label="Time zone" description="Days and charts in this project follow it.">
            {canEdit ? (
              <TimeZoneField
                value={timeZone}
                onChange={(zone) => {
                  setTimeZone(zone);
                  setSaved(null);
                }}
                disabled={busy}
                hideLabel
                help={null}
              />
            ) : (
              <ReadOnly>{readableZone(project.timeZone)}</ReadOnly>
            )}
          </Row>
          <Row label="Weeks start on" htmlFor={`${weekId}-trigger`}>
            <Select
              value={String(weekStart)}
              onValueChange={(v) => {
                setWeekStart(Number(v) as WeekStart);
                setSaved(null);
              }}
              disabled={!canEdit || busy}
            >
              <SelectTrigger id={`${weekId}-trigger`} className={cn("w-full", fieldText)}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {WEEK_STARTS.map((w) => (
                  <SelectItem key={w.value} value={String(w.value)}>
                    {w.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Row>
          <Row label="Project ID">
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <ReadOnly mono>
                  <span className="truncate">{project.id}</span>
                </ReadOnly>
              </div>
              <CopyButton text={project.id} />
            </div>
          </Row>
          {canEdit && (
            <CardFooter className="flex-col-reverse items-stretch gap-3 border-t md:flex-row md:items-center md:justify-end">
              {saved && (
                <p
                  role="status"
                  className="flex items-center justify-center gap-1.5 text-sm text-foreground-light"
                >
                  <Check size={14} className="text-brand-600" /> Saved
                </p>
              )}
              <Button
                type="submit"
                variant="primary"
                size="medium"
                loading={busy}
                disabled={!changed || busy}
                className="w-full md:w-auto"
              >
                Save
              </Button>
            </CardFooter>
          )}
          {(pending.length > 0 || (saved && saved.length > 0)) && (
            // Below Save, so the button stays where it is.
            <CardContent className="border-t">
              <Alert>
                <CircleAlert size={16} />
                <AlertTitle>{saved ? "What changed" : "When you save"}</AlertTitle>
                <AlertDescription>
                  {(saved ?? pending).map((n) => (
                    <p key={n}>{n}</p>
                  ))}
                </AlertDescription>
              </Alert>
            </CardContent>
          )}
        </Card>
      </form>
    </section>
  );
}

/** How visits are filed under pages: the project's page rules, for all its website connectors. */
function PageAddresses({ project }: { project: Project }) {
  const titleId = useId();
  const path = `/projects/${encodeURIComponent(project.id)}/page-rules`;
  const answer = useQuery({
    queryKey: ["page-rules", project.id],
    queryFn: () => api<PageRulesAnswer>(path),
  });
  const [draft, setDraft] = useState<PageRulesDraft | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const data = answer.data;
  const current = draft ?? (data ? toDraft(data.rules) : null);
  const changes = data && current ? changedRules(data.rules, fromDraft(current)) : {};
  const changed = Object.keys(changes).length > 0;
  const hasConnectors = (data?.connectors.length ?? 0) > 0;
  const canEdit = data?.canChange === true && hasConnectors;
  const recounting = data?.connectors.filter((c) => c.recount) ?? [];

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!changed || !canEdit) return;
    setBusy(true);
    setFailed(null);
    setSaved(false);
    try {
      const next = await api<PageRulesAnswer>(path, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(changes),
      });
      queryClient.setQueryData(["page-rules", project.id], next);
      setDraft(null);
      setSaved(true);
    } catch (error) {
      setFailed((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby={titleId}>
      <SectionTitle>
        <span id={titleId}>Page addresses</span>
      </SectionTitle>
      <form noValidate onSubmit={save}>
        <Card>
          <CardContent className="flex flex-col gap-4 text-sm">
            <p className="text-foreground-lighter leading-normal">
              How visits are filed under pages for all website connectors.
              <InfoTip label="About page addresses" className="ml-1 align-middle">
                After a change, stored visits are counted again. Days copied without a hostname or
                query string still follow the case and slash rules.
              </InfoTip>
            </p>
            {failed && <FormError title="Could not save the page addresses" message={failed} />}
            {answer.isError && (
              <FormError
                title="Could not load the page addresses"
                message={(answer.error as Error).message}
              />
            )}
            {current && (
              <PageRulesFields
                draft={current}
                onChange={(next) => {
                  setDraft(next);
                  setSaved(false);
                }}
                disabled={!canEdit || busy}
              />
            )}
            {data && !hasConnectors && (
              <p className="text-foreground-lighter leading-normal">
                These are filled in from the project's first website connector, and can be changed
                after.{" "}
                <Link
                  to="/p/$slug/settings/connectors/new"
                  params={{ slug: project.slug }}
                  className="text-foreground underline underline-offset-4"
                >
                  Add a connector
                </Link>
              </p>
            )}
            {data && hasConnectors && !data.canChange && data.reason && (
              <p className="text-foreground-lighter leading-normal">{data.reason}</p>
            )}
            {recounting.map((c) => (
              <p key={c.id} role="status" className="text-foreground-light leading-normal">
                {c.name}: counting stored visits again with these rules
                {c.recount?.error ? ` (last try stopped: ${c.recount.error}; it tries again)` : ""}.
              </p>
            ))}
            {data?.notes.map((note) => {
              const said = shortConnectorNote(note);
              return (
                <p key={note} className="text-xs text-foreground-lighter leading-normal">
                  {said.short}
                  <InfoTip label="More details" className="ml-1 align-middle">
                    {said.detail}
                  </InfoTip>
                </p>
              );
            })}
          </CardContent>
          {canEdit && (
            <CardFooter className="flex-col-reverse items-stretch gap-3 border-t md:flex-row md:items-center md:justify-end">
              {saved && (
                <p
                  role="status"
                  className="flex items-center justify-center gap-1.5 text-sm text-foreground-light"
                >
                  <Check size={14} className="text-brand-600" /> Saved
                </p>
              )}
              <Button
                type="submit"
                variant="primary"
                size="medium"
                loading={busy}
                disabled={!changed || busy}
                className="w-full md:w-auto"
              >
                Save
              </Button>
            </CardFooter>
          )}
        </Card>
      </form>
    </section>
  );
}

export function CopyButton({ text, label = "Copy project ID" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <Button
      type="button"
      variant="default"
      size="small"
      className="h-[34px] w-[34px] shrink-0 px-0"
      aria-label={copied ? "Copied" : label}
      title={copied ? "Copied" : label}
      icon={copied ? <Check className="text-brand-600" /> : <Copy />}
      onClick={() => {
        navigator.clipboard?.writeText(text).then(
          () => setCopied(true),
          () => {},
        );
      }}
    />
  );
}

/** How long raw rows can be kept ("all": for good). The API takes 3 to 120 months. */
const KEEP_CHOICES = [
  { value: "all", label: "Keep everything" },
  { value: "60", label: "5 years" },
  { value: "36", label: "3 years" },
  { value: "24", label: "2 years" },
  { value: "12", label: "1 year" },
  { value: "6", label: "6 months" },
] as const;

/**
 * What a month whose raw rows are removed loses, as the worker saves it
 * (packages/sync/src/retention.ts).
 */
const RAW_DATA_LOST = [
  "Hourly charts.",
  "Event properties and visit paths.",
  "Lists of exit pages, referrers, page titles, hostnames, screens, languages, and campaign content and terms.",
  "Page lists filtered by entry page or by event, and filter combinations no saved list covers.",
  "Exact visits for several pages together. A page group, or a filter matching several pages, is shown as at least and at most (one visit can see two of its pages).",
  "Exact visitors for ranges other than one day, week or month. These are shown as at least and at most.",
  "Splitting pages again. Later page address changes can only join saved pages; joined pages' visitors in a saved week or month are shown as at least and at most.",
  'Every page per day. Each day keeps its 1,000 most viewed pages and entry pages; the rest become one "other" line, and totals stay exact. Whole months still list every page. Other ranges and day or week charts show a page outside a day\'s top 1,000 as at least.',
  "Every page per week. Week visitors are kept for each week's 5,000 pages with the most visitors, and only for the project's week start at the time. Other weeks are shown as at least and at most.",
];

/** GET /api/storage (admins). */
interface Storage {
  freeBytes: number | null;
  totalBytes: number | null;
  databaseBytes: number | null;
  low: boolean;
  warning: string | null;
}

/**
 * How long the project's website connectors keep raw rows (single pageviews,
 * events and their details), and, for admins, a warning when the server's
 * disk is low. Managers and admins can change it.
 */
function RawData({
  project,
  canEdit,
  isAdmin,
}: {
  project: Project;
  canEdit: boolean;
  isAdmin: boolean;
}) {
  const titleId = useId();
  const keepId = useId();
  const kept = project.rawKeepMonths == null ? "all" : String(project.rawKeepMonths);
  const [keep, setKeep] = useState<string>(kept);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [saved, setSaved] = useState<string[] | null>(null);
  // Asked before a choice that removes raw rows kept now.
  const [confirming, setConfirming] = useState(false);
  const storage = useQuery({
    queryKey: ["storage"],
    queryFn: () => api<Storage>("/storage"),
    enabled: isAdmin,
    retry: false,
  });
  // What a limit does to disk space (from each connector's newest whole month).
  const estimate = useQuery({
    queryKey: ["raw-data-estimate", project.id],
    queryFn: () =>
      api<RawDataEstimate>(`/projects/${encodeURIComponent(project.id)}/raw-data/estimate`),
    enabled: canEdit,
    retry: false,
    staleTime: 10 * 60_000,
  });
  const space = estimate.data
    ? estimateText(estimate.data, LOCALE)
    : estimate.isError
      ? ["Could not work out the disk space a limit saves."]
      : ["Working out the disk space a limit saves…"];
  const changed = keep !== kept;
  // A choice the list doesn't have (set from the API): shown as it is.
  const choices = KEEP_CHOICES.some((c) => c.value === kept)
    ? KEEP_CHOICES
    : [...KEEP_CHOICES, { value: kept, label: `${kept} months` }];

  const removes = removesData(kept, keep);
  const removedBefore = keep === "all" ? null : keptFromDay(Number(keep), project.timeZone);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!changed || !canEdit || busy) return;
    if (removes) setConfirming(true);
    else void save();
  };

  const save = async () => {
    setConfirming(false);
    setBusy(true);
    setFailed(null);
    setSaved(null);
    try {
      const updated = await api<Pick<Project, "id" | "rawKeepMonths"> & { notes?: string[] }>(
        `/projects/${encodeURIComponent(project.id)}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ rawKeepMonths: keep === "all" ? null : Number(keep) }),
        },
      );
      queryClient.setQueryData(projectsQuery.queryKey, (old) =>
        old
          ? {
              projects: old.projects.map((p) =>
                p.id === updated.id ? { ...p, rawKeepMonths: updated.rawKeepMonths } : p,
              ),
            }
          : old,
      );
      void queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey });
      setSaved(updated.notes ?? []);
    } catch (error) {
      setFailed((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const disk = storage.data;
  const gb = (n: number) => `${(n / 1024 ** 3).toFixed(1)} GB`;
  return (
    <section aria-labelledby={titleId}>
      <SectionTitle>
        <span id={titleId}>Raw data</span>
      </SectionTitle>
      <form noValidate onSubmit={submit}>
        <Card>
          {disk?.warning && (
            <CardContent>
              <Alert variant="warning">
                <CircleAlert size={16} />
                <AlertTitle>Low disk space</AlertTitle>
                <AlertDescription>{diskWarningHere(disk.warning)}</AlertDescription>
              </Alert>
            </CardContent>
          )}
          {failed && (
            <CardContent>
              <FormError title="Could not save" message={failed} />
            </CardContent>
          )}
          <Row
            label="Keep raw data"
            htmlFor={`${keepId}-trigger`}
            description={
              <span className="flex flex-col gap-2">
                <span>
                  Single pageviews and events. Totals and main lists are saved before a month is
                  removed.
                  <InfoTip label="About raw data retention" className="ml-1 align-middle">
                    A connector shared with another project keeps the longest period any project
                    asks for. Saved days keep the time zone they were saved in.
                  </InfoTip>
                </span>
                <Guide title="What removed months lose">
                  <ul className="list-disc pl-4">
                    {RAW_DATA_LOST.map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                  </ul>
                </Guide>
              </span>
            }
          >
            <Select
              value={keep}
              onValueChange={(v) => {
                setKeep(v);
                setSaved(null);
              }}
              disabled={!canEdit || busy}
            >
              <SelectTrigger id={`${keepId}-trigger`} className={cn("w-full", fieldText)}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {choices.map((c) => (
                  <SelectItem key={c.value} value={c.value}>
                    {c.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Row>
          {canEdit && (
            <Row label="Disk space">
              <ReadOnly stacked>
                {space.map((line) => (
                  <p key={line}>{line}</p>
                ))}
              </ReadOnly>
            </Row>
          )}
          {isAdmin && disk && disk.freeBytes !== null && disk.totalBytes !== null && (
            <Row label="Disk">
              <ReadOnly>
                {gb(disk.freeBytes)} free of {gb(disk.totalBytes)}
                {disk.databaseBytes !== null ? ` · database ${gb(disk.databaseBytes)}` : ""}
              </ReadOnly>
            </Row>
          )}
          {canEdit && (
            <CardFooter className="flex-col-reverse items-stretch gap-3 border-t md:flex-row md:items-center md:justify-end">
              {saved && (
                <p
                  role="status"
                  className="flex items-center justify-center gap-1.5 text-sm text-foreground-light"
                >
                  <Check size={14} className="text-brand-600" /> Saved
                </p>
              )}
              <Button
                type="submit"
                variant="primary"
                size="medium"
                loading={busy}
                disabled={!changed || busy}
                className="w-full md:w-auto"
              >
                Save
              </Button>
            </CardFooter>
          )}
          {saved && saved.length > 0 && (
            // Below Save, so the button stays where it is.
            <CardContent className="border-t text-sm text-foreground-light">
              {saved.map((n) => (
                <p key={n}>{n}</p>
              ))}
            </CardContent>
          )}
        </Card>
      </form>
      {removedBefore && (
        <AlertDialog open={confirming} onOpenChange={setConfirming}>
          <AlertDialogContent
            size="medium"
            // A bottom sheet on phones (the shell's pattern), centred from sm up.
            className="rounded-t-lg pb-(--safe-bottom) sm:pb-0"
            dialogOverlayProps={{ className: "place-items-end py-0 sm:place-items-center sm:py-8" }}
          >
            <AlertDialogTitle>
              Remove raw data before {dayText(removedBefore, LOCALE)}?
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="flex flex-col gap-3 text-sm">
                <p>
                  From the worker's next run, the raw data of every day before{" "}
                  {dayText(removedBefore, LOCALE)} is saved as daily totals and then removed: single
                  pageviews, events and event details. Removed rows can't be brought back, also if
                  you keep everything again later.
                </p>
                {space.map((line, i) => (
                  // No space saving here: said first and plainly.
                  <p
                    key={line}
                    className={
                      i === 0 && estimate.data?.saves === false
                        ? "font-medium text-foreground"
                        : undefined
                    }
                  >
                    {line}
                  </p>
                ))}
                <p>Lost for good for those months:</p>
                <ul className="list-disc pl-4">
                  {RAW_DATA_LOST.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </div>
            </AlertDialogDescription>
            <AlertDialogFooter>
              <AlertDialogCancel className="h-10 sm:h-auto">Cancel</AlertDialogCancel>
              <Button
                type="button"
                variant="danger"
                className="h-10 sm:h-auto"
                onClick={() => void save()}
              >
                Remove older raw data
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </section>
  );
}

function DangerZone({
  project,
  canDelete,
  known,
}: {
  project: Project;
  canDelete: boolean;
  /** /api/me has loaded, so `canDelete` is the real answer. */
  known: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <section>
      <SectionTitle>Danger zone</SectionTitle>
      <Alert variant="destructive">
        <CircleAlert />
        <AlertTitle>Deleting a project is permanent</AlertTitle>
        <AlertDescription className="flex flex-col gap-3">
          <p className="text-foreground-light leading-normal">{deleteText(project).zone}</p>
          {canDelete ? (
            <div>
              <Button
                type="button"
                variant="danger"
                size="medium"
                icon={<Trash2 />}
                className="w-full md:w-auto"
                onClick={() => setOpen(true)}
              >
                Delete project
              </Button>
            </div>
          ) : known ? (
            <p className="text-foreground-lighter">Only an admin can delete a project.</p>
          ) : null}
        </AlertDescription>
      </Alert>
      {canDelete && <DeleteDialog project={project} open={open} onOpenChange={setOpen} />}
    </section>
  );
}

function DeleteDialog({
  project,
  open,
  onOpenChange,
}: {
  project: Project;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const navigate = useNavigate();
  const inputId = useId();
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const matches = typed.trim() === project.name.trim();

  useEffect(() => {
    if (open) {
      setTyped("");
      setFailed(null);
    }
  }, [open]);

  const remove = async (event: FormEvent) => {
    event.preventDefault();
    if (!matches || busy) return;
    setBusy(true);
    setFailed(null);
    try {
      await api<{ ok: true }>(`/projects/${encodeURIComponent(project.id)}`, {
        method: "DELETE",
      });
      // Drop it from the list first, so "/" does not send the person back here.
      queryClient.setQueryData(projectsQuery.queryKey, (old) =>
        old ? { projects: old.projects.filter((p) => p.id !== project.id) } : old,
      );
      void queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey });
      await navigate({ to: "/", replace: true });
    } catch (error) {
      setFailed((error as Error).message);
      setBusy(false);
    }
  };

  return (
    <AlertDialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <AlertDialogContent
        size="medium"
        // A bottom sheet on phones (the shell's pattern), centred from sm up.
        className="rounded-t-lg pb-(--safe-bottom) sm:pb-0"
        dialogOverlayProps={{ className: "place-items-end py-0 sm:place-items-center sm:py-8" }}
      >
        <form noValidate onSubmit={remove}>
          <AlertDialogTitle>Delete {project.name}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="flex flex-col gap-4">
              <Alert variant="destructive">
                <CircleAlert />
                <AlertTitle>This is permanent and can't be undone</AlertTitle>
                <AlertDescription>{deleteText(project).dialog}</AlertDescription>
              </Alert>
              <FormError title="Could not delete the project" message={failed} />
              <div className="flex flex-col gap-2">
                <label htmlFor={inputId} className="text-foreground-light">
                  Type <span className="font-medium text-foreground">{project.name}</span> to
                  confirm.
                </label>
                <Input
                  id={inputId}
                  value={typed}
                  autoComplete="off"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  disabled={busy}
                  onChange={(e) => setTyped(e.target.value)}
                  className={fieldText}
                />
              </div>
            </div>
          </AlertDialogDescription>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy} className="h-10 sm:h-auto">
              Cancel
            </AlertDialogCancel>
            <Button
              type="submit"
              variant="danger"
              loading={busy}
              disabled={!matches || busy}
              className="h-10 sm:h-auto"
            >
              Delete this project
            </Button>
          </AlertDialogFooter>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  );
}
