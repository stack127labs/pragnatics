// GA4 filter probe: finds how long a page path filter the GA4 Data API takes.
// Pragnatics splits a long page group into
// several FULL_REGEXP expressions in one orGroup (GA4_REGEX_MAX_CHARS per
// expression, GA4_REGEX_MAX_EXPRESSIONS of them, GA4_REGEX_MAX_TOTAL_CHARS in
// all). Google documents no limit; this script asks GA4 itself. Its run on
// 2026-12-07 on one property set those limits (see their comment).
//
// What it does, for one GA4 connector in the database you pass:
// - reads the connector and its saved key the same way the sync's live range
//   asks do (connectorKeys: the first key), and builds the same client;
// - sends read-only runReport questions (activeUsers and sessions over the
//   last --days days, no dimension) with growing pagePath filters:
//   1. one FULL_REGEXP expression of N characters, for each N in --sizes;
//   2. K expressions of --part-chars characters each in one orGroup, for
//      each K in --parts;
//   3. with --group, the real question Pragnatics would send for that page
//      group (rangeQuestion), with its size;
// - prints, for each, whether GA4 took it, how long it took, the tokens it
//   cost, and GA4's error when it did not.
// The patterns of 1 and 2 are made-up page paths (/pragnatics-filter-probe/…) that
// match no real page: GA4 answers 0, which is fine, the point is whether it
// takes the filter.
//
// It writes nothing: every database session is read-only, and it only selects
// the connector, its key and (with --group) the group's pages and rules. It
// never prints the key. It stops at GA4's first quota answer (429). Each
// question costs a few GA4 tokens of the property's budget (a long filter
// may cost more); the defaults send about 20 questions.
//
// Run from the repo root, on a machine with the database and the key used to
// save connector keys (PRAGNATICS_SECRET_KEY):
//
//   cd packages/sync
//   node --import tsx --env-file-if-exists=../../.env scripts/ga4-filter-probe.ts \
//     --connector <connector id> [--group <group id or name> --project <project id>] \
//     [--sizes 1000,10000,30000,100000,300000,1000000] [--parts 2,5,10,25,50,100] \
//     [--part-chars 10000] [--days 28]
//
// Env: DATABASE_URL (the database to read), PRAGNATICS_SECRET_KEY.

import { parseArgs } from "node:util";
import { Ga4Client, ga4Config, ga4Key, HttpError } from "@pragnatics/connectors";
import { decryptSecret } from "@pragnatics/core";
import { analyticsConnector, createDb, schema } from "@pragnatics/db";
import { eq } from "drizzle-orm";
import { connectorKeys } from "../src/credentials.ts";
import { describeError } from "../src/engine.ts";
import {
  GA4_REGEX_MAX_CHARS,
  GA4_REGEX_MAX_EXPRESSIONS,
  GA4_REGEX_MAX_TOTAL_CHARS,
  rangeQuestion,
  regexSize,
} from "../src/ga4-range-visitors.ts";

const { values: args } = parseArgs({
  options: {
    connector: { type: "string" },
    group: { type: "string" },
    project: { type: "string" },
    sizes: { type: "string", default: "1000,10000,30000,100000,300000,1000000" },
    parts: { type: "string", default: "2,5,10,25,50,100" },
    "part-chars": { type: "string", default: "10000" },
    days: { type: "string", default: "28" },
  },
});
const numbers = (s: string) =>
  s
    .split(",")
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
const need = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
};

/** A made-up page path pattern of `chars` characters (about), as alternatives like a page group's. */
function pattern(chars: number, seed: number): string {
  const alternatives: string[] = [];
  let length = "(?:)".length;
  for (let i = 0; length < chars; i++) {
    const a = `/+pragnatics-filter-probe/+page-${seed}-${String(i).padStart(6, "0")}-how-to-pick-one`;
    alternatives.push(a);
    length += a.length + 1;
  }
  return `(?:${alternatives.join("|")})/*`;
}
const regex = (value: string) => ({
  filter: {
    fieldName: "pagePath",
    stringFilter: { matchType: "FULL_REGEXP", value, caseSensitive: true },
  },
});

const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

async function main() {
  if (!args.connector) throw new Error("Pass --connector <connector id>");
  // Read-only, whatever the code below does: every session (a reconnect
  // too) starts with default_transaction_read_only, and this one says so again.
  const conn = createDb(need("DATABASE_URL"), { max: 1, readOnly: true });
  try {
    await conn.sql`set session characteristics as transaction read only`;
    const [c] = await conn.db
      .select()
      .from(schema.connectors)
      .where(eq(schema.connectors.id, args.connector));
    if (c?.type !== "ga4") throw new Error("No GA4 connector with that ID");
    const config = ga4Config(c.config);
    const [key] = await connectorKeys(conn.db, c.id);
    if (!key) throw new Error("The connector has no saved key");
    const client = new Ga4Client({
      key: ga4Key(decryptSecret(key.secretEncrypted, need("PRAGNATICS_SECRET_KEY"))),
      serviceLevel: config.serviceLevel,
      timeoutMs: 120_000,
    });
    const start = day(-Number(args.days));
    const end = day(-1);
    console.log(
      `GA4 property ${config.propertyId}, ${start} to ${end}. Pragnatics' limits now: ${GA4_REGEX_MAX_CHARS} characters per expression, ${GA4_REGEX_MAX_EXPRESSIONS} expressions, ${GA4_REGEX_MAX_TOTAL_CHARS} characters in all.`,
    );
    console.log("what | expressions | characters | answer | seconds | tokens");

    let stopped = false;
    const probe = async (what: string, filter: Record<string, unknown>) => {
      if (stopped) return;
      const size = regexSize(filter);
      const before = client.tokensUsed;
      const at = Date.now();
      let answer: string;
      try {
        const r = await client.rangeUsers(config.propertyId, start, end, "activeUsers", filter);
        answer = `ok (users ${r.users}, sessions ${r.sessions}${r.incomplete ? `; ${r.incomplete}` : ""})`;
      } catch (error) {
        const status = error instanceof HttpError ? `HTTP ${error.status}: ` : "";
        answer = `refused: ${status}${describeError(error).slice(0, 300)}`;
        if (error instanceof HttpError && error.status === 429) stopped = true;
      }
      const seconds = ((Date.now() - at) / 1000).toFixed(1);
      console.log(
        `${what} | ${size.expressions} | ${size.chars} | ${answer} | ${seconds} | ${client.tokensUsed - before}`,
      );
      if (stopped) console.log("GA4 answered with its quota limit: stopped.");
    };

    for (const n of numbers(args.sizes))
      await probe(`one expression of ${n}`, regex(pattern(n, n)));
    const partChars = Number(args["part-chars"]);
    for (const k of numbers(args.parts))
      await probe(`${k} expressions of ${partChars} in an orGroup`, {
        orGroup: { expressions: Array.from({ length: k }, (_, i) => regex(pattern(partChars, i))) },
      });
    if (args.group) {
      if (!args.project) throw new Error("Pass --project <project id> with --group");
      const connector = await analyticsConnector(conn.db, args.project);
      if (connector.id !== c.id)
        console.log(
          "Note: the project's analytics connector is another one; using its page rules.",
        );
      const q = await rangeQuestion(conn.db, {
        projectId: args.project,
        connector,
        filters: [{ field: "group", values: [args.group] }],
      });
      if (typeof q === "string") console.log(`group ${args.group}: not asked (${q})`);
      else if (!q.filter) console.log(`group ${args.group}: no filter (0 or the whole site)`);
      else await probe(`group ${args.group}`, q.filter);
    }
  } finally {
    await conn.close();
  }
}

main().catch((error) => {
  // This script's own errors (a missing argument) say what to do; others as the sync words them.
  console.error(error?.constructor === Error ? (error as Error).message : describeError(error));
  process.exitCode = 1;
});
