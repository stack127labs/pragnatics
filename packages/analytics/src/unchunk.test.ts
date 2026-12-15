import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { partFileName } from "./layout.ts";
import { dropChunkedParts } from "./writer.ts";

const dir = await mkdtemp(join(tmpdir(), "pragnatics-unchunk-"));
afterAll(() => rm(dir, { recursive: true, force: true }));

const CHUNKED = "00000000-0000-4000-8000-0000000000c1";
const PLAIN = "00000000-0000-4000-8000-0000000000c2";
const WORKING = "00000000-0000-4000-8000-0000000000c3";

async function copy(id: string, files: Record<string, string[]>, work = false) {
  const copyDir = join(dir, id);
  for (const [kind, names] of Object.entries(files)) {
    await mkdir(join(copyDir, kind), { recursive: true });
    for (const name of names) await writeFile(join(copyDir, kind, name), "x");
  }
  await writeFile(join(copyDir, "manifest.json"), '{"version":4}');
  await writeFile(join(copyDir, "profile.json"), "{}");
  if (work) {
    await mkdir(join(copyDir, ".tmp", "pageviews-2026-11-10"), { recursive: true });
    await writeFile(join(copyDir, ".tmp", "pageviews-2026-11-10", "progress.json"), "{}");
  }
}

describe("dropChunkedParts: readying the copies for an older release", () => {
  it("resets only the copies with chunk files or chunk work, keeping their single files", async () => {
    await copy(CHUNKED, {
      pageviews: [
        partFileName("2026-11-09", null),
        partFileName("2026-11-10", 1, 1, 2),
        partFileName("2026-11-10", 1, 2, 2),
      ],
      totals_days: [partFileName("2026-11", 3, 1, 1)],
    });
    await copy(PLAIN, { pageviews: [partFileName("2026-11-09", null)] });
    // The older writer's loose temp file is not chunk work.
    await mkdir(join(dir, PLAIN, ".tmp"));
    await writeFile(join(dir, PLAIN, ".tmp", "2026-11-09.csv"), "x");
    await copy(WORKING, { pageviews: [partFileName("2026-11-09", null)] }, true);
    await writeFile(join(dir, "not-a-copy.txt"), "x");

    expect((await dropChunkedParts(dir)).sort()).toEqual([CHUNKED, WORKING]);

    expect(await readdir(join(dir, CHUNKED, "pageviews"))).toEqual(["2026-11-09.parquet"]);
    expect(await readdir(join(dir, CHUNKED, "totals_days"))).toEqual([]);
    expect((await readdir(join(dir, CHUNKED))).sort()).toEqual([
      "pageviews",
      "profile.json",
      "totals_days",
    ]);
    expect((await readdir(join(dir, WORKING))).sort()).toEqual(["pageviews", "profile.json"]);
    // The plain copy keeps its manifest: still answered as before.
    expect((await readdir(join(dir, PLAIN))).sort()).toEqual([
      ".tmp",
      "manifest.json",
      "pageviews",
      "profile.json",
    ]);
    // Again: nothing left to do.
    expect(await dropChunkedParts(dir)).toEqual([]);
    expect(await dropChunkedParts(join(dir, "missing"))).toEqual([]);
  });
});
