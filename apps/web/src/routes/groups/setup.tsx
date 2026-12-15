// The page group setup pop-up: one dialog for New group and Edit (owner's
// approved mockup, 2026-12-05). Home has the name, the big number (the whole
// group as the draft would make it, with its pageviews in the last 30 days),
// "Pages come from" (what feeds the group, one row each with its own count,
// Edit and ✕) and the ways to add pages (Path rule, Sitemap, Paste a list,
// Upload a file, API). A way opens its own screen (setup-methods.tsx) and
// comes back home. Nothing is saved until Create group or Save, which turn
// the draft into API calls (lib/group-setup.ts: planSave, runSave); a call
// that fails keeps the pop-up open with the API's message, and pressing the
// button again sends only what is left. Opening API on a new group makes the
// group first (its code needs the real IDs); Cancel then offers to delete it.
//
// Phones: the pop-up fills the screen. The number block, the footer buttons
// and the way rows keep their places as counts load.

import { useQuery } from "@tanstack/react-query";
import {
  Braces,
  ClipboardPaste,
  FileUp,
  type LucideIcon,
  Map as MapIcon,
  Slash,
  X,
} from "lucide-react";
import { useId, useState } from "react";
import { Note } from "../../components/dashboard/Note.tsx";
import type { Project } from "../../lib/api.ts";
import {
  draftFromGroup,
  emptyDraft,
  type GroupDraft,
  hasWays,
  MAX_PREVIEW_PAGES,
  pagesText,
  pasteFromListed,
  planSave,
  removeRow,
  replaceRules,
  rowBodies,
  rowText,
  runSave,
  type SaveApi,
  type SitemapDraft,
  type Source,
  type SourceRow,
  sameSitemap,
  sourceRows,
  totalBodies,
} from "../../lib/group-setup.ts";
import {
  count,
  type GroupRule,
  groupApi,
  groupsQuery,
  nameError,
  type PageGroup,
  refreshGroups,
  sameRule,
  sitemapOptions,
  sitemapsQuery,
  siteSitemapsQuery,
} from "../../lib/page-groups.ts";
import { queryClient } from "../../lib/query.ts";
import { Button } from "../../ui/supabase/src/components/Button/Button.tsx";
import { Dialog, DialogContent } from "../../ui/supabase/src/components/shadcn/ui/dialog.tsx";
import { Input } from "../../ui/supabase/src/components/shadcn/ui/input.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { ConfirmDialog } from "../account-parts.tsx";
import { FormError } from "../auth/parts.tsx";
import {
  ApiScreen,
  ExcludeScreen,
  FileScreen,
  FOOT_BUTTON,
  FOOT_SMALL,
  Frame,
  ListedScreen,
  PasteScreen,
  PathScreen,
  SitemapScreen,
} from "./setup-methods.tsx";
import {
  BigNumber,
  CountedNumber,
  fieldText,
  type PreviewState,
  SectionLabel,
  usePreviewSum,
} from "./setup-parts.tsx";

type Screen =
  | { to: "home" }
  | { to: "path"; editing: GroupRule | null }
  | { to: "exclude" }
  | { to: "sitemap"; editing: SitemapDraft | null }
  | { to: "paste"; start: string[] | null }
  | { to: "file" }
  | { to: "api" }
  | { to: "listed"; source: Source };

type Method = "path" | "sitemap" | "paste" | "file" | "api";

const METHODS: { id: Method; icon: LucideIcon; title: string; line: string; tag?: string }[] = [
  {
    id: "path",
    icon: Slash,
    title: "Path rule",
    line: "Starts with, ends with or contains",
    tag: "auto updates",
  },
  {
    id: "sitemap",
    icon: MapIcon,
    title: "Sitemap",
    line: "Every page in a sitemap file",
    tag: "auto updates",
  },
  { id: "paste", icon: ClipboardPaste, title: "Paste a list", line: "URLs or paths, one per line" },
  { id: "file", icon: FileUp, title: "Upload a file", line: "CSV or TXT of URLs" },
  { id: "api", icon: Braces, title: "API", line: "Your script sends pages", tag: "auto updates" },
];

/** The calls a save makes, with the API's own functions. */
const saveApi: SaveApi = groupApi;

export function GroupSetup({
  project,
  group,
  open,
  onOpenChange,
  onCreated,
  onDeleted,
}: {
  project: Project;
  /** Edit this group; null: New group. */
  group: PageGroup | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** After Create group: the new group's ID. */
  onCreated?: (groupId: string) => void;
  /** After Delete group. */
  onDeleted?: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onOpenChange(false)}>
      {open && (
        <Setup
          key={group?.id ?? "new"}
          project={project}
          group={group}
          onClose={() => onOpenChange(false)}
          onCreated={onCreated}
          onDeleted={onDeleted}
        />
      )}
    </Dialog>
  );
}

function Setup({
  project,
  group,
  onClose,
  onCreated,
  onDeleted,
}: {
  project: Project;
  group: PageGroup | null;
  onClose: () => void;
  onCreated?: (groupId: string) => void;
  onDeleted?: () => void;
}) {
  const isNew = group === null;
  const [draft, setDraft] = useState<GroupDraft>(() =>
    group ? draftFromGroup(group) : emptyDraft(),
  );
  const [screen, setScreen] = useState<Screen>({ to: "home" });
  // The saved group: the one being edited, or one this pop-up made (API, or a save that stopped halfway).
  const [savedId, setSavedId] = useState<string | null>(group?.id ?? null);
  // What this pop-up saved, and when: a save plans against it until the
  // groups are read again, so a failed read never re-sends what went through.
  const [base, setBase] = useState<{ group: PageGroup; at: number } | null>(null);
  const groups = useQuery(groupsQuery(project.id));
  const cached = savedId ? (groups.data?.groups.find((g) => g.id === savedId) ?? null) : null;
  const saved =
    base && base.group.id === savedId && (!cached || groups.dataUpdatedAt <= base.at)
      ? base.group
      : (cached ?? (savedId && group?.id === savedId ? group : null));
  const sitemaps = useQuery(sitemapsQuery(project.id));
  const siteSitemaps = useQuery(siteSitemapsQuery(project.id));
  const [nameErr, setNameErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [askDelete, setAskDelete] = useState(false);
  const [askDiscard, setAskDiscard] = useState(false);

  const name = draft.name.trim() || (isNew ? "New group" : (group?.name ?? ""));
  const home = () => setScreen({ to: "home" });
  const made = isNew && savedId !== null;

  const cancel = () => {
    if (busy) return;
    if (made) return setAskDiscard(true);
    onClose();
  };

  const save = async () => {
    const bad = nameError(draft.name);
    setNameErr(bad);
    // A new group needs a way in; Edit may take every way off.
    if (bad || busy || (isNew && !hasWays(saved, draft))) return;
    setBusy(true);
    setError(null);
    const steps = planSave(saved, draft);
    const result = await runSave(saveApi, project.id, saved, steps, draft, (done, total) =>
      setProgress(total > 2 ? `Saving ${done} of ${total}…` : null),
    );
    if (result.groupId) setSavedId(result.groupId);
    if (result.saved) setBase({ group: result.saved, at: Date.now() });
    setDraft(result.draft);
    await refreshGroups(project.id);
    setProgress(null);
    setBusy(false);
    if (result.error) return setError(result.error);
    onClose();
    if (isNew && result.groupId) onCreated?.(result.groupId);
  };

  // API on a new group: the group is made first, so its code has the real IDs.
  const openApi = async () => {
    if (savedId) return setScreen({ to: "api" });
    const bad = nameError(draft.name);
    setNameErr(bad);
    if (bad) return;
    setBusy(true);
    setError(null);
    try {
      const name = draft.name.trim();
      const made = await groupApi.create(project.id, name);
      setSavedId(made.id);
      setBase({ group: { id: made.id, name, rules: [], pages: {} }, at: Date.now() });
      await refreshGroups(project.id);
      setScreen({ to: "api" });
    } catch (e) {
      setError(`Making the group: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const openMethod = (m: Method) => {
    setError(null);
    if (m === "api") return void openApi();
    if (m === "path") return setScreen({ to: "path", editing: null });
    if (m === "sitemap") return setScreen({ to: "sitemap", editing: null });
    if (m === "paste") return setScreen({ to: "paste", start: null });
    setScreen({ to: "file" });
  };

  const editRow = (row: SourceRow) => {
    setError(null);
    if (row.kind === "rule") return setScreen({ to: "path", editing: row.rule });
    if (row.kind === "sitemap")
      return setScreen({
        to: "sitemap",
        editing: {
          value: row.value,
          ...(row.refreshHours !== undefined ? { refreshHours: row.refreshHours } : {}),
        },
      });
    if (row.kind === "exclude") return setScreen({ to: "exclude" });
    if (row.kind === "breadcrumb") return; // read only (alpha)
    if (row.source === "import") return void openApi();
    if (row.source === "manual" && !(saved?.pages.manual ?? 0))
      return setScreen({ to: "paste", start: draft.pages });
    setScreen({ to: "listed", source: row.source });
  };

  const methodProps = { project, savedId, draft, name, onBack: home };
  const hostnames = project.hostnames ?? [];
  const noDomains = hostnames.length === 0;

  return (
    <DialogContent
      size="medium"
      hideClose
      aria-describedby={undefined}
      onEscapeKeyDown={(e) => {
        // Escape on a method screen goes back home; on home it cancels.
        e.preventDefault();
        if (screen.to !== "home") home();
        else cancel();
      }}
      onInteractOutside={(e) => {
        e.preventDefault();
        if (screen.to === "home") cancel();
      }}
      className="flex h-dvh max-h-dvh flex-col overflow-hidden outline-none sm:h-[min(46rem,calc(100dvh-4rem))] sm:rounded-lg"
      dialogOverlayProps={{ className: "py-0 sm:py-8" }}
    >
      {screen.to === "home" ? (
        <Home
          project={project}
          isNew={isNew}
          saved={saved}
          savedId={savedId}
          draft={draft}
          onDraft={setDraft}
          nameErr={nameErr}
          onName={(v) => {
            setDraft({ ...draft, name: v });
            setNameErr(null);
          }}
          noDomains={noDomains}
          busy={busy}
          progress={progress}
          error={error}
          onMethod={openMethod}
          onEdit={editRow}
          onCancel={cancel}
          onSave={() => void save()}
          onDelete={() => setAskDelete(true)}
        />
      ) : screen.to === "path" ? (
        <PathScreen
          {...methodProps}
          editing={screen.editing}
          onDone={(rules, excludes) => {
            setDraft({
              ...draft,
              includes: replaceRules(
                draft.includes,
                screen.editing ? [screen.editing] : [],
                rules,
                sameRule,
              ),
              excludes,
            });
            home();
          }}
        />
      ) : screen.to === "exclude" ? (
        <ExcludeScreen
          {...methodProps}
          onDone={(excludes) => {
            setDraft({ ...draft, excludes });
            home();
          }}
        />
      ) : screen.to === "sitemap" ? (
        <SitemapScreen
          {...methodProps}
          sitemaps={
            sitemaps.isPending && siteSitemaps.isPending
              ? undefined
              : sitemapOptions(sitemaps.data, siteSitemaps.data, project.hostnames)
          }
          editing={screen.editing}
          onDone={(next, excludes) => {
            setDraft({
              ...draft,
              sitemaps: replaceRules(
                draft.sitemaps,
                screen.editing ? [screen.editing] : [],
                [next],
                (a, b) => sameSitemap(a.value, b.value),
              ),
              excludes,
            });
            home();
          }}
        />
      ) : screen.to === "paste" ? (
        <PasteScreen
          {...methodProps}
          start={screen.start}
          onDone={(pages) => {
            const next = screen.start ? pages : [...new Set([...draft.pages, ...pages])];
            setDraft({ ...draft, pages: next });
            home();
          }}
        />
      ) : screen.to === "file" ? (
        <FileScreen
          {...methodProps}
          onDone={(pages) => {
            setDraft({ ...draft, pages: [...new Set([...draft.pages, ...pages])] });
            home();
          }}
        />
      ) : screen.to === "api" ? (
        <ApiScreen
          {...methodProps}
          onDone={() => {
            const unlist = { ...draft.unlist };
            if (unlist.import === true) delete unlist.import;
            setDraft({ ...draft, api: true, unlist });
            home();
          }}
        />
      ) : (
        <ListedScreen
          {...methodProps}
          source={screen.source}
          onEditNew={(local) => {
            // Pages taken off there so far stay taken off.
            const next = pasteFromListed(local);
            setDraft(next.draft);
            setScreen({ to: "paste", start: next.start });
          }}
          onDone={(next) => {
            setDraft(next);
            home();
          }}
        />
      )}

      <ConfirmDialog
        open={askDelete}
        onClose={() => setAskDelete(false)}
        title={`Delete ${group?.name ?? "this group"}?`}
        body="The group, its rules and its list of pages are deleted. Pageviews stay; filters and links that use the group stop matching."
        action="Delete group"
        failedTitle="Could not delete the group"
        run={async () => {
          if (!savedId) return;
          await groupApi.remove(project.id, savedId);
          dropFromCache(project.id, savedId);
          onClose();
          onDeleted?.();
        }}
      />
      <ConfirmDialog
        open={askDiscard}
        onClose={() => setAskDiscard(false)}
        title="Delete this group?"
        body="The group is already saved, so its API code has real IDs. Delete it, or keep it and finish it later from Page groups."
        action="Delete group"
        cancel="Keep it"
        onCancel={onClose}
        failedTitle="Could not delete the group"
        run={async () => {
          if (!savedId) return;
          await groupApi.remove(project.id, savedId);
          dropFromCache(project.id, savedId);
          onClose();
        }}
      />
    </DialogContent>
  );
}

/** A deleted group leaves the cached list at once; the rest asks again. */
function dropFromCache(projectId: string, groupId: string) {
  queryClient.setQueryData(groupsQuery(projectId).queryKey, (old) =>
    old ? { ...old, groups: old.groups.filter((g) => g.id !== groupId) } : old,
  );
  void refreshGroups(projectId);
}

// ---------------------------------------------------------------------------
// Home
// ---------------------------------------------------------------------------

function Home({
  project,
  isNew,
  saved,
  savedId,
  draft,
  onDraft,
  nameErr,
  onName,
  noDomains,
  busy,
  progress,
  error,
  onMethod,
  onEdit,
  onCancel,
  onSave,
  onDelete,
}: {
  project: Project;
  isNew: boolean;
  saved: PageGroup | null;
  savedId: string | null;
  draft: GroupDraft;
  onDraft: (d: GroupDraft) => void;
  nameErr: string | null;
  onName: (v: string) => void;
  noDomains: boolean;
  busy: boolean;
  progress: string | null;
  error: string | null;
  onMethod: (m: Method) => void;
  onEdit: (row: SourceRow) => void;
  onCancel: () => void;
  onSave: () => void;
  onDelete: () => void;
}) {
  const id = useId();
  const rows = sourceRows(saved, draft);
  const ways = hasWays(saved, draft);
  const bodies = totalBodies(savedId, draft);
  const total = usePreviewSum(project.id, bodies, { keep: true, enabled: ways });
  const notes = total.counted?.notes ?? [];
  // A list over 50,000 pages (or 4 MB) is counted in parts, added up.
  const many = bodies.length > 1;

  return (
    <Frame
      title={isNew ? "New page group" : "Edit page group"}
      lead={
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${id}-name`} className="text-sm leading-4 text-foreground-light">
            Name
          </label>
          <Input
            id={`${id}-name`}
            autoComplete="off"
            maxLength={200}
            placeholder="Blog"
            value={draft.name}
            aria-invalid={nameErr ? true : undefined}
            aria-describedby={nameErr ? `${id}-name-error` : undefined}
            autoFocus={isNew}
            onChange={(e) => onName(e.target.value)}
            className={cn(fieldText, "h-10 md:h-[34px]")}
          />
        </div>
      }
      number={
        ways ? (
          <CountedNumber state={total} tone="total" />
        ) : (
          <BigNumber
            tone="total"
            value={0}
            aside={
              <>
                Add pages with
                <br />
                one or more ways below
              </>
            }
          />
        )
      }
      left={
        !isNew && (
          <Button
            type="button"
            variant="text"
            className={cn(FOOT_SMALL, "w-auto px-2 text-destructive hover:text-destructive")}
            disabled={busy}
            onClick={onDelete}
            aria-label="Delete group"
          >
            {/* "Delete" on phones, so the footer fits in 320px. */}
            <span className="sm:hidden">Delete</span>
            <span className="hidden sm:inline">Delete group</span>
          </Button>
        )
      }
      status={progress}
      right={
        <>
          <Button
            type="button"
            variant="default"
            className={FOOT_SMALL}
            disabled={busy}
            onClick={onCancel}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="primary"
            className={FOOT_BUTTON}
            loading={busy}
            disabled={isNew && !ways}
            onClick={onSave}
          >
            {isNew ? "Create group" : "Save"}
          </Button>
        </>
      }
    >
      {nameErr && (
        <p id={`${id}-name-error`} role="alert" className="mb-3 text-xs text-destructive">
          {nameErr}
        </p>
      )}
      {error && (
        <div className="mb-4">
          <FormError title="Not everything was saved" message={error} />
          <p className="mt-1.5 text-xs leading-4 text-foreground-lighter">
            What went through is saved. Press {isNew ? "Create group" : "Save"} again to send the
            rest.
          </p>
        </div>
      )}
      {rows.length > 0 && (
        <section aria-labelledby={`${id}-from`} className="mb-5">
          <SectionLabel id={`${id}-from`}>Pages come from</SectionLabel>
          <ul className="divide-y divide-default rounded-lg border border-default">
            {rows.map((row) => (
              <SourceLine
                key={row.id}
                project={project}
                savedId={savedId}
                draft={draft}
                row={row}
                onEdit={() => onEdit(row)}
                onRemove={() => onDraft(removeRow(draft, row))}
                disabled={busy}
              />
            ))}
          </ul>
          {many && (
            <Note look="quiet" className="mt-1.5">
              A list this long (over {count(MAX_PREVIEW_PAGES)} pages or 4 MB) is counted in parts:
              a page in two parts, or also matched by a rule or already listed, may count twice
              here. Saving counts it once.
            </Note>
          )}
        </section>
      )}
      <section aria-labelledby={`${id}-add`}>
        <SectionLabel id={`${id}-add`}>{rows.length ? "Add more pages" : "Add pages"}</SectionLabel>
        <ul className="flex flex-col gap-1.5">
          {METHODS.map((m) => {
            const off = m.id === "sitemap" && noDomains;
            return (
              <li key={m.id}>
                <button
                  type="button"
                  disabled={off || busy}
                  onClick={() => onMethod(m.id)}
                  className={cn(
                    "group flex w-full items-center gap-3 rounded-lg border border-default px-3 text-left transition-colors",
                    "hover:bg-surface-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted",
                    "disabled:cursor-default disabled:hover:bg-transparent",
                    rows.length ? "h-11" : "h-14",
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "grid h-7 w-7 shrink-0 place-items-center rounded-md bg-surface-200 text-foreground-light",
                      off && "opacity-50",
                    )}
                  >
                    <m.icon size={14} />
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span
                      className={cn(
                        "flex items-center gap-1.5 text-sm",
                        off ? "text-foreground-lighter" : "text-foreground",
                      )}
                    >
                      {m.title}
                      {m.tag && (
                        <span className="rounded-full border border-default px-1.5 text-[10.5px] leading-4 text-foreground-lighter">
                          {m.tag}
                        </span>
                      )}
                    </span>
                    {(off || !rows.length) && (
                      <span className="truncate text-xs text-foreground-lighter">
                        {off ? "Add a domain in Project settings first" : m.line}
                      </span>
                    )}
                  </span>
                  {!off && (
                    <span className="shrink-0 text-xs text-brand-600 group-disabled:opacity-50">
                      + Add
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      </section>
      {ways &&
        notes.map((n) => (
          <Note key={n} look="quiet" className="mt-3">
            {n}
          </Note>
        ))}
      {total.error && ways && (
        <Note look="quiet" className="mt-3">
          Couldn't count the pages: {total.error}
        </Note>
      )}
    </Frame>
  );
}

/** One "Pages come from" row: what it is, its own count, Edit and ✕. */
function SourceLine({
  project,
  savedId,
  draft,
  row,
  onEdit,
  onRemove,
  disabled,
}: {
  project: Project;
  savedId: string | null;
  draft: GroupDraft;
  row: SourceRow;
  onEdit: () => void;
  onRemove: () => void;
  disabled: boolean;
}) {
  const state = usePreviewSum(project.id, rowBodies(savedId, draft, row));
  const { text, value } = rowText(row, project.hostnames);
  const out = row.kind === "exclude";
  const words = value ? `${text} ${value}` : text;
  if (row.kind === "breadcrumb")
    // Read only for alpha (the site reader sets it from breadcrumb levels).
    // Spaces where Edit and ✕ are, so every row's count lines up.
    return (
      <li className="flex min-h-12 items-center gap-2 py-1 pr-1.5 pl-3 text-sm">
        <SourceText text={text} value={value} />
        <RowCount state={state} out={false} />
        <span aria-hidden className="h-9 w-11 shrink-0 md:h-7" />
        <span aria-hidden className="h-9 w-9 shrink-0 md:h-7 md:w-7" />
      </li>
    );
  return (
    <li className="flex min-h-12 items-center gap-2 py-1 pr-1.5 pl-3 text-sm">
      <SourceText text={text} value={value} />
      <RowCount state={state} out={out} />
      <Button
        type="button"
        variant="text"
        size="tiny"
        className="h-9 w-11 shrink-0 justify-center px-0 md:h-7"
        aria-label={`Edit ${words}`}
        disabled={disabled}
        onClick={onEdit}
      >
        Edit
      </Button>
      <Button
        type="button"
        variant="text"
        size="tiny"
        className="h-9 w-9 shrink-0 px-0 md:h-7 md:w-7"
        icon={<X />}
        aria-label={`Remove ${words}`}
        title="Remove when saved"
        disabled={disabled}
        onClick={onRemove}
      />
    </li>
  );
}

/**
 * What a "Pages come from" row is. On a wide screen one line ("Path starts
 * with /blog"); on a phone the value first, on up to two lines, and what it
 * is below it, so rows stay told apart however narrow the screen.
 */
export function SourceText({ text, value }: { text: string; value?: string }) {
  const words = value ? `${text} ${value}` : text;
  return (
    <span title={words} className="min-w-0 flex-1 text-foreground">
      {value ? (
        <span className="flex flex-col md:hidden">
          <span className="line-clamp-2 break-all font-mono text-xs leading-4">{value}</span>
          <span className="line-clamp-2 text-xs leading-4 text-foreground-lighter">{text}</span>
        </span>
      ) : (
        <span className="line-clamp-2 leading-5 md:hidden">{text}</span>
      )}
      <span className="hidden truncate md:block">
        {text} {value && <span className="font-mono text-xs">{value}</span>}
      </span>
    </span>
  );
}

/**
 * A row's count, in a fixed width: "396", "−14" (orange), "—" while counting.
 * While its sitemap file is still read, the count so far, faded.
 */
function RowCount({ state, out }: { state: PreviewState; out: boolean }) {
  const c = state.counted;
  const n = c ? (out ? c.excluded : c.pages) : null;
  const reading = !out && c?.reading;
  return (
    <span
      className={cn(
        "w-16 shrink-0 text-right text-xs tabular",
        out && n ? "text-warning-600" : "text-foreground-light",
        reading && "opacity-60",
      )}
      title={
        state.error ??
        (n === null
          ? undefined
          : out
            ? `Leaves out ${pagesText(n)}`
            : reading === "reading"
              ? `${pagesText(n)} so far: still reading the sitemap file`
              : reading === "busy"
                ? `${pagesText(n)} so far: waiting for the site reader`
                : pagesText(n))
      }
    >
      {n === null ? "—" : out && n ? `−${count(n)}` : count(n)}
    </span>
  );
}
