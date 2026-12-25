// The version of a release: where the code says it, whether a tag agrees with
// it, and writing a new one in every place at once.
//
//   node scripts/release/version.mjs                  prints the version in the code
//   pnpm release:version 0.2.0                        writes 0.2.0 in every place below
//   node scripts/release/version.mjs check v0.2.0     fails unless every place says 0.2.0
//   git ls-remote --tags origin | node scripts/release/version.mjs newest v0.2.0
//                                                     prints "true" when no listed tag is a newer version
//   --root DIR                                        another checkout than this file's
//
// The places: PRAGNATICS_VERSION and RELEASE_CHANNEL in packages/core/src/index.ts
// (what `cli status`, the worker's log and the MCP report), and "version" in
// the package.json of every app and package. A release tag is "v" + that
// version; the workflows refuse a tag that says anything else
// (.github/workflows/image.yml, release.yml). Plain Node, no packages.

import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CORE = "packages/core/src/index.ts";

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const VERSION_LINE = /^export const PRAGNATICS_VERSION = "([^"]*)";$/m;
const CHANNEL_LINE = /^export const RELEASE_CHANNEL: ReleaseChannel = "([^"]*)";$/m;
const PACKAGE_LINE = /^(\s*"version":\s*")([^"]*)(")/m;
const USAGE =
  "Usage: node scripts/release/version.mjs [set VERSION | check TAG | newest TAG < tag names] [--root DIR]";

/** A version like 0.2.0 or 0.2.0-alpha.1 in its parts, or null when it isn't one. */
export function parseVersion(text) {
  const m = VERSION.exec(text);
  if (!m) return null;
  return { numbers: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split(".") : [] };
}

/** Which is newer, the way semver orders them: below 0, 0 or above 0. 0.2.0-alpha.1 is older than 0.2.0. */
export function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) throw new Error(`"${x ? b : a}" is not a version like 0.2.0 or 0.2.0-alpha.1.`);
  for (let i = 0; i < 3; i++) {
    if (x.numbers[i] !== y.numbers[i]) return x.numbers[i] - y.numbers[i];
  }
  if (x.pre.length === 0 || y.pre.length === 0) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

/** The release channel a version belongs to: 0.2.0 is stable, 0.2.0-alpha.1 alpha, 0.2.0-beta.1 beta. */
export function channelOf(version) {
  const parsed = parseVersion(version);
  if (!parsed) throw new Error(`"${version}" is not a version like 0.2.0 or 0.2.0-alpha.1.`);
  if (parsed.pre.length === 0) return "stable";
  if (parsed.pre[0] === "alpha" || parsed.pre[0] === "beta") return parsed.pre[0];
  throw new Error(
    `"${version}": a version before a release ends in -alpha.N or -beta.N (RELEASE_CHANNEL in ${CORE} knows only alpha, beta and stable).`,
  );
}

/** The version in a tag like v0.2.0. Throws when the tag isn't "v" and a version. */
export function versionOfTag(tag) {
  const version = tag.startsWith("v") ? tag.slice(1) : "";
  if (!parseVersion(version)) {
    throw new Error(
      `"${tag}" is not a release tag. A release tag looks like v0.2.0 or v0.2.0-alpha.1.`,
    );
  }
  return version;
}

/** The package.json of every app and package, as paths from the root. */
async function packageFiles(root) {
  const files = [];
  for (const group of ["apps", "packages"]) {
    for (const entry of await readdir(join(root, group), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = `${group}/${entry.name}/package.json`;
      const text = await readFile(join(root, file), "utf8").catch(() => null);
      if (text !== null) files.push(file);
    }
  }
  return files.sort();
}

/**
 * What the code says: the version and the channel in packages/core, and
 * every place a version is written, as { file, version }.
 */
export async function readVersion(root = ROOT) {
  const core = await readFile(join(root, CORE), "utf8");
  const version = VERSION_LINE.exec(core)?.[1];
  const channel = CHANNEL_LINE.exec(core)?.[1];
  if (version === undefined || channel === undefined) {
    throw new Error(
      `${CORE} must have PRAGNATICS_VERSION and RELEASE_CHANNEL, each on a line of its own.`,
    );
  }
  const places = [{ file: CORE, version }];
  for (const file of await packageFiles(root)) {
    const found = PACKAGE_LINE.exec(await readFile(join(root, file), "utf8"))?.[2];
    if (found === undefined) throw new Error(`${file} has no "version".`);
    places.push({ file, version: found });
  }
  return { version, channel, places };
}

/** What stops `tag` from being released from this code. Empty when nothing does. */
export async function tagProblems(tag, root = ROOT) {
  const want = versionOfTag(tag);
  const { channel, places } = await readVersion(root);
  const problems = places
    .filter((p) => p.version !== want)
    .map((p) => `${p.file} says ${p.version}`);
  const wantChannel = channelOf(want);
  if (channel !== wantChannel) {
    problems.push(`${CORE} says RELEASE_CHANNEL "${channel}", but ${want} is ${wantChannel}`);
  }
  return problems;
}

/** Writes `version` (and its channel) in every place. Returns the files it changed. */
export async function setVersion(version, root = ROOT) {
  const channel = channelOf(version);
  const { places } = await readVersion(root);
  const changed = [];
  for (const { file } of places) {
    const before = await readFile(join(root, file), "utf8");
    const after =
      file === CORE
        ? before
            .replace(VERSION_LINE, `export const PRAGNATICS_VERSION = "${version}";`)
            .replace(CHANNEL_LINE, `export const RELEASE_CHANNEL: ReleaseChannel = "${channel}";`)
        : before.replace(PACKAGE_LINE, `$1${version}$3`);
    if (after === before) continue;
    await writeFile(join(root, file), after);
    changed.push(file);
  }
  return changed;
}

/**
 * Whether no tag in `names` is a newer version than `tag`. Names that are
 * not release tags are skipped; "refs/tags/" in front and "^{}" behind (git
 * ls-remote) are fine.
 */
export function isNewest(tag, names) {
  const version = versionOfTag(tag);
  for (const name of names) {
    const other = name.replace(/^refs\/tags\//, "").replace(/\^\{\}$/, "");
    if (!other.startsWith("v") || !parseVersion(other.slice(1))) continue;
    if (compareVersions(other.slice(1), version) > 0) return false;
  }
  return true;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const words = process.argv.slice(2);
  // --root DIR: another checkout than the one this file is in (release.yml).
  const at = words.indexOf("--root");
  const root = at >= 0 ? words.splice(at, 2)[1] : ROOT;
  const [command, value, ...rest] = words;
  try {
    if (rest.length > 0 || !root) throw new Error(USAGE);
    if (command === undefined) {
      console.log((await readVersion(root)).version);
    } else if (command === "set" && value) {
      const changed = await setVersion(value, root);
      console.log(
        changed.length === 0
          ? `Every place already says ${value}.`
          : `Wrote ${value} in ${changed.length} file${changed.length === 1 ? "" : "s"}:\n${changed.map((f) => `  ${f}`).join("\n")}`,
      );
    } else if (command === "check" && value) {
      const problems = await tagProblems(value, root);
      if (problems.length > 0) {
        const want = versionOfTag(value);
        console.error(
          `The tag ${value} can't be released: the code is not version ${want}.\n${problems.map((p) => `  ${p}`).join("\n")}\nRun "pnpm release:version ${want}", merge that, and tag the merged commit.`,
        );
        process.exit(1);
      }
      console.log(`The code is version ${versionOfTag(value)}, as the tag ${value} says.`);
    } else if (command === "newest" && value) {
      let listed = "";
      for await (const chunk of process.stdin) listed += chunk;
      console.log(String(isNewest(value, listed.split(/\s+/).filter(Boolean))));
    } else {
      throw new Error(USAGE);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
