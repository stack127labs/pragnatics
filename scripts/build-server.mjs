// Compiles the server's TypeScript to plain JavaScript, for the Docker image:
// the server, the worker, the command-line tool and the database migrations
// then run with node alone, without tsx or any other build tool.
//
//   pnpm build:server                          writes dist/ in every package below
//   node scripts/build-server.mjs --release DIR
//                                              also copies what a server needs to DIR
//                                              (the Dockerfile installs its packages there)
//   node --conditions=pragnatics-compiled apps/api/dist/index.js    runs it
//
// How it fits together:
// - Every workspace package the three apps use is compiled on its own, into
//   its own dist/ folder. Outside packages (and other @pragnatics/* packages)
//   stay imports, so node finds them exactly as it does for the TypeScript.
// - A package's package.json names both files for each export: the
//   TypeScript ("default", what tsx, the tests and the dashboard build read)
//   and the compiled file (the "pragnatics-compiled" condition). Running node
//   with --conditions=pragnatics-compiled picks the compiled one.
// - All compiled files of a package sit directly in dist/, next to src/. So a
//   path a file works out from its own location (import.meta.url) is the same
//   compiled as it is in src/. The build stops if a file deeper than that
//   uses its own location.

import { cp, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** The package.json export condition that names a compiled file. */
export const CONDITION = "pragnatics-compiled";

/** What runs on a server. Every workspace package these use is compiled too. */
const APPS = ["apps/api", "apps/worker", "apps/cli"];

/** Files that are started directly and are not a package export, as output name → source. */
const STARTED = {
  "apps/api": { index: "src/index.ts" },
  "apps/worker": { index: "src/index.ts" },
  "apps/cli": { index: "src/index.ts" },
  "packages/db": { migrate: "scripts/migrate.ts" },
};

/** Copied to a release as they are, besides each package's package.json and dist/. */
const RELEASE_FILES = [
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
  "packages/tracker/NOTICE.md",
  "packages/db/migrations",
  "apps/web/dist",
  "brand",
  "scripts/docker/entrypoint.sh",
  "scripts/wait-for-api.mjs",
];
/** Copied when it is there: the commit a Docker build saves (packages/core/src/build.ts). */
const RELEASE_OPTIONAL = [".pragnatics-build-commit"];

const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const exists = (path) =>
  stat(path).then(
    () => true,
    () => false,
  );

/** Every workspace package, as name → { dir, pkg }. */
async function workspace(root) {
  const found = new Map();
  for (const group of ["apps", "packages"]) {
    for (const entry of await readdir(join(root, group), { withFileTypes: true })) {
      const dir = `${group}/${entry.name}`;
      if (!entry.isDirectory() || !(await exists(join(root, dir, "package.json")))) continue;
      const pkg = await readJson(join(root, dir, "package.json"));
      found.set(pkg.name, { dir, pkg });
    }
  }
  return found;
}

/** The apps and every workspace package they depend on, directly or not. */
export async function serverPackages(root = ROOT) {
  const all = await workspace(root);
  const byDir = new Map([...all.values()].map((p) => [p.dir, p]));
  const picked = new Map();
  const add = (p) => {
    if (picked.has(p.dir)) return;
    picked.set(p.dir, p);
    for (const [name, spec] of Object.entries(p.pkg.dependencies ?? {})) {
      if (!String(spec).startsWith("workspace:")) continue;
      const dep = all.get(name);
      if (!dep) throw new Error(`${p.dir}: ${name} is not a package of this workspace`);
      add(dep);
    }
  };
  for (const dir of APPS) {
    const app = byDir.get(dir);
    if (!app) throw new Error(`${dir} has no package.json`);
    add(app);
  }
  return [...picked.values()].sort((a, b) => a.dir.localeCompare(b.dir));
}

/**
 * A package's files to compile, as output name → source: every export, plus
 * the files started directly. Throws when an export doesn't name its
 * compiled file the way this build writes it. An app is only started, never
 * imported, so only its started files are compiled.
 */
export function entryPoints({ dir, pkg }) {
  const entries = { ...(STARTED[dir] ?? {}) };
  if (dir.startsWith("apps/")) return entries;
  for (const [key, target] of Object.entries(pkg.exports ?? {})) {
    const name = key === "." ? "index" : key.replace(/^\.\//, "");
    const source = target?.default;
    const want = `./dist/${name}.js`;
    if (
      name.includes("/") ||
      typeof source !== "string" ||
      !/^\.\/src\/.+\.ts$/.test(source) ||
      target[CONDITION] !== want
    ) {
      throw new Error(
        `${dir}/package.json: export "${key}" must be { "${CONDITION}": "${want}", "default": "./src/….ts" }, so the Docker image can load the compiled file.`,
      );
    }
    if (entries[name] && entries[name] !== source.slice(2)) {
      throw new Error(`${dir}: two files would both be compiled to dist/${name}.js`);
    }
    entries[name] = source.slice(2);
  }
  return entries;
}

/** Compiles one package into its dist/ folder. Returns how many files it wrote. */
async function compile(root, p) {
  const dir = join(root, p.dir);
  const entries = entryPoints(p);
  await rm(join(dir, "dist"), { recursive: true, force: true });
  if (Object.keys(entries).length === 0) return 0;
  const result = await build({
    absWorkingDir: dir,
    entryPoints: entries,
    outdir: "dist",
    entryNames: "[name]",
    // Code two entries share, next to them in dist/.
    chunkNames: "shared-[hash]",
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "node",
    target: "node22",
    // Every package import stays an import: node resolves it when it runs.
    packages: "external",
    // Errors name the TypeScript file and line (node --enable-source-maps).
    sourcemap: true,
    sourcesContent: false,
    metafile: true,
    logLevel: "warning",
  });
  for (const input of Object.keys(result.metafile.inputs)) {
    // src/x.ts and scripts/x.ts are as deep as dist/x.js: their paths stay right.
    if (input.split("/").length === 2) continue;
    const text = await readFile(join(dir, input), "utf8");
    if (/import\.meta\.(url|dirname|filename)/.test(text)) {
      throw new Error(
        `${p.dir}/${input} uses its own location (import.meta), but it is compiled into ${p.dir}/dist/, one folder up from where it is. Move that code to a file directly in ${p.dir}/src/.`,
      );
    }
  }
  return Object.keys(result.metafile.outputs).filter((f) => f.endsWith(".js")).length;
}

/** Compiles every server package. Returns the packages it compiled. */
export async function buildServer(root = ROOT, log = console.log) {
  const packages = await serverPackages(root);
  for (const p of packages) {
    const files = await compile(root, p);
    if (files > 0) log(`${p.dir}/dist: ${files} file${files === 1 ? "" : "s"}`);
  }
  return packages;
}

/**
 * Copies what a server needs into `out`: each compiled package's
 * package.json and dist/, the migrations, the built dashboard, and the files
 * `pnpm install --prod --frozen-lockfile` needs to add the packages.
 */
export async function writeRelease(out, packages, root = ROOT) {
  if ((await exists(out)) && (await readdir(out)).length > 0) {
    throw new Error(`${out} is not empty. Give --release a new or empty folder.`);
  }
  const copy = async (path) => {
    await mkdir(dirname(join(out, path)), { recursive: true });
    await cp(join(root, path), join(out, path), { recursive: true });
  };
  for (const path of RELEASE_FILES) {
    if (!(await exists(join(root, path)))) {
      const hint =
        path === "apps/web/dist"
          ? " Build the dashboard first: pnpm --filter @pragnatics/web build"
          : "";
      throw new Error(`${path} is missing.${hint}`);
    }
    await copy(path);
  }
  for (const path of RELEASE_OPTIONAL) if (await exists(join(root, path))) await copy(path);
  for (const p of packages) {
    await copy(join(p.dir, "package.json"));
    if (await exists(join(root, p.dir, "dist"))) await copy(join(p.dir, "dist"));
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--release");
  const out = at >= 0 ? args[at + 1] : undefined;
  if ((at >= 0 && !out) || args.length > (at >= 0 ? 2 : 0)) {
    console.error("Usage: node scripts/build-server.mjs [--release DIR]");
    process.exit(1);
  }
  try {
    const packages = await buildServer();
    if (out) {
      await writeRelease(out, packages);
      console.log(`Release written to ${out}`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
