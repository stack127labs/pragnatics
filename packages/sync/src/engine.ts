// Sync engine: brings a connector's data into Pragnatics' raw layer.
//
// - Each stream keeps a cursor: the time up to which its data is complete.
// - Every run reads from (cursor - overlap) to now, in time windows. The same
//   code does the first history import (cursor empty) and regular syncs.
// - Each window is written in one transaction together with its cursor, so a
//   run can be killed at any line and the next run carries on, with nothing
//   lost or doubled.
// - One run per connector at a time, enforced by a Postgres advisory lock that
//   the database releases when the process dies.

import { describeError } from "./errors.ts";

export { compareTotals } from "./engine/check-day.ts";
export { openCheckDays, unverifiedCampaignDays } from "./engine/checks.ts";
export type { SyncOptions, SyncOutcome } from "./engine/context.ts";
export { isPermanentFailure } from "./engine/context.ts";
export { windowText } from "./engine/import-range.ts";
export { syncConnector } from "./engine/run.ts";

export { describeError };
