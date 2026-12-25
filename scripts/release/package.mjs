// Makes the files people download from a release page, from a checkout whose
// packages are installed and whose dashboard is built:
//
//   pnpm install --frozen-lockfile && pnpm --filter @pragnatics/web build
//   node scripts/release/package.mjs --out DIR [--source DIR]
//
//   DIR/pragnatics-VERSION.tar.gz   the server compiled to JavaScript, the built
//                                   dashboard and the launcher (./pragnatics):
//                                   what the Docker image runs, for a server without Docker
//   DIR/compose.yaml                Docker Compose: the two files a Docker
//   DIR/env.example                 install needs (saved as .env), without the repository
//   DIR/SHA256SUMS                  checks a download: sha256sum -c SHA256SUMS
//
// --source is the checkout to package (default: the one this file is in).
// The release workflow packages the tag's checkout with this file from the
// branch it runs on (.github/workflows/release.yml), so this file must keep
// working for an older release: it takes the launcher from its own folder,
// and everything else from --source.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readVersion } from "./version.mjs";

const run = promisify(execFile);
const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROOT = fileURLToPath(new URL("../..", import.meta.url));

/** The launcher this folder puts in the download as ./pragnatics. */
const LAUNCHER = "pragnatics";
/** The commit the download reports as its version (packages/core/src/build.ts). */
const BUILD_COMMIT_FILE = ".pragnatics-build-commit";

const exists = (path) =>
  stat(path).then(
    () => true,
    () => false,
  );

/** The download's file names for a version. */
export function downloadNames(version) {
  return {
    folder: `pragnatics-${version}`,
    archive: `pragnatics-${version}.tar.gz`,
    compose: "compose.yaml",
    // GitHub renames a download that starts with a dot, so it has none.
    settings: "env.example",
    sums: "SHA256SUMS",
  };
}

/** The lines of a SHA256SUMS file for `names` in `dir`, as `sha256sum -c` reads them. */
export async function sha256Sums(dir, names) {
  let text = "";
  for (const name of names) {
    const hash = createHash("sha256")
      .update(await readFile(join(dir, name)))
      .digest("hex");
    text += `${hash}  ${name}\n`;
  }
  return text;
}

/**
 * Writes the downloads of `source` into `out` and returns their names (see
 * the top of this file). `commit` is the version the download reports;
 * without it, the commit of `source`'s checkout.
 */
export async function packageRelease({ source = ROOT, out, commit, log = console.log }) {
  source = resolve(source);
  out = resolve(out);
  const { version } = await readVersion(source);
  const names = downloadNames(version);
  await mkdir(out, { recursive: true });
  if ((await readdir(out)).length > 0)
    throw new Error(`${out} is not empty. Give --out a new or empty folder.`);
  if (!commit) {
    commit = (await run("git", ["rev-parse", "HEAD"], { cwd: source })).stdout.trim();
  }
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`"${commit}" is not a commit.`);

  // The same folder the Docker image is made of, compiled by the source's own build.
  const tree = join(out, names.folder);
  await run(process.execPath, [join(source, "scripts/build-server.mjs"), "--release", tree], {
    cwd: source,
  });
  await writeFile(join(tree, BUILD_COMMIT_FILE), `${commit}\n`);
  await copyFile(join(source, ".env.example"), join(tree, ".env.example"));
  await copyFile(join(HERE, LAUNCHER), join(tree, LAUNCHER));
  await chmod(join(tree, LAUNCHER), 0o755);
  for (const path of ["node_modules", ".env"]) {
    if (await exists(join(tree, path))) throw new Error(`${path} must not be in a download.`);
  }

  // Owned by root in the archive, whoever built it. GNU tar and macOS' tar
  // spell that differently.
  const gnu = (await run("tar", ["--version"])).stdout.includes("GNU");
  const owner = gnu ? ["--owner=0", "--group=0", "--numeric-owner"] : ["--uid", "0", "--gid", "0"];
  await run("tar", ["-czf", join(out, names.archive), ...owner, "-C", out, names.folder], {
    // macOS' tar would add a "._" file for every file with extended attributes.
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  await rm(tree, { recursive: true });

  await copyFile(join(source, "compose.yaml"), join(out, names.compose));
  await copyFile(join(source, ".env.example"), join(out, names.settings));
  const files = [names.archive, names.compose, names.settings];
  await writeFile(join(out, names.sums), await sha256Sums(out, files));
  files.push(names.sums);
  for (const name of files) {
    log(`${name}  ${((await stat(join(out, name))).size / 1024).toFixed(0)} KB`);
  }
  return { version, commit, files };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const words = process.argv.slice(2);
  const take = (flag) => {
    const at = words.indexOf(flag);
    return at >= 0 ? words.splice(at, 2)[1] : undefined;
  };
  const out = take("--out");
  const source = take("--source");
  const commit = take("--commit");
  try {
    if (!out || words.length > 0) {
      throw new Error(
        "Usage: node scripts/release/package.mjs --out DIR [--source DIR] [--commit COMMIT]",
      );
    }
    const made = await packageRelease({ out, source, commit });
    console.log(
      `Pragnatics ${made.version} (${made.commit.slice(0, 7)}) packaged in ${resolve(out)}`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.stderr || error.message : error);
    process.exit(1);
  }
}
