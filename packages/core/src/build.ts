// Which build is running: the git commit the installer deployed
// (scripts/macos/install-pragnatics.sh clones each release at its commit and
// builds the web app inside that clone), so the server and the web app it
// serves report the same value. The API answers it at GET /api/version and in
// GET /api/projects/:id/updates; the web app's build reads it with the same
// function (apps/web/vite.config.ts), and a page whose own value differs from
// the server's knows a new version was deployed.
//
// Node only, no other imports: the web app's build config imports this file.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The repository (or release) folder this file is in. */
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

/**
 * Where a build that is not a git checkout saves its commit: the Docker image
 * and a downloaded release (scripts/release/package.mjs) have no .git, so the
 * build writes the commit here before the web app is built. It is never in a
 * checkout (.gitignore).
 */
export const BUILD_COMMIT_FILE = ".pragnatics-build-commit";

/**
 * The commit saved in BUILD_COMMIT_FILE at build time, else the commit of
 * the checkout this file is in (`git rev-parse HEAD`), else "dev". The saved
 * commit comes first: a downloaded release unpacked inside some other git
 * repository (a home folder kept in git) must not report that repository's
 * commit. No run-time setting can override it: the server reads its settings
 * at run time (the checkout's .env) while the web app's value is fixed when
 * it is built, so an override set in only one place would make them disagree
 * forever and the New version line would never clear. The commit is the same
 * for both because both run from the same release clone (or the same image).
 */
export function buildVersion(root: string = ROOT): string {
  try {
    const saved = readFileSync(join(root, BUILD_COMMIT_FILE), "utf8").trim().toLowerCase();
    if (/^[0-9a-f]{7,40}$/.test(saved)) return saved;
  } catch {}
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    }).trim();
  } catch {
    return "dev";
  }
}
