// A GA4 connector's stored settings and secret: their shape, limits, defaults and checks.
import { PragnaticsError } from "@pragnatics/core";
import { parseServiceAccount, type ServiceAccountKey } from "../../google/auth.ts";
import { GA4_ROWS_PER_CALL } from "./reports.ts";

/** Settings of a GA4 connector (`connectors.config`). The service account key is the secret. */
export interface Ga4Config {
  /** The numeric property ID. */
  propertyId: string;
  /** The property's time zone: every stored day is a day in this zone. */
  timeZone: string;
  /** The property's currency, for revenue. */
  currency: string;
  /** GOOGLE_ANALYTICS_STANDARD or GOOGLE_ANALYTICS_360: the token budget. */
  serviceLevel: string;
  /**
   * Rows of the page split one request (a day, or a piece of a day asked
   * again) keeps, most viewed first: a day with more is asked again in
   * pieces, each with this limit. 0 turns the split off.
   */
  splitLimit: number;
  /**
   * The most one BigQuery day table query may bill, in GB (GiB). A day table
   * that needs more is not read: the day stays totals from the Data API, and
   * the connector says so. Raising it reads those days at the next check.
   */
  bigQueryMaxGb: number;
}

export const GA4_LIMITS = {
  splitLimit: { default: 50_000, max: GA4_ROWS_PER_CALL },
  bigQueryMaxGb: { default: 20, max: 10_000, min: 1 },
} as const;

/** Checks stored or typed settings, filling defaults. Throws a clear error. */
export function ga4Config(config: Record<string, unknown>): Ga4Config {
  const propertyId = String(config.propertyId ?? "").replace(/^properties\//, "");
  if (!/^\d+$/.test(propertyId))
    throw new PragnaticsError(
      "A GA4 connector needs propertyId, the numeric property ID (Admin → Property details, for example 412345678)",
    );
  const text = (name: string, fallback: string) =>
    typeof config[name] === "string" && config[name] ? (config[name] as string) : fallback;
  const splitLimit = config.splitLimit ?? GA4_LIMITS.splitLimit.default;
  if (
    typeof splitLimit !== "number" ||
    !Number.isSafeInteger(splitLimit) ||
    splitLimit < 0 ||
    splitLimit > GA4_LIMITS.splitLimit.max
  )
    throw new PragnaticsError(
      `GA4 connector splitLimit must be a whole number from 0 to ${GA4_LIMITS.splitLimit.max}`,
    );
  const bigQueryMaxGb = config.bigQueryMaxGb ?? GA4_LIMITS.bigQueryMaxGb.default;
  if (
    typeof bigQueryMaxGb !== "number" ||
    !Number.isSafeInteger(bigQueryMaxGb) ||
    bigQueryMaxGb < GA4_LIMITS.bigQueryMaxGb.min ||
    bigQueryMaxGb > GA4_LIMITS.bigQueryMaxGb.max
  )
    throw new PragnaticsError(
      `GA4 connector bigQueryMaxGb must be a whole number from ${GA4_LIMITS.bigQueryMaxGb.min} to ${GA4_LIMITS.bigQueryMaxGb.max}`,
    );
  return {
    propertyId,
    timeZone: text("timeZone", "UTC"),
    currency: text("currency", "USD"),
    serviceLevel: text("serviceLevel", "GOOGLE_ANALYTICS_STANDARD"),
    splitLimit,
    bigQueryMaxGb,
  };
}

/** The stored secret: the service account key file's JSON. */
export function ga4Key(secret: string | null): ServiceAccountKey {
  if (!secret) throw new PragnaticsError("GA4 connector has no saved credentials");
  return parseServiceAccount(secret);
}
