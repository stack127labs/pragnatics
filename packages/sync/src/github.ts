// GitHub sync.
//
// The worker (every 5 minutes) asks `githubDue` whether a GitHub
// connector has work, then runs `syncGithub`:
//
// - Daily job: repo numbers, languages, traffic (views, clones, referrers,
//   pages), contributors and releases. Snapshots get a new row only when
//   something changed. Traffic rewrites GitHub's whole 14-day window, because
//   today's numbers grow until midnight UTC.
// - Lists (stars, forks, commits, issues and PRs, Actions runs, discussions):
//   the first pass copies the full history; after that each daily job starts a
//   pass that reads only what is new. Commits follow the default branch's
//   head (config.commitsHead): when it moved, the commits reachable from the
//   new head but not the last one are read (GitHub's compare), so old commits
//   merged today are not missed, and a switch to another default branch reads
//   what the new branch adds. When the last head is gone (a force push), the
//   branch is read whole again; without a known head (an install from
//   before heads were kept), the branch is read whole once from its head.
//   A compare that ends short of its total (GitHub lists a limited number)
//   reads the branch whole from its head, and the head is kept only once its
//   commit is stored. The place in each list is saved after
//   every page, so a stop, the time limit or GitHub's hourly limit only pauses
//   the pass.
// - Calls stop before GitHub's hourly limit (counted per token), and a rate
//   limit or Retry-After becomes a pause until the time GitHub gives.
// - Same run bookkeeping as Bing: one run per connector (advisory lock), a
//   `sync_runs` row per run.

export type { GithubList, GithubSyncOptions } from "./github/context.ts";
export { GITHUB_LISTS, TOKEN_WARNING_MS } from "./github/context.ts";
export type { GithubDue } from "./github/is-due.ts";
export { githubDue, githubSummary, tokenWarning } from "./github/is-due.ts";
export { syncGithub } from "./github/run.ts";
export { EMPTY_LIST } from "./github/traffic.ts";
