// The CLI's two-word commands (`project recount`) and the command each one
// runs (`project:recount`). Every two-word command the help and the docs
// show must be here (aliases.test.ts checks it).

export const aliases: Record<string, string> = {
  "project add": "project:add",
  "project create": "project:add",
  "project page-rules": "project:page-rules",
  "project recount": "project:recount",
  "retention resume": "retention:resume",
  "connector add-umami": "connector:add-umami",
  "connector set-umami-credentials": "connector:set-umami-credentials",
  "connector umami-addresses": "connector:umami-addresses",
  "connector set-umami-address": "connector:set-umami-address",
  "connector add-ads": "connector:add-ads",
  "connector set-ads": "connector:set-ads",
  "connector add-bing": "connector:add-bing",
  "connector set-bing": "connector:set-bing",
  "connector add-gsc": "connector:add-gsc",
  "connector set-gsc": "connector:set-gsc",
  "connector add-ga4": "connector:add-ga4",
  "connector set-ga4": "connector:set-ga4",
  "connector check-ga4": "connector:check-ga4",
  "connector add-pragnatics": "connector:add-pragnatics",
  "connector set-pragnatics": "connector:set-pragnatics",
  "connector tag-status": "connector:tag-status",
  "connector tag-check": "connector:tag-check",
  "connector add-github": "connector:add-github",
  "connector set-github": "connector:set-github",
  "connector unlink": "connector:unlink",
  "connector delete": "connector:delete",
  "connector set-primary": "connector:set-primary",
};

/**
 * The command to run for the command line's first words: a two-word
 * command's own name (its second word is taken off `rest`), else the first
 * word as it is.
 */
export function commandName(command: string, rest: string[]): string {
  const name = aliases[`${command} ${rest[0] ?? ""}`];
  if (!name) return command;
  rest.shift();
  return name;
}
