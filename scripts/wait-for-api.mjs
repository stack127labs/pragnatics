// Waits until the Pragnatics server answers its health check, so a sync
// worker run never starts before the server does (the systemd worker unit,
// the macOS sync LaunchAgent and the Docker worker loop run it first). An
// older server must not read files a newer worker wrote, and a restart of
// both must not start the worker first.
//
// The address: PRAGNATICS_API_HEALTH_URL, else http://PRAGNATICS_API_HOST:PRAGNATICS_API_PORT/api/health
// (default 127.0.0.1:3100; 0.0.0.0 and :: mean this machine). It waits at
// most PRAGNATICS_API_WAIT_SECONDS (default 120), then exits 1 so the run is
// skipped and the next one tries again. Plain Node, no packages.

const env = process.env;

/** The health address from the server's own settings. */
function healthUrl() {
  const given = (env.PRAGNATICS_API_HEALTH_URL ?? "").trim();
  if (given) return given;
  const port = (env.PRAGNATICS_API_PORT ?? "").trim() || "3100";
  let host = (env.PRAGNATICS_API_HOST ?? "").trim().replace(/^\[(.*)\]$/, "$1") || "127.0.0.1";
  if (host === "0.0.0.0") host = "127.0.0.1";
  else if (host === "::") host = "::1";
  return `http://${host.includes(":") ? `[${host}]` : host}:${port}/api/health`;
}

const url = healthUrl();
const secondsText = (env.PRAGNATICS_API_WAIT_SECONDS ?? "").trim() || "120";
const seconds = Number(secondsText);
if (!/^\d+$/.test(secondsText)) {
  console.error(`PRAGNATICS_API_WAIT_SECONDS must be a number of seconds, not "${secondsText}".`);
  process.exit(1);
}

const answers = async () => {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(3000) });
    return r.ok;
  } catch {
    return false;
  }
};

const deadline = Date.now() + seconds * 1000;
let said = false;
for (;;) {
  if (await answers()) {
    if (said)
      console.log(
        `${new Date().toISOString()} The Pragnatics server answers; starting the worker.`,
      );
    process.exit(0);
  }
  if (Date.now() >= deadline) {
    console.error(
      `${new Date().toISOString()} The Pragnatics server did not answer at ${url} within ${seconds} seconds, so this worker run is skipped (the next one tries again). Check the server's log.`,
    );
    process.exit(1);
  }
  if (!said) {
    console.log(`${new Date().toISOString()} Waiting for the Pragnatics server at ${url} …`);
    said = true;
  }
  await new Promise((r) => setTimeout(r, 1000));
}
