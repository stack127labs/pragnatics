// Pragnatics CLI. Secrets are never passed on the command line: commands take the
// NAME of an environment variable that holds the value (for example
// --api-key-env UMAMI_API_KEY).

import { commandName } from "./aliases.ts";
import { connectorCommands } from "./commands/connector.ts";
import { adsCommands } from "./commands/connector-ads.ts";
import { ga4Commands } from "./commands/connector-ga4.ts";
import { githubCommands } from "./commands/connector-github.ts";
import { searchCommands } from "./commands/connector-search.ts";
import { tagCommands } from "./commands/connector-tag.ts";
import { umamiCommands } from "./commands/connector-umami.ts";
import { groupCommands } from "./commands/group.ts";
import { helpCommands } from "./commands/help.ts";
import { peopleCommands } from "./commands/people.ts";
import { projectCommands } from "./commands/project.ts";
import { siteCommands } from "./commands/site.ts";
import { statsCommands } from "./commands/stats.ts";
import { statusCommands } from "./commands/status.ts";
import { syncCommands } from "./commands/sync.ts";
import { command, rest } from "./lib/args.ts";

const commands: Record<string, () => Promise<void>> = {
  ...statusCommands,
  ...projectCommands,
  ...umamiCommands,
  ...searchCommands,
  ...ga4Commands,
  ...tagCommands,
  ...githubCommands,
  ...adsCommands,
  ...connectorCommands,
  ...syncCommands,
  ...statsCommands,
  ...groupCommands,
  ...siteCommands,
  ...peopleCommands,
  ...helpCommands,
};

const name = commandName(command, rest);

const run = commands[name === "--help" ? "help" : name];
if (!run) {
  console.error(`Unknown command "${command}". Run pnpm cli help for commands`);
  process.exitCode = 1;
} else {
  try {
    await run();
  } catch (error) {
    console.error(`Error: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
