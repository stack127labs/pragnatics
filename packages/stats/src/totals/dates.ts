import { addDays, WEEK_STARTS } from "../range.ts";

export const isoOf = (ms: number) => new Date(ms).toISOString();

export const nextMonth = (d: string) => {
  const [y = 0, m = 1] = d.split("-").map(Number);
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
};
/**
 * A day a stored week can start on: Monday (ISO weeks), or Sunday and
 * Saturday (weeks of days raw data retention saved). A week is used only when
 * the connector stored it.
 */
export const weekStartDay = (d: string) =>
  (WEEK_STARTS as readonly number[]).includes(new Date(`${d}T00:00:00Z`).getUTCDay());

export const lastDay = (end: string) => addDays(end, -1);

/** Days of the range a day state says something about. */
export const listDays = (days: string[]) =>
  `${days.slice(0, 10).join(", ")}${days.length > 10 ? ", …" : ""}`;

/** A day as notes write it: "21 Nov". */
export const shortDay = (day: string) =>
  new Date(`${day}T12:00:00Z`).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  });

/** The later and the earlier of two days (YYYY-MM-DD sorts as text). */
export const later = (a: string, b: string) => (a > b ? a : b);
export const sooner = (a: string, b: string) => (a < b ? a : b);

export const daysText = (days: string[]) =>
  days.length === 1
    ? `its day ${shortDay(days[0] as string)}`
    : `its days ${shortDay(days[0] as string)} to ${shortDay(days.at(-1) as string)}`;
