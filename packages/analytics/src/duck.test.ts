import { describe, expect, it } from "vitest";
import { connect, duckSettings, LOWER_SCAN, literal, lowerDiffers } from "./duck.ts";

describe("SQL text functions as JavaScript's", () => {
  it("finds every letter DuckDB lowers differently below LOWER_SCAN", async () => {
    const db = await connect();
    try {
      // The whole of Unicode: nothing past LOWER_SCAN, so start-up needn't read it.
      const all = await lowerDiffers(db, 0x110000);
      expect(all.filter((c) => c >= LOWER_SCAN)).toEqual([]);
      expect(await lowerDiffers(db)).toEqual(all);
      // Some known ones: İ (two characters in JavaScript), and Σ (by its place).
      expect(all).toContain(0x130);
      expect(all).toContain(0x3a3);
    } finally {
      db.closeSync();
    }
  });

  it("pragnatics_js_lower and pragnatics_js_key answer as the JavaScript functions, for any text", async () => {
    const db = await connect();
    try {
      const texts = [
        "/plain-ascii/Path_1",
        "/ΟΔΟΣ ΣΑΣ",
        "/İstanbul",
        "/ｆｕｌｌ/Ｆ",
        "/xy",
        "/😀/日本語",
        "/привет/МИР",
        "/﻿bom",
        "",
      ];
      const rows = (
        await db.runAndReadAll(
          `select v, pragnatics_js_lower(v) = pragnatics_lower(v) as lower_same,
             pragnatics_js_key(v) = pragnatics_utf16_key(v) as key_same
           from (select unnest([${texts.map(literal).join(", ")}]::varchar[]) as v)`,
        )
      ).getRowObjects();
      expect(rows.filter((r) => r.lower_same !== true || r.key_same !== true)).toEqual([]);
      const lowered = await db.runAndReadAll(`select pragnatics_js_lower('/ΟΔΟΣ ΣΑΣ')`);
      expect(lowered.getRows()[0]?.[0]).toBe("/ΟΔΟΣ ΣΑΣ".toLowerCase());
    } finally {
      db.closeSync();
    }
  });
});

describe("DuckDB memory and threads", () => {
  const GB = 1024 ** 3;
  it("defaults to a quarter of the memory and one thread per 256 MB of it, at most one per CPU", () => {
    expect(duckSettings({}, { memory: 1 * GB, cpus: 2 })).toMatchObject({
      memoryLimit: "256MB",
      threads: 1,
    });
    expect(duckSettings({}, { memory: 2 * GB, cpus: 2 })).toMatchObject({
      memoryLimit: "512MB",
      threads: 2,
    });
    expect(duckSettings({}, { memory: 16 * GB, cpus: 8 })).toMatchObject({
      memoryLimit: "4096MB",
      threads: 8,
    });
    // Never below 256 MB.
    expect(duckSettings({}, { memory: 512 * 1024 ** 2, cpus: 4 })).toMatchObject({
      memoryLimit: "256MB",
      threads: 1,
    });
  });

  it("takes the settings, and refuses ones it can't read", () => {
    const machine = { memory: 8 * GB, cpus: 8 };
    expect(duckSettings({ PRAGNATICS_DUCKDB_MEMORY: "1GB" }, machine)).toMatchObject({
      memoryLimit: "1024MB",
      threads: 4,
    });
    expect(
      duckSettings({ PRAGNATICS_DUCKDB_MEMORY: "512mb", PRAGNATICS_DUCKDB_THREADS: "3" }, machine),
    ).toMatchObject({ memoryLimit: "512MB", threads: 3 });
    expect(duckSettings({ PRAGNATICS_DUCKDB_MEMORY: "50%" }, machine)).toMatchObject({
      memoryLimit: "4096MB",
    });
    for (const bad of ["lots", "0GB", "120%", "1TB"])
      expect(() => duckSettings({ PRAGNATICS_DUCKDB_MEMORY: bad }, machine)).toThrow(
        "PRAGNATICS_DUCKDB_MEMORY must be like 512MB, 2GB or 40%",
      );
    for (const bad of ["0", "two", "1.5"])
      expect(() => duckSettings({ PRAGNATICS_DUCKDB_THREADS: bad }, machine)).toThrow(
        "PRAGNATICS_DUCKDB_THREADS must be a whole number",
      );
  });

  it("the counting engine runs with them", async () => {
    const db = await connect();
    try {
      const rows = (
        await db.runAndReadAll(
          "select current_setting('threads')::int as threads, current_setting('temp_directory') as tmp",
        )
      ).getRowObjects();
      const expected = duckSettings();
      expect(rows[0]).toEqual({ threads: expected.threads, tmp: expected.tempDirectory });
    } finally {
      db.closeSync();
    }
  });
});
