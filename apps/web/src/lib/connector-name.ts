// A connector's own name: set when it is added (the add forms' Name field) and
// changed on its page (Rename). The API's rules (docs/api.md,
// "Connectors"): trimmed, 1 to 80 characters, no control characters (line
// breaks, tabs), and no two connectors in a project share one, ignoring case
// (409 `name_taken`; a shared connector's new name must be free in every
// project that uses it).

import { ApiError, type ConnectorType } from "./api.ts";

export const CONNECTOR_NAME_MAX = 80;

/** The short service names the API's default names use ("Example GA4"). */
const SHORT: Record<ConnectorType, string> = {
  umami: "Umami",
  pragnatics: "Pragnatics",
  ga4: "GA4",
  gsc: "Search Console",
  bing: "Bing",
  github: "GitHub",
  adsense: "AdSense",
  mediavine: "Mediavine",
  ezoic: "Ezoic",
  raptive: "Raptive",
  gam: "Ad Manager",
  mgid: "MGID",
  sovrn: "Sovrn",
  freestar: "Freestar",
};

/** The short service name: "GA4", "Umami", "Pragnatics". */
export const shortServiceName = (type: ConnectorType) => SHORT[type];

/** The message under a Name field, or null when the API would take it. */
export function connectorNameError(text: string): string | null {
  const name = text.trim();
  if (!name) return "Enter a name";
  if (name.length > CONNECTOR_NAME_MAX) return `Use ${CONNECTOR_NAME_MAX} characters or fewer`;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it finds.
  if (/[\u0000-\u001f\u007f-\u009f]/.test(name)) return "Use one line, with no tabs";
  return null;
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The name the add forms start with: the project's name and the service's
 * ("Example Umami", "Example GA4"), the same as the API's default, then " 2", " 3"… when the project already has one by
 * that name. Never longer than the API allows.
 */
export function suggestedName(
  projectName: string,
  type: ConnectorType,
  taken: readonly string[] = [],
): string {
  const base = `${projectName.trim()} ${SHORT[type]}`.trim();
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? "" : ` ${n}`;
    const name = base.slice(0, CONNECTOR_NAME_MAX - suffix.length).trimEnd() + suffix;
    if (!taken.some((t) => same(t, name))) return name;
  }
}

/**
 * Whether an add or rename refusal is about the name, so it shows under the
 * Name field: a name another connector in the project has (409 `name_taken`),
 * or a 400 about the name ("The name can't be empty", 'Send "name" as text').
 */
export const isNameRefusal = (error: unknown): boolean =>
  error instanceof ApiError &&
  (error.code === "name_taken" ||
    (error.status === 400 && /^The name\b|"name"/.test(error.message)));
