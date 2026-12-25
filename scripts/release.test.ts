// The release tools (scripts/release/): the version the code reports and the
// tag that may release it, the downloads of a release page, and its text.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { serverPackages } from "./build-server.mjs";
import { releaseNotes } from "./release/notes.mjs";
import { downloadNames, packageRelease } from "./release/package.mjs";
import {
  channelOf,
  compareVersions,
  isNewest,
  parseVersion,
  readVersion,
  setVersion,
  tagProblems,
  versionOfTag,
} from "./release/version.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function folder(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "pragnatics-release-"));
  made.push(root);
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
}

const CORE = "packages/core/src/index.ts";
const core = (version: string, channel: string) =>
  `// Core.\n\nexport const PRAGNATICS_VERSION = "${version}";\n\nexport type ReleaseChannel = "alpha" | "beta" | "stable";\nexport const RELEASE_CHANNEL: ReleaseChannel = "${channel}";\n`;
const pkg = (name: string, version: string) =>
  `${JSON.stringify({ name, version, type: "module" }, null, 2)}\n`;

/** A checkout with only what the version tools read. */
const versioned = (version = "0.1.0-alpha.0", channel = "alpha") =>
  folder({
    [CORE]: core(version, channel),
    "packages/core/package.json": pkg("@fixture/core", version),
    "apps/api/package.json": pkg("@fixture/api", version),
    "apps/web/package.json": pkg("@fixture/web", version),
  });

describe("release version", () => {
  it("reads a version and refuses what isn't one", () => {
    expect(parseVersion("0.2.0")).toEqual({ numbers: [0, 2, 0], pre: [] });
    expect(parseVersion("1.12.3-alpha.4")).toEqual({ numbers: [1, 12, 3], pre: ["alpha", "4"] });
    for (const bad of ["", "v0.2.0", "0.2", "0.2.0-", "0.2.0+build", "0.2.0 ", "latest"]) {
      expect(parseVersion(bad), bad).toBeNull();
    }
    expect(versionOfTag("v0.2.0-beta.1")).toBe("0.2.0-beta.1");
    for (const bad of ["0.2.0", "v0.2", "vlatest", "release-0.2.0", "v0.2.0; rm -rf /"]) {
      expect(() => versionOfTag(bad), bad).toThrow(/is not a release tag/);
    }
  });

  it("orders versions the way semver does", () => {
    const sorted = [
      "0.1.0-alpha.0",
      "0.1.0-alpha.1",
      "0.1.0-alpha.10",
      "0.1.0-beta.0",
      "0.1.0",
      "0.1.1",
      "0.2.0-alpha.0",
      "0.10.0",
      "1.0.0",
    ];
    for (let i = 0; i < sorted.length; i++) {
      for (let j = 0; j < sorted.length; j++) {
        expect(Math.sign(compareVersions(sorted[i], sorted[j])), `${sorted[i]} ${sorted[j]}`).toBe(
          Math.sign(i - j),
        );
      }
    }
  });

  it("knows a version's channel", () => {
    expect(channelOf("0.2.0")).toBe("stable");
    expect(channelOf("0.2.0-alpha.3")).toBe("alpha");
    expect(channelOf("0.2.0-beta.0")).toBe("beta");
    expect(() => channelOf("0.2.0-rc.1")).toThrow(/-alpha\.N or -beta\.N/);
  });

  it("a release is the newest one unless a newer version is tagged", () => {
    const listed = [
      "0123456789abcdef0123456789abcdef01234567",
      "refs/tags/v0.1.0-alpha.0",
      "refs/tags/v0.1.0^{}",
      "refs/tags/not-a-release",
      "v0.1.1-alpha.0",
    ];
    expect(isNewest("v0.1.1-alpha.0", listed)).toBe(true);
    expect(isNewest("v0.1.1", listed)).toBe(true);
    expect(isNewest("v0.1.0", listed)).toBe(false);
    expect(isNewest("v0.1.0-alpha.0", listed)).toBe(false);
    expect(isNewest("v0.1.0-alpha.0", [])).toBe(true);
  });

  // The rule every release depends on: one version, written the same everywhere.
  it("this repository says one version in every place, on the channel it belongs to", async () => {
    const { version, channel, places } = await readVersion(ROOT);
    expect(parseVersion(version), version).not.toBeNull();
    expect(channel).toBe(channelOf(version));
    expect(places.filter((p) => p.version !== version)).toEqual([]);
    expect(await tagProblems(`v${version}`, ROOT)).toEqual([]);
    // Every app and package has a place, the dashboard too.
    const files = places.map((p) => p.file);
    expect(files).toEqual(expect.arrayContaining([CORE, "apps/web/package.json"]));
    for (const p of await serverPackages(ROOT)) expect(files).toContain(`${p.dir}/package.json`);
  });

  it("a tag for another version than the code is refused, naming each place", async () => {
    const root = await versioned("0.1.0-alpha.0", "alpha");
    expect(await tagProblems("v0.1.0-alpha.0", root)).toEqual([]);
    const problems = await tagProblems("v0.1.0-alpha.1", root);
    expect(problems).toHaveLength(4);
    expect(problems).toContain(`${CORE} says 0.1.0-alpha.0`);
    expect(problems).toContain("apps/web/package.json says 0.1.0-alpha.0");
    // One place left behind is enough.
    await writeFile(join(root, "apps/api/package.json"), pkg("@fixture/api", "0.0.9"));
    expect(await tagProblems("v0.1.0-alpha.0", root)).toEqual(["apps/api/package.json says 0.0.9"]);
  });

  it("writes a new version in every place, and its channel", async () => {
    const root = await versioned("0.1.0-alpha.0", "alpha");
    const changed = await setVersion("0.2.0", root);
    expect(changed.sort()).toEqual(
      [CORE, "apps/api/package.json", "apps/web/package.json", "packages/core/package.json"].sort(),
    );
    expect(await readVersion(root)).toMatchObject({ version: "0.2.0", channel: "stable" });
    expect(await tagProblems("v0.2.0", root)).toEqual([]);
    // Nothing else in the files moved.
    expect(await readFile(join(root, CORE), "utf8")).toBe(core("0.2.0", "stable"));
    expect(await readFile(join(root, "apps/api/package.json"), "utf8")).toBe(
      pkg("@fixture/api", "0.2.0"),
    );
    expect(await setVersion("0.2.0", root)).toEqual([]);
    await expect(setVersion("0.3", root)).rejects.toThrow(/is not a version/);
    await expect(setVersion("0.3.0-rc.1", root)).rejects.toThrow(/-alpha\.N or -beta\.N/);
    expect((await readVersion(root)).version).toBe("0.2.0");
  });

  it("the command fails for a tag the code doesn't match, and says what to run", async () => {
    const root = await versioned("0.1.0-alpha.0", "alpha");
    const script = join(HERE, "release/version.mjs");
    const run = (...args: string[]) =>
      execFileSync(process.execPath, [script, ...args, "--root", root], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    expect(run().trim()).toBe("0.1.0-alpha.0");
    expect(run("check", "v0.1.0-alpha.0")).toContain("as the tag v0.1.0-alpha.0 says");
    let message = "";
    try {
      run("check", "v0.1.0");
    } catch (error) {
      message = String((error as { stderr?: string }).stderr);
    }
    expect(message).toContain("The tag v0.1.0 can't be released");
    expect(message).toContain('pnpm release:version 0.1.0"');
  });
});

describe("release downloads", () => {
  /**
   * A checkout as the release workflow has it: installed and built. The
   * build here only writes a folder, as scripts/build-server.mjs --release does.
   */
  const source = () =>
    versioned("0.3.0-beta.2", "beta").then(async (root) => {
      const files: Record<string, string> = {
        "compose.yaml": "services: {}\n",
        ".env.example": "DATABASE_URL=\n",
        "scripts/build-server.mjs": `import { mkdir, writeFile } from "node:fs/promises";
const out = process.argv[process.argv.indexOf("--release") + 1];
await mkdir(out + "/apps/api/dist", { recursive: true });
await writeFile(out + "/apps/api/dist/index.js", "console.log('server');\\n");
await writeFile(out + "/package.json", "{}\\n");
`,
      };
      for (const [path, text] of Object.entries(files)) {
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), text);
      }
      return root;
    });
  const COMMIT = "0123456789abcdef0123456789abcdef01234567";

  it("makes the app, the two Docker files and their checksums", async () => {
    const root = await source();
    const out = join(await folder({}), "downloads");
    const madeFiles = await packageRelease({ source: root, out, commit: COMMIT, log: () => {} });
    const names = downloadNames("0.3.0-beta.2");
    expect(madeFiles).toMatchObject({ version: "0.3.0-beta.2", commit: COMMIT });
    expect((await readdir(out)).sort()).toEqual(
      ["SHA256SUMS", "compose.yaml", "env.example", "pragnatics-0.3.0-beta.2.tar.gz"].sort(),
    );
    expect(await readFile(join(out, names.compose), "utf8")).toBe("services: {}\n");
    expect(await readFile(join(out, names.settings), "utf8")).toBe("DATABASE_URL=\n");

    // Every download is in SHA256SUMS with its own checksum, in sha256sum's format.
    const sums = await readFile(join(out, names.sums), "utf8");
    for (const name of [names.archive, names.compose, names.settings]) {
      const hash = createHash("sha256")
        .update(await readFile(join(out, name)))
        .digest("hex");
      expect(sums).toContain(`${hash}  ${name}\n`);
    }
    expect(sums.trim().split("\n")).toHaveLength(3);

    // The app unpacks into one folder named after the version.
    const unpacked = await folder({});
    execFileSync("tar", ["-xzf", join(out, names.archive), "-C", unpacked]);
    expect(await readdir(unpacked)).toEqual([names.folder]);
    const app = join(unpacked, names.folder);
    expect((await readdir(app)).sort()).toEqual(
      [".env.example", ".pragnatics-build-commit", "apps", "package.json", "pragnatics"].sort(),
    );
    expect(await readFile(join(app, ".pragnatics-build-commit"), "utf8")).toBe(`${COMMIT}\n`);
    expect((await stat(join(app, "pragnatics"))).mode & 0o111).toBe(0o111);
    expect(await readFile(join(app, "pragnatics"), "utf8")).toBe(
      await readFile(join(HERE, "release/pragnatics"), "utf8"),
    );
  });

  it("refuses a folder that has files, and a commit that isn't one", async () => {
    const root = await source();
    const out = await folder({ "old.txt": "x" });
    await expect(
      packageRelease({ source: root, out, commit: COMMIT, log: () => {} }),
    ).rejects.toThrow(/is not empty/);
    await expect(
      packageRelease({ source: root, out: join(out, "new"), commit: "main", log: () => {} }),
    ).rejects.toThrow(/is not a commit/);
  });

  it("the launcher explains itself, and asks for the packages before it runs", async () => {
    const app = await folder({});
    const launcher = join(app, "pragnatics");
    await writeFile(launcher, await readFile(join(HERE, "release/pragnatics")), { mode: 0o755 });
    const run = (...args: string[]) => {
      try {
        return {
          code: 0,
          text: execFileSync(launcher, args, {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          }),
        };
      } catch (error) {
        const failed = error as { status: number; stdout: string; stderr: string };
        return { code: failed.status, text: failed.stdout + failed.stderr };
      }
    };
    const help = run("help");
    expect(help.code).toBe(0);
    for (const word of [
      "./pragnatics migrate",
      "./pragnatics api",
      "./pragnatics worker",
      "cli ARGS",
    ]) {
      expect(help.text).toContain(word);
    }
    expect(help.text).not.toContain("#");
    // No command, or an unknown one: the same text, as a failure.
    expect(run()).toEqual({ code: 1, text: help.text });
    expect(run("start")).toEqual({ code: 1, text: help.text });
    const early = run("api");
    expect(early.code).toBe(1);
    expect(early.text).toContain("pnpm install --prod --frozen-lockfile");
  });
});

describe("release notes", () => {
  it("names this release's downloads, image and guide", () => {
    const text = releaseNotes("v0.3.0", "example/pragnatics");
    const download = "https://github.com/example/pragnatics/releases/download/v0.3.0";
    expect(text).toContain(`curl -fLO ${download}/compose.yaml`);
    expect(text).toContain(`curl -fL -o .env ${download}/env.example`);
    expect(text).toContain(`curl -fLO ${download}/pragnatics-0.3.0.tar.gz`);
    expect(text).toContain("tar -xzf pragnatics-0.3.0.tar.gz && cd pragnatics-0.3.0");
    expect(text).toContain("PRAGNATICS_IMAGE=ghcr.io/example/pragnatics:0.3.0");
    expect(text).toContain("https://github.com/example/pragnatics/blob/v0.3.0/docs/self-host.md");
    expect(text).toContain(`curl -fLO ${download}/SHA256SUMS`);
    // A stable release carries no warning; an early one does.
    expect(text).not.toMatch(/alpha|beta/);
    expect(releaseNotes("v0.3.0-alpha.1")).toMatch(/^This is an alpha release/);
    expect(releaseNotes("v0.3.0-beta.1")).toMatch(/^This is a beta release/);
    // An image name is lowercase, whatever the repository's.
    expect(releaseNotes("v0.3.0", "Example/Pragnatics")).toContain(
      "ghcr.io/example/pragnatics:0.3.0",
    );
    expect(() => releaseNotes("0.3.0")).toThrow(/is not a release tag/);
  });

  // Every command the notes print must exist in the launcher they ship with.
  it("only names launcher commands the launcher has", async () => {
    const launcher = await readFile(join(HERE, "release/pragnatics"), "utf8");
    const used = [...releaseNotes("v0.3.0").matchAll(/\.\/pragnatics (\w+)/g)].map((m) => m[1]);
    expect(used.length).toBeGreaterThan(0);
    for (const command of used)
      expect(launcher, command).toMatch(new RegExp(`^  ${command}\\)`, "m"));
  });
});
