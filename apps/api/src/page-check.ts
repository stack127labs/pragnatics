// POST /api/projects/:project/page-report/check: the page report's live check. Opens one
// page of the project's site from the server and reads its redirects, status, time, size,
// canonical, robots, title, description, H1s, structured data and Open Graph tags (checkPage
// in @pragnatics/site-reader). The same limits as the tag check (tag-check.ts): one check per
// project and page every 10 seconds (inside that window the last answer comes back with
// `cached: true`), one check running per project and at most TAG_CHECK_MAX_RUNNING (6) on the
// server, each at most 20 seconds and 2 MB. More asks get 429. Kept in memory only.

import {
  checkPage,
  type PageCheck,
  type PageCheckOptions,
  pageCheckUrl,
} from "@pragnatics/site-reader";
import {
  TAG_CHECK_MAX_KEPT,
  TAG_CHECK_MAX_RUNNING,
  TAG_CHECK_WINDOW_MS,
  TagCheckBusy,
} from "./tag-check.ts";

export interface PageCheckerOptions extends Omit<PageCheckOptions, "publicUrl"> {
  /** Default 10 seconds. */
  windowMs?: number;
  /** Default 1,000. */
  maxKept?: number;
  /** Default 6. */
  maxRunning?: number;
}

export function createPageChecker(publicUrl: string, options: PageCheckerOptions = {}) {
  const windowMs = options.windowMs ?? TAG_CHECK_WINDOW_MS;
  const maxKept = options.maxKept ?? TAG_CHECK_MAX_KEPT;
  const maxRunning = options.maxRunning ?? TAG_CHECK_MAX_RUNNING;
  const clock = () => (options.now ? options.now().getTime() : Date.now());
  const last = new Map<string, { at: number; answer: Promise<PageCheck> }>();
  /** Projects with a check running. */
  const running = new Set<string>();

  return async (
    project: { id: string; hostnames: readonly string[] },
    given: unknown,
  ): Promise<PageCheck> => {
    // A refused address (400) opens nothing, so it doesn't use up the window.
    const url = pageCheckUrl(given, project.hostnames);
    const key = `${project.id} ${url}`;
    const now = clock();
    for (const [k, entry] of last) {
      if (now - entry.at < windowMs) break;
      last.delete(k);
    }
    const recent = last.get(key);
    if (recent && now - recent.at < windowMs) return { ...(await recent.answer), cached: true };
    if (running.has(project.id))
      throw new TagCheckBusy(
        "A check of this site is already running. Try again in a few seconds.",
      );
    if (running.size >= maxRunning)
      throw new TagCheckBusy(
        "The server is busy checking other sites. Try again in a few seconds.",
      );
    last.delete(key);
    while (last.size >= maxKept) last.delete(last.keys().next().value as string);
    const answer = checkPage(url, { ...options, publicUrl });
    running.add(project.id);
    answer
      .catch(() => {
        if (last.get(key)?.answer === answer) last.delete(key);
      })
      .finally(() => running.delete(project.id));
    last.set(key, { at: now, answer });
    return answer;
  };
}
