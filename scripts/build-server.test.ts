// The compiled build's rules (scripts/build-server.mjs), checked without
// compiling: which packages the Docker image holds, and that every package
// names its compiled file for each export, so node can load it there.

import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildServer, CONDITION, entryPoints, serverPackages } from "./build-server.mjs";

/** A tiny workspace in a temporary folder: the three apps and one package, "lib". */
async function fixture(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "pragnatics-build-"));
  const all: Record<string, string> = {
    "packages/lib/package.json": JSON.stringify({
      name: "@fixture/lib",
      type: "module",
      exports: { ".": { [CONDITION]: "./dist/index.js", default: "./src/index.ts" } },
    }),
    "packages/lib/note.txt": "read from the package folder",
    ...files,
  };
  for (const app of ["api", "worker", "cli"]) {
    all[`apps/${app}/package.json`] = JSON.stringify({
      name: `@fixture/${app}`,
      type: "module",
      dependencies: { "@fixture/lib": "workspace:*" },
    });
    all[`apps/${app}/src/index.ts`] ??=
      'import { note } from "@fixture/lib";\nconst text: string = note();\nconsole.log(text);\n';
    // What pnpm does for a workspace dependency.
    await mkdir(join(root, `apps/${app}/node_modules/@fixture`), { recursive: true });
    await symlink(join(root, "packages/lib"), join(root, `apps/${app}/node_modules/@fixture/lib`));
  }
  for (const [path, text] of Object.entries(all)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
}

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("build-server", () => {
  it("compiles the three apps and every workspace package they use, not the dashboard", async () => {
    const dirs = (await serverPackages()).map((p: { dir: string }) => p.dir);
    expect(dirs).toEqual(expect.arrayContaining(["apps/api", "apps/worker", "apps/cli"]));
    expect(dirs).toEqual(expect.arrayContaining(["packages/core", "packages/db", "packages/sync"]));
    expect(dirs).not.toContain("apps/web");
  });

  it("every package the image holds names a compiled file for each of its exports", async () => {
    for (const p of await serverPackages()) {
      // Throws, naming the package and the export, when one is missing.
      const entries = entryPoints(p);
      for (const source of Object.values(entries)) expect(source).toMatch(/\.ts$/);
    }
  });

  it("starts the server, the worker, the tool and the migrations from compiled files", async () => {
    const byDir = new Map(
      (await serverPackages()).map((p: { dir: string }) => [p.dir, entryPoints(p)]),
    );
    expect(byDir.get("apps/api")).toEqual({ index: "src/index.ts" });
    expect(byDir.get("apps/worker")).toEqual({ index: "src/index.ts" });
    expect(byDir.get("apps/cli")).toEqual({ index: "src/index.ts" });
    expect(byDir.get("packages/db")).toMatchObject({
      index: "src/index.ts",
      migrate: "scripts/migrate.ts",
    });
  });

  it("compiles a package so node runs it without TypeScript, and a file still finds its folder", async () => {
    const root = await fixture({
      "packages/lib/src/index.ts":
        'import { readFileSync } from "node:fs";\nexport const note = (): string => readFileSync(new URL("../note.txt", import.meta.url), "utf8");\n',
    });
    made.push(root);
    await buildServer(root, () => {});
    // Without the TypeScript, only the compiled files can answer.
    await rm(join(root, "packages/lib/src"), { recursive: true });
    await rm(join(root, "apps/api/src"), { recursive: true });
    const out = execFileSync(
      process.execPath,
      [`--conditions=${CONDITION}`, join(root, "apps/api/dist/index.js")],
      { encoding: "utf8" },
    );
    expect(out.trim()).toBe("read from the package folder");
  });

  it("stops when a file deeper than src/ uses its own location", async () => {
    const root = await fixture({
      "packages/lib/src/index.ts": 'export { note } from "./deep/where.ts";\n',
      "packages/lib/src/deep/where.ts":
        'export const note = (): string => new URL("../../note.txt", import.meta.url).href;\n',
    });
    made.push(root);
    await expect(buildServer(root, () => {})).rejects.toThrow(
      /packages\/lib\/src\/deep\/where\.ts uses its own location/,
    );
  });

  it("refuses an export that has no compiled file", () => {
    const pkg = (exports: unknown) => ({ dir: "packages/example", pkg: { exports } });
    expect(() => entryPoints(pkg({ ".": "./src/index.ts" }))).toThrow(/packages\/example/);
    expect(() =>
      entryPoints(
        pkg({ "./range": { [CONDITION]: "./dist/other.js", default: "./src/range.ts" } }),
      ),
    ).toThrow(/"\.\/range"/);
    expect(
      entryPoints(
        pkg({ "./range": { [CONDITION]: "./dist/range.js", default: "./src/range.ts" } }),
      ),
    ).toEqual({ range: "src/range.ts" });
  });
});
