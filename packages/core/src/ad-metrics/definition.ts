// The shape of one ad metric definition: its unit, how it adds up, and which networks give it.

/** The base numbers every ad row has as columns. */
export const AD_BASE_METRICS = ["revenue", "impressions", "clicks", "pageviews"] as const;
export type AdBaseMetric = (typeof AD_BASE_METRICS)[number];

export type AdMetricUnit =
  | "count"
  | "money"
  | "percent"
  | "ratio"
  | "seconds"
  /** A network's relative score (Raptive's page scores), no unit. */
  | "score"
  /** The network's own number; its docs do not say whether it is a fraction or a percent. */
  | "unknown";

interface Common {
  /** Plain words, for people. */
  label: string;
  unit: AdMetricUnit;
  /** What it means, in plain words. */
  description: string;
  /** Networks that give it (or its inputs), per day and per page (docs and MCP). */
  networks: { days: readonly string[]; pages: readonly string[] };
}
/** A base number or a stored key (checked by the catalog's test: types can't, they'd be circular). */
export type Key = string;
export type AdMetricDef =
  | (Common & { combine: "sum" | "single" | "latest" })
  | (Common & {
      combine: "derived";
      num: Key;
      den: Key;
      scale: number;
      /** A network's own value is stored under the metric's key (rows without num). */
      own?: boolean;
      /** Stand-in weights for a network's own value without den (approximate). */
      proxy?: readonly Key[];
    })
  | (Common & {
      combine: "weighted";
      /** The metric's real denominator: rows with it average exactly. Absent: not documented. */
      weight?: Key;
      /** Stand-in weights for rows without the real one (approximate). */
      proxy?: readonly Key[];
    });

export const n = (days: readonly string[], pages: readonly string[] = []) => ({ days, pages });
