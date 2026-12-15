// POST /api/projects/:project/connectors/:connector/tag-check: opens the tag's site from
// the server and says why visits may not arrive (checkTag in @pragnatics/site-reader). One
// check per connector and page every 10 seconds: inside that window the last answer for
// that page comes back again with `cached: true`, without opening it. Kept in memory only,
// at most TAG_CHECK_MAX_KEPT answers. At most one check runs per connector, and at most
// TAG_CHECK_MAX_RUNNING on the whole server: a member can't make the server open pages
// without limit (each check may take 20 seconds and read 2 MB). More asks get 429.

import { tagConfig } from "@pragnatics/core";
import type { schema } from "@pragnatics/db";
import {
  checkTag,
  checkUrl,
  type TagCheck,
  type TagCheckOptions,
  TagCheckRefused,
} from "@pragnatics/site-reader";
import { SetupProblem, type TagAddresses } from "@pragnatics/sync";

type Connector = typeof schema.connectors.$inferSelect;

/** How often one connector's page may be checked. */
export const TAG_CHECK_WINDOW_MS = 10_000;
/** Answers kept at most (the oldest goes first). */
export const TAG_CHECK_MAX_KEPT = 1_000;
/** Checks running at once on the whole server. */
export const TAG_CHECK_MAX_RUNNING = 6;

/** A check can't start now (one already runs for this connector, or the server is busy): 429. */
export class TagCheckBusy extends Error {}

export interface TagCheckerOptions extends TagCheckOptions {
  /** Default TAG_CHECK_WINDOW_MS. */
  windowMs?: number;
  /** Default TAG_CHECK_MAX_KEPT. */
  maxKept?: number;
  /** Default TAG_CHECK_MAX_RUNNING. */
  maxRunning?: number;
}

export function createTagChecker(addresses: TagAddresses, options: TagCheckerOptions = {}) {
  const windowMs = options.windowMs ?? TAG_CHECK_WINDOW_MS;
  const maxKept = options.maxKept ?? TAG_CHECK_MAX_KEPT;
  const clock = () => (options.now ? options.now().getTime() : Date.now());
  const maxRunning = options.maxRunning ?? TAG_CHECK_MAX_RUNNING;
  const last = new Map<string, { at: number; answer: Promise<TagCheck> }>();
  /** Connectors with a check running. */
  const running = new Set<string>();

  return async (
    row: Pick<Connector, "id" | "type" | "name" | "config" | "hostnames">,
    given: unknown,
  ): Promise<TagCheck> => {
    const url = given === null ? undefined : given;
    if (row.type !== "pragnatics")
      throw new SetupProblem(`"${row.name}" is not a Pragnatics tag, so it can't be checked`);
    if (url !== undefined && typeof url !== "string")
      throw new TagCheckRefused('Send "url" as text: the page to check');
    // A refused address (400) opens nothing, so it doesn't use up the window.
    const page = checkUrl(url, row.hostnames);
    // One window per connector and page. The default page has its own, tied to the tag's
    // first hostname and site ID, so a settings change is checked again at once.
    const siteId = tagConfig(row.config).siteId;
    const key = `${row.id} ${url === undefined ? `default ${row.hostnames[0] ?? ""} ${siteId}` : page}`;
    const now = clock();
    // Map keeps insertion order, so expired answers are at the front.
    for (const [k, entry] of last) {
      if (now - entry.at < windowMs) break;
      last.delete(k);
    }
    const recent = last.get(key);
    // A check still running counts too: the second asker gets its answer.
    if (recent && now - recent.at < windowMs) return { ...(await recent.answer), cached: true };
    if (running.has(row.id))
      throw new TagCheckBusy(
        "A check of this site is already running. Try again in a few seconds.",
      );
    if (running.size >= maxRunning)
      throw new TagCheckBusy(
        "The server is busy checking other sites. Try again in a few seconds.",
      );
    last.delete(key);
    while (last.size >= maxKept) last.delete(last.keys().next().value as string);
    const base = addresses.publicUrl.replace(/\/+$/, "");
    const answer = checkTag(
      {
        siteId,
        hostnames: row.hostnames,
        scriptUrl: `${base}${addresses.scriptPath}`,
        collectUrl: `${base}${addresses.collectPath}`,
        publicUrl: base,
        url: url as string | undefined,
      },
      options,
    );
    running.add(row.id);
    answer
      .catch(() => {
        if (last.get(key)?.answer === answer) last.delete(key);
      })
      .finally(() => running.delete(row.id));
    last.set(key, { at: now, answer });
    return answer;
  };
}
