import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BUILD_COMMIT_FILE, buildVersion } from "./build.ts";

describe("buildVersion", () => {
  it("is the checkout's commit", () => {
    expect(buildVersion()).toBe(
      execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    );
  });

  it("ignores PRAGNATICS_BUILD, which the server could see at run time but the web build would not", () => {
    const before = process.env.PRAGNATICS_BUILD;
    process.env.PRAGNATICS_BUILD = "abc123";
    try {
      expect(buildVersion()).not.toBe("abc123");
    } finally {
      if (before === undefined) delete process.env.PRAGNATICS_BUILD;
      else process.env.PRAGNATICS_BUILD = before;
    }
  });

  // A Docker image has no .git: the Dockerfile saves PRAGNATICS_BUILD_COMMIT in a file.
  it("without git, is the commit saved at build time, else dev", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pragnatics-build-"));
    try {
      expect(buildVersion(dir)).toBe("dev");
      const commit = "0123456789abcdef0123456789abcdef01234567";
      await writeFile(join(dir, BUILD_COMMIT_FILE), `${commit.toUpperCase()}\n`);
      expect(buildVersion(dir)).toBe(commit);
      // An empty build argument (no PRAGNATICS_BUILD_COMMIT given) or anything not a commit.
      for (const saved of ["\n", "main", "abc", "0123456789abcdef; rm -rf /"]) {
        await writeFile(join(dir, BUILD_COMMIT_FILE), saved);
        expect(buildVersion(dir), saved).toBe("dev");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
