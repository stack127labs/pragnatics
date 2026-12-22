// The CLI's two-word commands: every one the help shows runs (aliases.ts),
// tried through the real CLI without a database (a missing flag answers
// before one is needed).

import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createDb, resetDatabase, schema } from "@pragnatics/db";
import { describe, expect, it } from "vitest";
import { aliases, commandName } from "./aliases.ts";

const INDEX = fileURLToPath(new URL("./index.ts", import.meta.url));
// The commands and the help text live in commands/*.ts; index.ts joins them.
const COMMANDS = fileURLToPath(new URL("./commands/", import.meta.url));
const source = readdirSync(COMMANDS)
  .filter((file) => file.endsWith(".ts"))
  .sort()
  .map((file) => readFileSync(`${COMMANDS}${file}`, "utf8"))
  .join("\n");

const url = process.env.TEST_DATABASE_URL;

/** The CLI run with these words, without env files; a database only when given. */
function cli(...words: string[]) {
  return cliWith("", ...words);
}
function cliWith(database: string, ...words: string[]) {
  const env = { ...process.env, DATABASE_URL: database, TEST_DATABASE_URL: "" };
  const out = spawnSync(process.execPath, ["--import", "tsx", INDEX, ...words], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
    env,
    timeout: 60_000,
  });
  return `${out.stdout}${out.stderr}`;
}

describe("CLI commands of two words", () => {
  it("runs project recount and project page-rules", () => {
    const rest = ["recount", "--project", "x"];
    expect(commandName("project", rest)).toBe("project:recount");
    expect(rest).toEqual(["--project", "x"]);
    expect(commandName("project", ["page-rules"])).toBe("project:page-rules");
    expect(commandName("status", [])).toBe("status");
  });

  it("names a command that exists for every two-word command, and has one for each the help shows", () => {
    for (const target of Object.values(aliases)) expect(source).toContain(`async "${target}"()`);
    const shown = [...source.matchAll(/^ {2}(project|connector) ([a-z0-9-]+)/gm)].map(
      (m) => `${m[1]} ${m[2]}`,
    );
    expect(shown.length).toBeGreaterThan(10);
    for (const words of shown) expect(aliases[words], words).toBeDefined();
  });

  it("answers project recount and project page-rules through the real CLI", () => {
    for (const words of [
      ["project", "recount"],
      ["project", "page-rules"],
    ]) {
      const out = cli(...words);
      expect(out).not.toMatch(/Unknown command/);
      expect(out).toMatch(/--project/);
    }
    expect(cli("project", "no-such")).toMatch(/Unknown command "project"/);
  }, 120_000);
});

describe.skipIf(!url)("CLI on a GitHub project", () => {
  it("says page rules and the site reader don't apply", async () => {
    const conn = createDb(url as string);
    try {
      await resetDatabase(conn.db);
      const [project] = await conn.db
        .insert(schema.projects)
        .values({ name: "Repo", type: "github" })
        .returning();
      const id = project?.id as string;
      expect(cliWith(url as string, "project", "page-rules", "--project", id)).toMatch(
        /GitHub project: page rules are for website connectors/,
      );
      expect(cliWith(url as string, "site", "status", "--project", id)).toMatch(
        /GitHub project: the site reader reads websites/,
      );
    } finally {
      await conn.close();
    }
  }, 120_000);
});
