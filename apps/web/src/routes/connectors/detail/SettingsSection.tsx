// The Settings card: the connector's settings form and its number fields.

import { useQuery } from "@tanstack/react-query";
import { Check, RefreshCw } from "lucide-react";
import { type FormEvent, useEffect, useId, useState } from "react";
import { Note } from "../../../components/dashboard/Note.tsx";
import { ApiError, api, type Connector, type Project } from "../../../lib/api.ts";
import {
  type ConnectorSetting,
  type ConnectorSettings,
  draftOf,
  fieldOfError,
  settingChanges,
  settingError,
  settingsEdited,
  settingsPath,
  settingsQuery,
} from "../../../lib/connector-detail.ts";
import { json } from "../../../lib/connectors.ts";
import { LOCALE } from "../../../lib/locale.ts";
import { queryClient } from "../../../lib/query.ts";
import { Button } from "../../../ui/supabase/src/components/Button/Button.tsx";
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "../../../ui/supabase/src/components/shadcn/ui/alert.tsx";
import {
  Card,
  CardContent,
  CardFooter,
} from "../../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Input } from "../../../ui/supabase/src/components/shadcn/ui/input.tsx";
import { Skeleton } from "../../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../../ui/supabase/src/lib/utils/cn.ts";
import { FormError } from "../../auth/parts.tsx";
import { SectionTitle } from "../../settings-nav.tsx";
import { fieldText } from "./NameField.tsx";

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export function SettingsSection({
  project,
  connector,
  canEdit,
}: {
  project: Project;
  connector: Connector;
  canEdit: boolean;
}) {
  const settings = useQuery(settingsQuery(project.id, connector.id));
  // Only the settings people can change show. Show a skeleton while pending
  // for connector types known to carry editable settings so HistorySection below doesn't jump.
  if (settings.isPending) {
    if (connector.type === "umami" || connector.type === "ga4")
      return (
        <section aria-busy>
          <SectionTitle>Settings</SectionTitle>
          <Skeleton className="h-36 w-full rounded-lg" />
        </section>
      );
    return null;
  }
  const notes = settings.isError ? [] : (settings.data.notes ?? []);
  const editable = !settings.isError && settings.data.settings.some((s) => s.editable);
  if (!settings.isError && !editable && !notes.length) return null;
  return (
    <section aria-labelledby="connector-settings-title">
      <SectionTitle>
        <span id="connector-settings-title">Settings</span>
      </SectionTitle>
      {notes.length > 0 && (
        <div className="mb-3 flex flex-col gap-2">
          {notes.map((note) => (
            <Note key={note} kind="warning">
              {note}
            </Note>
          ))}
        </div>
      )}
      {!settings.isError && !editable ? null : settings.isError ? (
        <Card>
          <div className="flex flex-col items-start gap-3 p-4">
            <FormError title="Could not load the settings" message={settings.error.message} />
            <Button
              type="button"
              variant="default"
              icon={<RefreshCw />}
              onClick={() => void settings.refetch()}
            >
              Try again
            </Button>
          </div>
        </Card>
      ) : (
        <SettingsForm
          project={project}
          connectorId={connector.id}
          answer={settings.data}
          canEdit={canEdit}
        />
      )}
    </section>
  );
}

function SettingsForm({
  project,
  connectorId,
  answer,
  canEdit,
}: {
  project: Project;
  connectorId: string;
  answer: ConnectorSettings;
  canEdit: boolean;
}) {
  const [draft, setDraft] = useState(() => draftOf(answer.settings));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  // New values from the API (after Save, or changed elsewhere): the form starts
  // from them. A refetch with the same values keeps what is being typed.
  const values = JSON.stringify(answer.settings.map((s) => s.value));
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when the values change.
  useEffect(() => {
    setDraft(draftOf(answer.settings));
    setErrors({});
  }, [values]);
  const canChange = canEdit && answer.canChange;
  const editable = answer.settings.filter((s) => s.editable);
  // Any edit, valid or not, turns Save on: Save then says what is wrong.
  const dirty = settingsEdited(answer.settings, draft);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!canChange || busy) return;
    const found = settingChanges(answer.settings, draft);
    setErrors(found.errors);
    setSaved(false);
    if (Object.keys(found.errors).length || !Object.keys(found.changes).length) return;
    setBusy(true);
    setFailed(null);
    try {
      const next = await api<ConnectorSettings>(
        settingsPath(project.id, connectorId),
        json("PATCH", found.changes),
      );
      queryClient.setQueryData(settingsQuery(project.id, connectorId).queryKey, next);
      setSaved(true);
    } catch (error) {
      const message = (error as Error).message;
      const field =
        error instanceof ApiError && error.status === 400
          ? fieldOfError(message, Object.keys(found.changes))
          : null;
      if (field) setErrors({ [field]: message });
      else setFailed(message);
      // Someone may have changed who uses it: ask again for canChange and reason.
      if (error instanceof ApiError && error.code === "shared_connector")
        void queryClient.invalidateQueries({
          queryKey: settingsQuery(project.id, connectorId).queryKey,
        });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form noValidate onSubmit={save}>
      <Card>
        {canEdit && !answer.canChange && answer.reason && (
          <CardContent>
            <Alert variant="warning">
              <AlertTitle>You can't change these settings</AlertTitle>
              <AlertDescription>{answer.reason}</AlertDescription>
            </Alert>
          </CardContent>
        )}
        {failed && (
          <CardContent>
            <FormError title="Could not save the settings" message={failed} />
          </CardContent>
        )}
        {editable.map((s) => (
          <NumberSetting
            key={s.key}
            setting={s}
            value={draft[s.key] ?? ""}
            error={errors[s.key]}
            disabled={!canChange || busy}
            readOnly={!canChange}
            onChange={(v) => {
              setDraft((d) => ({ ...d, [s.key]: v }));
              setErrors((e) => {
                const { [s.key]: _, ...rest } = e;
                return rest;
              });
              setSaved(false);
            }}
            onBlur={() => {
              const error = settingError(s, draft);
              setErrors((e) => {
                const { [s.key]: _, ...rest } = e;
                return error ? { ...rest, [s.key]: error } : rest;
              });
            }}
          />
        ))}
        {canChange && editable.length > 0 ? (
          <CardFooter className="flex-col-reverse items-stretch gap-3 border-t md:flex-row md:items-center md:justify-end">
            {saved && (
              <p
                role="status"
                className="flex items-center gap-1.5 text-sm text-foreground-light md:mr-auto"
              >
                <Check size={14} className="shrink-0 text-brand-600" /> Saved. The next sync uses
                the new settings.
              </p>
            )}
            <Button
              type="submit"
              variant="primary"
              loading={busy}
              disabled={!dirty}
              className="h-10 md:h-auto"
            >
              Save
            </Button>
          </CardFooter>
        ) : !canEdit && editable.length > 0 ? (
          <CardFooter className="border-t text-sm text-foreground-lighter">
            Only admins and managers can change settings.
          </CardFooter>
        ) : null}
      </Card>
    </form>
  );
}

function NumberSetting({
  setting: s,
  value,
  error,
  disabled,
  readOnly,
  onChange,
  onBlur,
}: {
  setting: ConnectorSetting;
  value: string;
  error?: string;
  disabled: boolean;
  readOnly: boolean;
  onChange: (value: string) => void;
  onBlur: () => void;
}) {
  const id = useId();
  const fmt = (n: unknown) => (typeof n === "number" ? n.toLocaleString(LOCALE) : "none");
  const range = s.max === undefined ? "" : ` From ${fmt(s.min ?? 0)} to ${fmt(s.max)}.`;
  return (
    <CardContent className="grid gap-2 text-sm md:grid-cols-12 md:gap-6">
      <div className="md:col-span-4 md:pt-1.5">
        <label htmlFor={id} className="text-foreground-light">
          {s.label}
        </label>
      </div>
      <div className="flex min-w-0 flex-col gap-2 md:col-span-8">
        <div className="flex items-center gap-2">
          <Input
            id={id}
            inputMode="numeric"
            autoComplete="off"
            value={readOnly ? Number(value || 0).toLocaleString(LOCALE) : value}
            disabled={disabled}
            readOnly={readOnly}
            aria-invalid={error ? true : undefined}
            aria-describedby={`${id}-message`}
            onChange={(e) => onChange(e.target.value)}
            onBlur={onBlur}
            className={cn(fieldText, "tabular w-36 shrink-0")}
          />
          {s.unit && <span className="text-foreground-lighter">{s.unit}</span>}
        </div>
        <div id={`${id}-message`} className="flex flex-col gap-1">
          {error && <p className="text-destructive">{error}</p>}
          <p className="text-foreground-lighter leading-normal">
            {s.help} Default {fmt(s.default)}.{range}
          </p>
        </div>
      </div>
    </CardContent>
  );
}
