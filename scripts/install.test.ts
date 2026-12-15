// The install scripts' service files: every placeholder filled in from the
// settings, and nothing of one machine's own paths left in them.

import { execFile, execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const scripts = fileURLToPath(new URL(".", import.meta.url));
let dir = "";
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "pragnatics-install-test-"));
});
afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

const run = (script: string, env: Record<string, string>) =>
  execFileSync("bash", [join(scripts, script)], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/home/example", ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

describe("Linux (systemd) install", () => {
  it("fills in the units from the settings", async () => {
    const out = join(dir, "linux");
    run("linux/install.sh", {
      PRAGNATICS_RENDER_ONLY: out,
      PRAGNATICS_NODE: process.execPath,
      PRAGNATICS_SERVICE_PREFIX: "analytics",
      PRAGNATICS_USER: "analytics",
      PRAGNATICS_INSTALL_DIR: "/srv/analytics",
      PRAGNATICS_ENV_FILE: "/etc/analytics/settings.env",
    });
    expect((await readdir(out)).sort()).toEqual([
      "analytics-api.service",
      "analytics-worker.service",
      "analytics-worker.timer",
    ]);
    const api = await readFile(join(out, "analytics-api.service"), "utf8");
    expect(api).toContain("User=analytics\n");
    expect(api).toContain("EnvironmentFile=/etc/analytics/settings.env\n");
    expect(api).toContain(
      `ExecStart=${process.execPath} /srv/analytics/app/node_modules/tsx/dist/cli.mjs /srv/analytics/app/apps/api/src/index.ts\n`,
    );
    expect(api).toContain("Restart=always\n");
    const worker = await readFile(join(out, "analytics-worker.service"), "utf8");
    expect(worker).toContain("Type=oneshot\n");
    expect(worker).toContain("/srv/analytics/app/apps/worker/src/index.ts\n");
    // Never before the server: ordered after it, and each run waits for it to answer.
    expect(worker).toMatch(/^Wants=.*\banalytics-api\.service$/m);
    expect(worker).toMatch(/^After=.*\banalytics-api\.service$/m);
    const pre = worker.match(/^ExecStartPre=(.*)$/m)?.[1];
    expect(pre).toBe(
      `/bin/sh -c 'test ! -e "$$1" || exec "$$0" "$$1"' ${process.execPath} /srv/analytics/app/scripts/wait-for-api.mjs`,
    );
    // The wait runs when the release has the script; an older release runs at once.
    const line = 'test ! -e "$1" || exec "$0" "$1"';
    const node = join(dir, "linux-fake-node");
    await writeFile(node, '#!/bin/sh\ncase "$1" in *wait-ok) exit 0 ;; *wait-no) exit 1 ;; esac\n');
    await chmod(node, 0o755);
    for (const name of ["wait-ok", "wait-no"]) await writeFile(join(dir, name), "");
    const pre1 = (wait: string) => execFileSync("/bin/sh", ["-c", line, node, wait]);
    expect(() => pre1(join(dir, "wait-ok"))).not.toThrow();
    expect(() => pre1(join(dir, "wait-no"))).toThrow();
    expect(() => pre1(join(dir, "missing-wait-no"))).not.toThrow();
    const timer = await readFile(join(out, "analytics-worker.timer"), "utf8");
    expect(timer).toContain("Unit=analytics-worker.service\n");
    expect(timer).toContain("OnCalendar=*:0/5\n");
    for (const text of [api, worker, timer]) expect(text).not.toContain("@@");
  });

  it("refuses settings it can't use", () => {
    expect(() =>
      run("linux/install.sh", {
        PRAGNATICS_RENDER_ONLY: join(dir, "bad"),
        PRAGNATICS_NODE: process.execPath,
        PRAGNATICS_INSTALL_DIR: "relative/path",
      }),
    ).toThrow(/must be a full path without spaces/);
    expect(() =>
      run("linux/install.sh", {
        PRAGNATICS_RENDER_ONLY: join(dir, "bad"),
        PRAGNATICS_NODE: "/nowhere/node",
      }),
    ).toThrow(/node was not found/);
  });
});

describe.skipIf(process.platform !== "darwin")("macOS (launchd) install", () => {
  it("fills in the LaunchAgents from the settings", async () => {
    const out = join(dir, "mac");
    const envFile = join(dir, "example.env");
    await writeFile(
      envFile,
      "PRAGNATICS_SECRET_KEY=example\nBETTER_AUTH_SECRET=example\nPRAGNATICS_TUNNEL_TOKEN=example\nPRAGNATICS_API_PORT=3200\n",
    );
    run("macos/install-pragnatics.sh", {
      PRAGNATICS_RENDER_ONLY: out,
      PRAGNATICS_ENV_FILE: envFile,
      PRAGNATICS_LAUNCHD_PREFIX: "com.example",
      PRAGNATICS_NODE: process.execPath,
      PRAGNATICS_CLOUDFLARED: "/usr/bin/true",
    });
    expect((await readdir(out)).sort()).toEqual([
      "com.example.pragnatics-api.plist",
      "com.example.pragnatics-tunnel.plist",
      "com.example.pragnatics-worker.plist",
    ]);
    const plist = (name: string) =>
      JSON.parse(
        execFileSync("plutil", ["-convert", "json", "-o", "-", join(out, name)], {
          encoding: "utf8",
        }),
      ) as {
        Label: string;
        ProgramArguments: string[];
        EnvironmentVariables: Record<string, string>;
      };
    const api = plist("com.example.pragnatics-api.plist");
    expect(api.Label).toBe("com.example.pragnatics-api");
    expect(api.ProgramArguments).toEqual([
      process.execPath,
      "/home/example/.local/share/pragnatics/app/node_modules/tsx/dist/cli.mjs",
      `--env-file=${envFile}`,
      "/home/example/.local/share/pragnatics/app/apps/api/src/index.ts",
    ]);
    // The port from the settings file; the tunnel means Cloudflare's header is trusted.
    expect(api.EnvironmentVariables).toMatchObject({
      HOME: "/home/example",
      PRAGNATICS_API_HOST: "127.0.0.1",
      PRAGNATICS_API_PORT: "3200",
      PRAGNATICS_TRUST_PROXY: "cloudflare",
    });
    const tunnel = plist("com.example.pragnatics-tunnel.plist");
    expect(tunnel.EnvironmentVariables).toMatchObject({
      PRAGNATICS_ENV_FILE: envFile,
      PRAGNATICS_CLOUDFLARED: "/usr/bin/true",
    });
    const sync = plist("com.example.pragnatics-worker.plist");
    expect(sync.Label).toBe("com.example.pragnatics-worker");
    // Waits for the server first, then runs the worker in the shell's place.
    expect(sync.ProgramArguments.slice(3)).toEqual([
      "pragnatics-worker",
      process.execPath,
      "/home/example/.local/share/pragnatics/app/scripts/wait-for-api.mjs",
      "/home/example/.local/share/pragnatics/app/node_modules/tsx/dist/cli.mjs",
      envFile,
      "/home/example/.local/share/pragnatics/app/apps/worker/src/index.ts",
    ]);
    expect(sync.EnvironmentVariables).toMatchObject({
      PRAGNATICS_API_HOST: "127.0.0.1",
      PRAGNATICS_API_PORT: "3200",
    });
    // The shell line itself: the worker runs only after the wait succeeds.
    const [sh, dashC, line] = sync.ProgramArguments;
    expect([sh, dashC]).toEqual(["/bin/sh", "-c"]);
    // A stand-in node: the wait script given decides, anything else says what it ran.
    const fakeNode = join(dir, "fake-node");
    await writeFile(
      fakeNode,
      '#!/bin/sh\ncase "$1" in *wait-ok) exit 0 ;; *wait-no) exit 1 ;; esac\necho "ran $*"\n',
    );
    await chmod(fakeNode, 0o755);
    for (const name of ["wait-ok", "wait-no"]) await writeFile(join(dir, name), "");
    const shell = (wait: string) =>
      execFileSync(
        "/bin/sh",
        ["-c", line as string, "pragnatics-worker", fakeNode, wait, "tsx.mjs", "/x.env", "/w.ts"],
        { encoding: "utf8" },
      );
    expect(shell(join(dir, "wait-ok"))).toBe("ran tsx.mjs --env-file=/x.env /w.ts\n");
    expect(() => shell(join(dir, "wait-no"))).toThrow();
    // An older release without the wait script (installed by going back): runs at once.
    expect(shell(join(dir, "missing-wait-no"))).toBe("ran tsx.mjs --env-file=/x.env /w.ts\n");
    expect(sync.EnvironmentVariables.PATH?.startsWith(`${dirname(process.execPath)}:`)).toBe(true);
    for (const name of await readdir(out))
      expect(await readFile(join(out, name), "utf8")).not.toContain("@@");
  });
});

describe("going back to a release from before the service templates", () => {
  /** An older release folder with its own fixed plists, no templates, and no wait script. */
  const oldRelease = async () => {
    const root = await mkdtemp(join(dir, "old-release-"));
    await mkdir(join(root, "scripts/macos"), { recursive: true });
    await writeFile(join(root, "scripts/macos/com.example.pragnatics-worker.plist"), "<plist/>\n");
    await mkdir(join(root, "packages/analytics/src"), { recursive: true });
    await writeFile(join(root, "packages/analytics/src/layout.ts"), "export const x = 1;\n");
    return root;
  };

  it("linux/install.sh: fills in this checkout's units for it", async () => {
    const out = join(dir, "linux-old");
    run("linux/install.sh", {
      PRAGNATICS_RENDER_ONLY: out,
      PRAGNATICS_RENDER_RELEASE: await oldRelease(),
      PRAGNATICS_NODE: process.execPath,
    });
    const units = (await readdir(out)).sort();
    expect(units).toEqual([
      "pragnatics-api.service",
      "pragnatics-worker.service",
      "pragnatics-worker.timer",
    ]);
    for (const unit of units) {
      const ours = await readFile(join(out, unit), "utf8");
      expect(ours).not.toContain("@@");
      if (unit.endsWith(".service")) expect(ours).toContain("/opt/pragnatics/app");
    }
  });

  it.skipIf(process.platform !== "darwin")(
    "macos/install-pragnatics.sh: fills in this checkout's LaunchAgents for it",
    async () => {
      const out = join(dir, "mac-old");
      const envFile = join(dir, "old.env");
      await writeFile(envFile, "PRAGNATICS_SECRET_KEY=example\nBETTER_AUTH_SECRET=example\n");
      const release = await oldRelease();
      const result = execFileSync("bash", [join(scripts, "macos/install-pragnatics.sh")], {
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: "/home/example",
          PRAGNATICS_RENDER_ONLY: out,
          PRAGNATICS_RENDER_RELEASE: release,
          PRAGNATICS_ENV_FILE: envFile,
          PRAGNATICS_LAUNCHD_PREFIX: "com.example",
          PRAGNATICS_NODE: process.execPath,
          PRAGNATICS_CLOUDFLARED: "/usr/bin/true",
        },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      expect(result).toBe("");
      expect((await readdir(out)).sort()).toEqual([
        "com.example.pragnatics-api.plist",
        "com.example.pragnatics-tunnel.plist",
        "com.example.pragnatics-worker.plist",
      ]);
      for (const name of await readdir(out)) {
        const text = await readFile(join(out, name), "utf8");
        expect(text).not.toContain("@@");
        expect(text).toContain("/home/example/.local/share/pragnatics/app");
      }
      // The same as this checkout's own.
      const ours = join(dir, "mac-ours");
      execFileSync("bash", [join(scripts, "macos/install-pragnatics.sh")], {
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: "/home/example",
          PRAGNATICS_RENDER_ONLY: ours,
          PRAGNATICS_ENV_FILE: envFile,
          PRAGNATICS_LAUNCHD_PREFIX: "com.example",
          PRAGNATICS_NODE: process.execPath,
          PRAGNATICS_CLOUDFLARED: "/usr/bin/true",
        },
        stdio: "ignore",
      });
      for (const name of await readdir(out))
        expect(await readFile(join(out, name), "utf8")).toBe(
          await readFile(join(ours, name), "utf8"),
        );
    },
  );

  for (const script of ["macos/install-pragnatics.sh", "linux/install.sh"])
    it(`${script}: still removes chunked parts first for a release without templates`, async () => {
      const text = await readFile(join(scripts, script), "utf8");
      const release = await oldRelease();
      // The installer's own knows_chunks, on the old release and on this checkout.
      const fn = text.match(/^knows_chunks\(\) \{.*\}\n/m)?.[0];
      if (!fn) throw new Error(`no knows_chunks() in ${script}`);
      const knows = (folder: string) =>
        execFileSync(
          "bash",
          ["-c", `${fn}\nknows_chunks "$1" && echo yes || echo no`, "_", folder],
          {
            encoding: "utf8",
          },
        ).trim();
      expect(knows(release)).toBe("no");
      expect(knows(join(scripts, ".."))).toBe("yes");
      // The going-back step that removes them, for a release that doesn't know them.
      expect(text).toContain('knows_chunks "$OLD_TARGET" && ! knows_chunks "$RELEASE"');
    });
});

/**
 * Runs an install script's own rollback() (cut from the script) with its
 * commands replaced by stubs that log what they would do. The new release
 * writes chunked parts, the previous one can't read them.
 */
const rollbackRun = async (script: string, unchunkWorks: boolean) => {
  const text = await readFile(join(scripts, script), "utf8");
  const fn = text.match(/^rollback\(\) \{\n[\s\S]*?^\}\n/m)?.[0];
  if (!fn) throw new Error(`no rollback() in ${script}`);
  const home = await mkdtemp(join(dir, "rollback-"));
  const stubs = `
set -euo pipefail
HOME="${home}"; mkdir -p "$HOME/Library/LaunchAgents" "$HOME/saved"
SAVED="$HOME/saved"; APP="$HOME/app"; OLD_TARGET="$HOME/old"; RELEASE="$HOME/new"; COMMIT=abc123
LOG_DIR="$HOME"; DOMAIN=gui/1; LABEL=worker; SERVICES=(api tunnel); PREFIX=pragnatics; UNITS=(api.service)
UNIT_DIR="$HOME"; mkdir -p "$OLD_TARGET" "$RELEASE"; ln -sfn "$RELEASE" "$APP"
for label in worker api tunnel; do echo plist > "$SAVED/$label.plist"; done
stop_service() { echo "stop $1"; }
knows_chunks() { [[ "$1" == "$RELEASE" ]]; }
unchunk_with() { echo "unchunk $1"; ${unchunkWorks ? "return 0" : "return 1"}; }
launchctl() { echo "launchctl $*"; }
systemctl() { echo "systemctl $*"; }
render() { echo "render $1 $2"; }
`;
  const result = (() => {
    try {
      return {
        out: execFileSync("bash", ["-c", `${stubs}\n${fn}\nrollback "Step failed."`], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }),
        err: "",
      };
    } catch (error) {
      const e = error as { stdout: string; stderr: string };
      return { out: e.stdout, err: e.stderr };
    }
  })();
  const app = execFileSync("readlink", [join(home, "app")], { encoding: "utf8" }).trim();
  return { ...result, app: app.endsWith("/old") ? "old" : "new" };
};

describe("rollback when the previous release can't read chunked parts", () => {
  for (const script of ["macos/install-pragnatics.sh", "linux/install.sh"]) {
    it(`${script}: never starts the previous release if removing the parts fails`, async () => {
      const { out, err, app } = await rollbackRun(script, false);
      expect(out).toContain(`unchunk`);
      expect(out).not.toMatch(/launchctl bootstrap|systemctl (restart|start)/);
      expect(app).toBe("new");
      expect(err).toMatch(/Not (restoring|starting) the previous release/);
      expect(err).toContain("pnpm cli analytics unchunk");
    });

    it(`${script}: starts the previous release once the parts are removed`, async () => {
      const { out, app } = await rollbackRun(script, true);
      expect(out.indexOf("unchunk")).toBeGreaterThanOrEqual(0);
      expect(out).toMatch(/launchctl bootstrap|systemctl restart/);
      expect(app).toBe("old");
    });
  }
});

/** A function cut from the Linux installer, to run on its own with stubs. */
const linuxFunction = async (name: string) => {
  const text = await readFile(join(scripts, "linux/install.sh"), "utf8");
  // One line (name() { …; }) or a block ending in a } line of its own.
  const fn =
    text.match(new RegExp(`^${name}\\(\\) \\{.*\\}\n`, "m"))?.[0] ??
    text.match(new RegExp(`^${name}\\(\\) \\{\n[\\s\\S]*?^\\}\n`, "m"))?.[0];
  if (!fn) throw new Error(`no ${name}() in linux/install.sh`);
  return fn;
};

describe("Linux install: keeping releases", () => {
  const prune = async (releases: string[], live: string, before = "") => {
    const root = await mkdtemp(join(dir, "prune-"));
    for (const [i, r] of releases.entries()) {
      await mkdir(join(root, "releases", r), { recursive: true });
      // Oldest first: later ones are newer.
      execFileSync("touch", ["-t", `20260101000${i}`, join(root, "releases", r)]);
    }
    const script = `set -euo pipefail
INSTALL_DIR="${root}"; RELEASE="${root}/releases/${live}"; OLD_TARGET="${before ? `${root}/releases/${before}` : ""}"
${await linuxFunction("prune_releases")}
prune_releases
echo done`;
    const out = execFileSync("bash", ["-c", script], { encoding: "utf8" });
    return { out, left: (await readdir(join(root, "releases"))).sort() };
  };

  it("succeeds on a first install, where the live release is the only one", async () => {
    expect(await prune(["a"], "a")).toEqual({ out: "done\n", left: ["a"] });
  });

  it("keeps the live release, the two newest others and the one it replaced", async () => {
    const { left } = await prune(["a", "b", "c", "d", "e", "f"], "f", "b");
    expect(left).toEqual(["b", "d", "e", "f"]);
  });
});

describe("Linux install: commands as the service user", () => {
  it("run from /, and migrations from the release, whatever folder sudo started in", async () => {
    const root = await mkdtemp(join(dir, "as-user-"));
    const closed = join(root, "closed-home");
    const release = join(root, "release");
    await mkdir(closed);
    await mkdir(release);
    // A stand-in node that says where it runs and what it was given.
    const node = join(root, "node");
    await writeFile(node, '#!/bin/sh\necho "node in $(pwd): $*"\n');
    await chmod(node, 0o755);
    const script = `set -euo pipefail
SERVICE_USER=svc; DATA_DIR=/var/lib/x; NODE_BIN=/usr/bin; NODE="${node}"; RELEASE="${release}"; ENV_FILE=/etc/x.env
runuser() { echo "runuser in $(pwd)"; shift 3; "$@"; }
${await linuxFunction("as_user")}
${await linuxFunction("migrate_release")}
migrate_release
echo "installer still in $(pwd)"`;
    const out = execFileSync("bash", ["-c", script], { cwd: closed, encoding: "utf8" });
    const real = (p: string) => execFileSync("realpath", [p], { encoding: "utf8" }).trim();
    expect(out).toBe(
      [
        "runuser in /",
        `node in ${release}: --env-file=/etc/x.env node_modules/tsx/dist/cli.mjs packages/db/scripts/migrate.ts`,
        `installer still in ${real(closed)}`,
        "",
      ].join("\n"),
    );
  });

  it("never asks git about the service user's release folder as root", async () => {
    const text = await readFile(join(scripts, "linux/install.sh"), "utf8");
    expect(text).not.toMatch(/git -C "\$RELEASE"(?! checkout)/);
    expect(text).not.toMatch(/git -C "\$RELEASE\.tmp" (?!checkout)/);
  });
});

describe("wait-for-api.mjs", () => {
  const wait = join(scripts, "wait-for-api.mjs");
  const runWait = (env: Record<string, string>) =>
    new Promise<{ code: number; out: string; err: string }>((resolve) => {
      execFile(
        process.execPath,
        [wait],
        { env: { PATH: process.env.PATH ?? "", ...env }, encoding: "utf8" },
        (error, out, err) =>
          resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, out, err }),
      );
    });

  it("waits until the server answers, then exits 0", async () => {
    let calls = 0;
    const server = createServer((req, res) => {
      calls++;
      res.writeHead(req.url === "/api/health" && calls >= 2 ? 200 : 503).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as AddressInfo).port;
      // 0.0.0.0 (every address) means this machine's 127.0.0.1.
      const r = await runWait({
        PRAGNATICS_API_HOST: "0.0.0.0",
        PRAGNATICS_API_PORT: String(port),
      });
      expect(r.code).toBe(0);
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(r.out).toContain("Waiting for the Pragnatics server");
    } finally {
      server.close();
    }
  });

  it("gives up after PRAGNATICS_API_WAIT_SECONDS and exits 1, naming the address", async () => {
    const server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    // Nothing listens there any more.
    await new Promise<void>((r) => server.close(() => r()));
    const url = `http://127.0.0.1:${port}/api/health`;
    const r = await runWait({ PRAGNATICS_API_HEALTH_URL: url, PRAGNATICS_API_WAIT_SECONDS: "1" });
    expect(r.code).toBe(1);
    expect(r.err).toContain(`did not answer at ${url} within 1 seconds`);
  });
});
