/** Reads a required env value, with a clear error when it is missing. */
export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing env value ${name}. Copy .env.example to .env and set it.`);
  }
  return value;
}
