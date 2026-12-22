// The name with Rename, and showing a new name everywhere at once; also the field text size the settings fields share.

import { Check, Pencil } from "lucide-react";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { ApiError, api, type Connector, type Project } from "../../../lib/api.ts";
import {
  type ConnectorSettings,
  connectorPath,
  settingsQuery,
} from "../../../lib/connector-detail.ts";
import { connectorNameError } from "../../../lib/connector-name.ts";
import { connectorsQuery, json } from "../../../lib/connectors.ts";
import { projectsQuery } from "../../../lib/projects.ts";
import { queryClient } from "../../../lib/query.ts";
import { Button } from "../../../ui/supabase/src/components/Button/Button.tsx";
import { Input } from "../../../ui/supabase/src/components/shadcn/ui/input.tsx";
import { cn } from "../../../ui/supabase/src/lib/utils/cn.ts";

/** 16px text on phones, so iOS does not zoom into the field. */
export const fieldText = "text-base md:text-sm";

/**
 * The connector's name, and Rename for admins and managers: the row turns
 * into a field with Save and Cancel (Enter saves, Escape cancels). A shared
 * connector some project's people can't change (`canChange: false`) keeps
 * Rename greyed out with the API's reason under it. Viewers see the name only.
 */
export function NameField({
  project,
  connector: c,
  canEdit,
  settings,
}: {
  project: Project;
  connector: Connector;
  canEdit: boolean;
  settings: ConnectorSettings | undefined;
}) {
  const id = useId();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(c.name);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const renameButton = useRef<HTMLButtonElement>(null);
  const backToButton = useRef(false);
  const canRename = settings?.canChange === true;

  // After Save or Cancel, focus goes back to Rename.
  useEffect(() => {
    if (editing || !backToButton.current) return;
    backToButton.current = false;
    renameButton.current?.focus();
  }, [editing]);

  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), 6000);
    return () => clearTimeout(timer);
  }, [saved]);

  const start = () => {
    setDraft(c.name);
    setError(null);
    setSaved(false);
    setEditing(true);
  };

  const stop = () => {
    backToButton.current = true;
    setEditing(false);
    setError(null);
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const problem = connectorNameError(draft);
    if (problem) {
      setError(problem);
      return;
    }
    const name = draft.trim();
    if (name === c.name) {
      stop();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { connector: next } = await api<{ connector: Connector }>(
        connectorPath(project.id, c.id),
        json("PATCH", { name }),
      );
      showConnectorName(project.id, next);
      stop();
      setSaved(true);
    } catch (e) {
      setError((e as Error).message);
      // Someone may have changed who uses it: ask again for canChange and reason.
      if (e instanceof ApiError && e.code === "shared_connector")
        void queryClient.invalidateQueries({
          queryKey: settingsQuery(project.id, c.id).queryKey,
        });
    } finally {
      setBusy(false);
    }
  };

  if (editing)
    return (
      <form noValidate onSubmit={save} className="flex flex-col gap-1.5">
        <div className="flex flex-col gap-2 md:flex-row md:items-center">
          <Input
            id={id}
            aria-label="Name"
            value={draft}
            autoFocus
            autoComplete="off"
            disabled={busy}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? `${id}-error` : undefined}
            onChange={(e) => {
              setDraft(e.target.value);
              setError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && !busy) {
                e.preventDefault();
                stop();
              }
            }}
            className={cn(fieldText, "md:max-w-sm")}
          />
          <div className="flex shrink-0 gap-2">
            <Button
              type="submit"
              variant="primary"
              loading={busy}
              className="h-9 flex-1 md:h-auto md:flex-none"
            >
              Save
            </Button>
            <Button
              type="button"
              variant="default"
              disabled={busy}
              className="h-9 flex-1 md:h-auto md:flex-none"
              onClick={stop}
            >
              Cancel
            </Button>
          </div>
        </div>
        {error && (
          <p id={`${id}-error`} className="leading-snug text-destructive">
            {error}
          </p>
        )}
      </form>
    );

  return (
    <>
      <div className="flex min-w-0 items-start justify-between gap-3">
        <span className="min-w-0 break-words">{c.name}</span>
        {canEdit && (
          <Button
            ref={renameButton}
            type="button"
            variant="default"
            size="tiny"
            icon={<Pencil />}
            disabled={!canRename}
            aria-describedby={settings && !canRename && settings.reason ? `${id}-why` : undefined}
            className="shrink-0"
            onClick={start}
          >
            Rename
          </Button>
        )}
      </div>
      {saved && (
        <p
          role="status"
          className="flex items-center gap-1.5 text-foreground-light animate-in fade-in-0"
        >
          <Check size={14} className="shrink-0 text-brand-600" /> Saved
        </p>
      )}
      {canEdit && settings && !canRename && settings.reason && (
        <p id={`${id}-why`} className="leading-snug text-foreground-lighter">
          {settings.reason}
        </p>
      )}
    </>
  );
}

/**
 * A renamed connector's new name, everywhere at once: this project's list,
 * the projects list (the switcher and project cards), and the connector's
 * settings answer. Then all of them are asked again, since a shared connector
 * shows in other projects too.
 */
function showConnectorName(projectId: string, next: Connector) {
  queryClient.setQueryData(connectorsQuery(projectId).queryKey, (old) =>
    old
      ? { connectors: old.connectors.map((x) => (x.id === next.id ? { ...x, ...next } : x)) }
      : old,
  );
  queryClient.setQueryData(projectsQuery.queryKey, (old) =>
    old
      ? {
          projects: old.projects.map((p) =>
            p.connectors?.some((x) => x.id === next.id)
              ? {
                  ...p,
                  connectors: p.connectors.map((x) =>
                    x.id === next.id ? { ...x, name: next.name } : x,
                  ),
                }
              : p,
          ),
        }
      : old,
  );
  queryClient.setQueryData(settingsQuery(projectId, next.id).queryKey, (old) =>
    old ? { ...old, connector: { ...old.connector, name: next.name } } : old,
  );
  void queryClient.invalidateQueries({ queryKey: ["connectors"] });
  void queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey });
  void queryClient.invalidateQueries({ queryKey: ["connector-settings"] });
}
