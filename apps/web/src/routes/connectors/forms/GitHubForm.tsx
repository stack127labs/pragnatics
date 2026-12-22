// The GitHub add form: the token, the repos to pick and what the check found.

import { Plus } from "lucide-react";
import { type FormEvent, useRef, useState } from "react";
import { ApiError, type ConnectorAdded, type GitHubCheck } from "../../../lib/api.ts";
import { formatDate } from "../../../lib/connectors.ts";
import { Button } from "../../../ui/supabase/src/components/Button/Button.tsx";
import { Field, PasswordField } from "../../auth/parts.tsx";
import {
  FlowCard,
  FormHeader,
  footerButton,
  GITHUB_TOKEN_DOCS,
  Guide,
  OutLink,
  parseRepo,
  ResultLine,
  ResultList,
  Steps,
} from "../parts.tsx";
import { add, check, Footer, type FormProps, message } from "./form-parts.tsx";

// ---------------------------------------------------------------------------
// GitHub
// ---------------------------------------------------------------------------

interface RepoRow {
  id: number;
  repo: string;
  error?: string;
  check?: GitHubCheck;
  /** The API's message once it's added; the row is then done. */
  added?: string;
}

export function GitHubForm({ project, secondary, onAdded }: FormProps) {
  const [rows, setRows] = useState<RepoRow[]>([{ id: 0, repo: "" }]);
  const nextId = useRef(1);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<ConnectorAdded[]>([]);

  const open = rows.filter((r) => !r.added);
  const filled = open.filter((r) => r.repo.trim());
  const needsCheck = filled.length === 0 || filled.some((r) => !r.check);
  const toAdd = filled.filter((r) => r.check && !r.check.alreadyInProject);

  const patch = (id: number, change: Partial<RepoRow>) =>
    setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...change } : r)));

  const runCheck = async () => {
    // Quick checks here first: the form and repeats.
    const seen = new Set<string>();
    let bad = false;
    const next = rows.map((r) => {
      if (r.added || !r.repo.trim()) return r;
      const name = parseRepo(r.repo);
      const key = name?.toLowerCase();
      const error = !name
        ? "Write it as owner/name, or paste the repo's link."
        : key && seen.has(key)
          ? "This repo is already in the list."
          : undefined;
      if (key) seen.add(key);
      if (error) bad = true;
      return error ? { ...r, error, check: undefined } : r;
    });
    if (filled.length === 0) {
      const first = next.find((r) => !r.added);
      if (first) first.error = "Enter a repo";
      bad = true;
    }
    setRows(next);
    if (bad) return;

    setBusy(true);
    for (const row of next) {
      if (row.added || !row.repo.trim() || row.check) continue;
      try {
        const result = await check<GitHubCheck>(project, {
          type: "github",
          repo: parseRepo(row.repo) ?? row.repo.trim(),
          ...(token.trim() ? { token: token.trim() } : {}),
        });
        patch(row.id, { check: result, error: undefined });
      } catch (error) {
        patch(row.id, { error: message(error), check: undefined });
      }
    }
    setBusy(false);
  };

  const connect = async () => {
    setBusy(true);
    const done = [...results];
    let failedAny = false;
    for (const row of toAdd) {
      try {
        const result = await add(project, {
          type: "github",
          repo: row.check?.repo.fullName ?? row.repo.trim(),
          ...(token.trim() ? { token: token.trim() } : {}),
        });
        done.push(result);
        patch(row.id, { added: result.message, error: undefined });
      } catch (error) {
        if (error instanceof ApiError && error.code === "already_in_project" && row.check) {
          // Added meanwhile (another tab, the CLI): skip it like the check would.
          patch(row.id, { check: { ...row.check, alreadyInProject: true } });
          continue;
        }
        failedAny = true;
        patch(row.id, { error: message(error) });
      }
    }
    setResults(done);
    setBusy(false);
    if (!failedAny && done.length > 0) onAdded(done);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    void (needsCheck ? runCheck() : connect());
  };

  const addRow = () => {
    setRows((rs) => [...rs, { id: nextId.current++, repo: "" }]);
  };

  const checkLabel = filled.length > 1 ? "Check repos" : "Check repo";
  const connectLabel = toAdd.length > 1 ? `Connect ${toAdd.length} repos` : "Connect";

  return (
    <FlowCard
      onSubmit={submit}
      header={
        <FormHeader
          type="github"
          title="Connect GitHub"
          line="Stars, forks, issues, releases and, with a token, traffic."
        />
      }
      footer={
        <Footer secondary={results.length > 0 ? null : secondary}>
          {results.length > 0 && (
            <Button
              type="button"
              variant="default"
              size="large"
              disabled={busy}
              className={footerButton}
              onClick={() => onAdded(results)}
            >
              Finish without the rest
            </Button>
          )}
          <Button
            type="submit"
            variant="primary"
            size="large"
            loading={busy}
            disabled={!needsCheck && toAdd.length === 0}
            className={footerButton}
          >
            {needsCheck ? checkLabel : connectLabel}
          </Button>
        </Footer>
      }
    >
      <div className="flex flex-col gap-5">
        {rows.map((row, i) =>
          row.added ? (
            <ResultList key={row.id}>
              <ResultLine tone="ok">{row.added}</ResultLine>
            </ResultList>
          ) : (
            <div key={row.id} className="flex flex-col gap-2">
              <Field
                label={i === 0 ? "Repository" : `Repository ${i + 1}`}
                placeholder="owner/name or https://github.com/owner/name"
                autoComplete="off"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                className="font-mono"
                value={row.repo}
                disabled={busy}
                autoFocus={i === 0}
                error={row.error}
                onChange={(e) =>
                  patch(row.id, { repo: e.target.value, check: undefined, error: undefined })
                }
                labelAside={
                  open.length > 1 ? (
                    <Button
                      type="button"
                      variant="text"
                      size="tiny"
                      disabled={busy}
                      aria-label={`Remove repository ${i + 1}`}
                      onClick={() => setRows((rs) => rs.filter((r) => r.id !== row.id))}
                    >
                      Remove
                    </Button>
                  ) : undefined
                }
              />
              {row.check && <GitHubResult check={row.check} hasToken={!!token.trim()} />}
            </div>
          ),
        )}
        <div>
          <Button type="button" variant="dashed" icon={<Plus />} disabled={busy} onClick={addRow}>
            Add another repo
          </Button>
        </div>
      </div>

      <div className="flex flex-col gap-3 border-t border-default pt-6">
        <PasswordField
          label="Access token (optional)"
          secretName="token"
          placeholder="github_pat_…"
          autoComplete="off"
          spellCheck={false}
          className="font-mono"
          value={token}
          disabled={busy}
          onChange={(e) => {
            setToken(e.target.value);
            // What the token reads changes every check.
            setRows((rs) => rs.map((r) => (r.added ? r : { ...r, check: undefined })));
          }}
          labelAside={<OutLink href={GITHUB_TOKEN_DOCS}>How to make a token</OutLink>}
          description={
            rows.length > 1
              ? "Used for every repo above. Without a token: public repos only, no traffic, and 60 calls an hour."
              : "Without a token: public repos only, no traffic, and 60 calls an hour."
          }
        />
        <Guide title="What the token needs">
          <Steps>
            <li>
              Make a fine-grained token at{" "}
              <OutLink href="https://github.com/settings/personal-access-tokens/new">
                GitHub → Settings → Developer settings
              </OutLink>
              . Pick the repos' owner and the repos.
            </li>
            <li>
              Under Repository permissions, set these to Read-only: Metadata, Contents, Issues, Pull
              requests, Actions, Discussions and Administration. GitHub shows traffic only to people
              with write access to the repo.
            </li>
            <li>
              An organization may have to approve the token before it can read anything. Tokens
              expire, so Pragnatics warns you a week before.
            </li>
          </Steps>
        </Guide>
      </div>
    </FlowCard>
  );
}

function GitHubResult({ check, hasToken }: { check: GitHubCheck; hasToken: boolean }) {
  const trafficNote = check.notes.find((n) => /traffic/i.test(n));
  const otherNotes = check.notes.filter((n) => n !== trafficNote);
  return (
    <ResultList>
      <ResultLine tone="ok">
        <span className="font-mono text-[13px] text-foreground">{check.repo.fullName}</span>
        {" · "}
        {check.repo.private ? "Private repo" : "Public repo"}
      </ResultLine>
      <ResultLine tone="ok">
        Reads stars, forks, issues, pull requests
        {check.reads.discussions ? ", releases and discussions" : " and releases"}
      </ResultLine>
      {check.reads.traffic ? (
        <ResultLine tone="ok">Reads traffic: views, clones and referrers</ResultLine>
      ) : (
        <ResultLine tone="bad">
          {trafficNote ??
            (hasToken ? "Traffic needs write access to this repo" : "Traffic needs a token")}
        </ResultLine>
      )}
      {otherNotes.map((note) => (
        <ResultLine key={note} tone="warn">
          {note}
        </ResultLine>
      ))}
      {check.token.expiresAt && (
        <ResultLine tone="warn">The token expires {formatDate(check.token.expiresAt)}</ResultLine>
      )}
      {check.alreadyInProject && (
        <ResultLine tone="warn">Already in this project, so it's skipped</ResultLine>
      )}
    </ResultList>
  );
}
