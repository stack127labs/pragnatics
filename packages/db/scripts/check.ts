import { checkDatabase } from "../src/client.ts";
import { requireEnv } from "../src/env.ts";

const info = await checkDatabase(requireEnv("DATABASE_URL"));
console.log(
  `Connected to ${info.database} (PostgreSQL ${info.serverVersion}, session time zone ${info.timeZone})`,
);
