// The top of a release page: how to install and update that release. GitHub
// adds the list of merged pull requests below it (.github/release.yml).
//
//   node scripts/release/notes.mjs v0.2.0 [owner/repository]
//
// The commands here must work for the release they are printed on, so they
// name only what scripts/release/package.mjs puts in every release.

import { fileURLToPath } from "node:url";
import { downloadNames } from "./package.mjs";
import { channelOf, versionOfTag } from "./version.mjs";

const REPOSITORY = "stack127labs/pragnatics";

/** The release page's own text for `tag`, as Markdown. */
export function releaseNotes(tag, repository = REPOSITORY) {
  const version = versionOfTag(tag);
  const names = downloadNames(version);
  const image = `ghcr.io/${repository.toLowerCase()}`;
  const download = `https://github.com/${repository}/releases/download/${tag}`;
  const guide = `https://github.com/${repository}/blob/${tag}/docs/self-host.md`;
  const channel = channelOf(version);
  const early =
    channel === "stable"
      ? ""
      : `This is ${channel === "alpha" ? "an alpha" : "a beta"} release: keep your current analytics running next to it. Features, APIs and layouts can still change.\n\n`;
  return `${early}## Install

**With Docker** (recommended; Intel/AMD and ARM servers). Download the two files, set four values, start it:

\`\`\`sh
mkdir pragnatics && cd pragnatics
curl -fLO ${download}/${names.compose}
curl -fL -o .env ${download}/${names.settings}
\`\`\`

In \`.env\`, set \`PRAGNATICS_POSTGRES_PASSWORD\`, \`BETTER_AUTH_SECRET\`, \`PRAGNATICS_SECRET_KEY\` and \`PRAGNATICS_PUBLIC_URL\` (the file says how to make each one). To stay on this release, also set \`PRAGNATICS_IMAGE=${image}:${version}\`. Then:

\`\`\`sh
docker compose up -d
docker compose logs api | grep "setup code"
\`\`\`

**Without Docker.** \`${names.archive}\` is the same server, compiled, with the dashboard built. It needs Node.js 22 or newer, pnpm and PostgreSQL 17:

\`\`\`sh
curl -fLO ${download}/${names.archive}
tar -xzf ${names.archive} && cd ${names.folder}
pnpm install --prod --frozen-lockfile
cp .env.example .env    # set DATABASE_URL, the two secrets and PRAGNATICS_PUBLIC_URL
./pragnatics migrate    # brings the database up to date
./pragnatics api        # the server; "./pragnatics worker" is one sync run, start one every 5 minutes
\`\`\`

The whole guide, with reverse proxies, backups and the Linux and macOS installers: [docs/self-host.md](${guide}).

## Update

- **With Docker:** \`docker compose pull && docker compose up -d\`. If \`.env\` names an image (\`PRAGNATICS_IMAGE\`), change it to \`${image}:${version}\` first.
- **Without Docker:** unpack this release in a new folder, copy your \`.env\` into it and run \`pnpm install --prod --frozen-lockfile\` there. Stop the old server and worker, run \`./pragnatics migrate\`, and start the new ones.

## Check a download

\`\`\`sh
curl -fLO ${download}/${names.sums}
sha256sum --check --ignore-missing ${names.sums}
\`\`\`
`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [tag, repository, ...rest] = process.argv.slice(2);
  try {
    if (!tag || rest.length > 0) {
      throw new Error("Usage: node scripts/release/notes.mjs TAG [owner/repository]");
    }
    process.stdout.write(releaseNotes(tag, repository));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
