// Live calls that prove a key reads its Search Console, GA4, Bing, Umami or GitHub source, with plain refusals.

import {
  type BingClient,
  type Ga4Client,
  type GithubClient,
  GSC_SITE_HINT,
  type GscClient,
  HttpError,
  serviceTitle,
  type UmamiClient,
} from "@pragnatics/connectors";
import { keyRefused } from "../credentials.ts";
import { plainReason } from "../errors.ts";
import { pacificDay } from "../gsc.ts";
import { ReportBusy } from "../report-lock.ts";
import { AlreadyInProject, SetupProblem } from "./problems.ts";
import { assertUmamiVersion } from "./umami.ts";

// ---------------------------------------------------------------------------
// Live calls
// ---------------------------------------------------------------------------

/**
 * The reason a setup call failed, without anything the service wrote
 * (errors.ts): a service may echo the key or a login token in its answer, so
 * its text never reaches a message, an answer, the audit log or a log.
 */
const reason = plainReason;

/**
 * One call to a service during setup. A refusal becomes "X didn't accept this
 * key (HTTP 401)." or "X refused this key: the key doesn't have access to this
 * (HTTP 403).", a 404 "X couldn't find it (HTTP 404)." and anything else
 * "Pragnatics couldn't check this with X: …", all answered as a mistake to
 * fix (400), never with the key or the service's own text in them.
 */
export async function ask<T>(type: string, call: () => Promise<T>, help = ""): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof SetupProblem || error instanceof AlreadyInProject) throw error;
    if (error instanceof ReportBusy) throw new SetupProblem(error.message);
    const title = serviceTitle(type);
    const status = error instanceof HttpError ? error.status : 0;
    // The status (and a known code) alone, when the sentence already says the cause.
    const code = (reason(error).match(/\(HTTP [^)]*\)$/) ?? [""])[0];
    const what =
      status === 404
        ? `${title} couldn't find it ${code}`
        : status === 401 || status === 400
          ? `${title} didn't accept ${status === 400 && !keyRefused(error) ? "the request or this key" : "this key"} ${code}`
          : keyRefused(error)
            ? `${title} refused this key: ${reason(error)}`
            : `Pragnatics couldn't check this with ${title}: ${reason(error)}`;
    throw new SetupProblem(`${what}.${help ? ` ${help}` : ""}`);
  }
}

const gscHelp = (email: string) =>
  `Add ${email} as a user of the property in Search Console (Settings → Users and permissions; Restricted is enough). ${GSC_SITE_HINT}`;

/** The help every "no access" message about GA4 carries. */
export const ga4Help = (email: string) =>
  `Add ${email} as a Viewer of the property in GA4 (Admin → Property access management), and turn on the Google Analytics Data API in the key's Google Cloud project.`;

/**
 * Whether the service account key can read the Search Console property: it
 * must be in the key's site list, and one query must work. Otherwise a clear
 * error with the email to add and how properties are written.
 */
export async function checkGscSite(gsc: GscClient, site: string) {
  const help = gscHelp(gsc.email);
  const sites = await ask("gsc", () => gsc.sites());
  if (!sites.some((s) => s.siteUrl === site))
    throw new SetupProblem(
      `This key can't read ${site}. ${sites.length ? `It can read: ${sites.map((s) => s.siteUrl).join(", ")}. ` : "It can't read any property yet. "}${help}`,
    );
  const today = pacificDay(new Date());
  await ask("gsc", () => gsc.dateTotals(site, "web", today, today), help);
}

/**
 * Proof that the key reads the GA4 property: one small report (two days of
 * totals, about 1 token). Its answer also gives the property's time zone and
 * currency. The Admin API, when it is on, adds the property's name and
 * service level (Analytics 360 has ten times the tokens).
 */
export async function checkGa4Property(ga4: Ga4Client, propertyId: string) {
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const report = await ask(
    "ga4",
    () => ga4.report(propertyId, "dailyRates", yesterday, today),
    ga4Help(ga4.email),
  );
  const details = await ga4.property(propertyId).catch(() => null);
  return {
    name: details?.displayName ?? null,
    timeZone: details?.timeZone ?? report.timeZone ?? "UTC",
    currency: details?.currency ?? report.currency ?? "USD",
    serviceLevel: details?.serviceLevel ?? "GOOGLE_ANALYTICS_STANDARD",
    tokensUsed: ga4.tokensUsed,
    tokensLeftToday: ga4.tokensLeftToday,
  };
}

/** The site, as Bing lists it, when it is verified in this Bing account. */
export async function checkBingSite(bing: BingClient, wanted: string) {
  const sites = (await ask("bing", () => bing.userSites())).filter((s) => s.verified);
  if (sites.length === 0)
    throw new SetupProblem(
      "This Bing Webmaster Tools account has no verified sites. Verify the site in Bing first.",
    );
  const site = sites.find((s) => s.url.replace(/\/$/, "") === wanted.trim().replace(/\/$/, ""));
  if (!site)
    throw new SetupProblem(
      `${wanted} is not a verified site in this Bing Webmaster Tools account. Verified sites: ${sites.map((s) => s.url).join(", ")}`,
    );
  return site;
}

/** Proof of access to a Umami website: its name and domain, and its stats for the last day. */
export async function checkUmami(
  umami: UmamiClient,
  websiteId: string,
): Promise<{ name: string | null; domain: string | null }> {
  await assertUmamiVersion(umami);
  const website = await ask("umami", () => umami.website(websiteId));
  await ask("umami", () => umami.stats(websiteId, new Date(Date.now() - 86_400_000), new Date()));
  return website;
}

/** The repo, read with this token (or, without one, its public page). */
export async function githubRepo(github: GithubClient, name: string, token: string | null) {
  try {
    return await github.repoByName(name);
  } catch (error) {
    if (error instanceof HttpError && (error.status === 404 || error.status === 403))
      throw new SetupProblem(
        `${name}: GitHub ${error.status === 404 ? "couldn't find this repo" : "refused access to this repo"} (HTTP ${error.status}). ` +
          (token
            ? "Check that the token may read this repo. An organization may have to allow fine-grained tokens and approve this one first."
            : "A private repo needs a token that may read it."),
      );
    return ask("github", () => Promise.reject(error));
  }
}

/**
 * Whether this token can read the repo's traffic (GitHub asks for write
 * access): one live call. The answer is kept on the project's link, and
 * traffic is shown only to projects whose own token can read it.
 */
export async function canReadTraffic(github: GithubClient, repoId: number) {
  if (!github.hasToken) return false;
  try {
    await github.traffic(repoId, "views");
    return true;
  } catch (error) {
    if (error instanceof HttpError && [401, 403, 404].includes(error.status)) return false;
    throw error;
  }
}

/** What the token can read, in plain lines, after the setup calls. */
export function githubAccess(
  token: string | null,
  traffic: boolean,
  github: GithubClient,
): string[] {
  const lines: string[] = [];
  if (!token)
    lines.push(
      "No token: 60 calls an hour for this server, no traffic and no discussions. Fine for small public repos.",
    );
  else if (!traffic)
    lines.push(
      "Traffic needs write access to this repo (GitHub's rule): this token cannot read it, so this project sees no traffic. Everything else works.",
    );
  else
    lines.push(
      "The token can read traffic. Its permissions should be read-only: Metadata, Contents, Issues, Pull requests, Actions, Administration (only for traffic) and Discussions.",
    );
  const left = github.remaining();
  if (left !== null) lines.push(`${left} calls left this hour${token ? " for this token" : ""}.`);
  if (github.tokenExpiresAt)
    lines.push(`The token expires on ${github.tokenExpiresAt.toISOString().slice(0, 10)}.`);
  return lines;
}
