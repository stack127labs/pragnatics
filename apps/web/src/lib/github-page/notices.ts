// The notices a GitHub page shows: token expiry, history still copying and sync errors.
import type { GithubMeta } from "./types.ts";

// ---------------------------------------------------------------------------
// Notices (token expiry, copying history, sync errors)
// ---------------------------------------------------------------------------

export interface GithubNotice {
  id: string;
  kind: "info" | "warning";
  text: string;
}

/** Quiet page-level notices extracted from `meta.repos`. */
export function githubNotices(meta: GithubMeta | undefined): GithubNotice[] {
  if (!meta) return [];
  const out: GithubNotice[] = [];
  const expiring = meta.repos.filter((r) => r.tokenWarning);
  for (const r of expiring) {
    out.push({
      id: `token:${r.id}`,
      kind: "warning",
      text: `${r.repo}: ${r.tokenWarning}. Update the token in Project settings to keep syncing.`,
    });
  }
  const errored = meta.repos.filter((r) => r.lastError);
  if (errored.length === 1 && errored[0]) {
    out.push({
      id: `error:${errored[0].id}`,
      kind: "warning",
      text: `${errored[0].repo} failed its last sync: ${errored[0].lastError}`,
    });
  } else if (errored.length > 1) {
    out.push({
      id: "error:multi",
      kind: "warning",
      text: `${errored.length} repos failed their last sync. Open Project settings → Connectors to see details.`,
    });
  }
  const copying = meta.repos.filter((r) => !r.historyCopied);
  if (copying.length === 1 && copying[0]) {
    out.push({
      id: `copy:${copying[0].id}`,
      kind: "info",
      text: `Still copying history for ${copying[0].repo}. Numbers and lists will fill in as the first sync finishes.`,
    });
  } else if (copying.length > 1) {
    out.push({
      id: "copy:multi",
      kind: "info",
      text: `Still copying history for ${copying.length} repos. Numbers and lists will fill in as their first syncs finish.`,
    });
  }
  return out;
}
