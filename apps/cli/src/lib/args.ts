// The command line as given: the command, its options, and values read from environment variables.
import { parseArgs } from "node:util";

export const [command = "status", ...rest] = process.argv.slice(2);

export function args(options: NonNullable<Parameters<typeof parseArgs>[0]>["options"]) {
  return parseArgs({ args: rest, options, allowPositionals: false }).values as Record<
    string,
    string | boolean | undefined
  >;
}

export function need(values: Record<string, unknown>, name: string): string {
  const value = values[name];
  if (typeof value !== "string" || value === "") throw new Error(`Missing --${name}`);
  return value;
}

export function fromEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Environment variable ${name} is empty or not set`);
  return value;
}

export const list = (value: unknown) =>
  typeof value === "string"
    ? value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

/** A whole number option, or undefined when not given. */
export function whole(values: Record<string, unknown>, name: string): number | undefined {
  const value = values[name];
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new Error(`--${name} must be a whole number`);
  return number;
}

/** yes/no (or true/false, on/off) as a boolean, for page rule flags. */
export function yesNo(value: unknown, flag: string): boolean | undefined {
  if (value === undefined) return undefined;
  const text = String(value).toLowerCase();
  if (["yes", "true", "on"].includes(text)) return true;
  if (["no", "false", "off"].includes(text)) return false;
  throw new Error(`--${flag} takes yes or no`);
}
