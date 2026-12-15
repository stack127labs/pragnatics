// The live status's polling, with React Query's own timers. React Query never
// starts interval timers when there is no \`window\` (it takes that for a
// server), so this file gives it a stand-in before loading it.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.stubGlobal("window", {});
const { QueryClient, QueryObserver } = await import("@tanstack/react-query");
const {
  CHECK_FAILED,
  TAG_POLL_MS,
  checkDomain,
  checkView,
  runTagCheck,
  tagCheckPath,
  tagStatusLine,
  tagStatusPath,
  tagStatusQuery,
} = await import("./tag.ts");
type TagStatus = import("./tag.ts").TagStatus;
type CheckState = import("./tag.ts").CheckState;
type TagCheck = import("./tag.ts").TagCheck;

const status = (over: Partial<TagStatus> = {}): TagStatus => ({
  siteId: "site-1",
  scriptUrl: "https://pragnatics.example.com/p.js",
  collectUrl: "https://pragnatics.example.com/api/collect",
  snippet: '<script defer src="https://pragnatics.example.com/p.js" data-site="site-1"></script>',
  lastHitAt: null,
  hitsLast24h: 0,
  dropped24h: { bots: 0, domains: 0, optOut: 0, rateLimited: 0, invalid: 0, lost: 0 },
  geo: { source: "none", updatedAt: null, credit: null },
  proxyWarning: null,
  proxyNote: null,
  ...over,
});

describe("polling", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify(status()), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });
  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = realFetch;
  });

  it("asks tag-status every 5 seconds while a screen watches, and stops when it closes", async () => {
    expect(TAG_POLL_MS).toBe(5_000);
    const client = new QueryClient();
    const observer = new QueryObserver(client, tagStatusQuery("p1", "c1"));
    // Nothing until a screen opens.
    expect(fetchMock).not.toHaveBeenCalled();
    const unsubscribe = observer.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(`/api${tagStatusPath("p1", "c1")}`);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("/api/projects/p1/connectors/c1/tag-status");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    // The screen closes: no more asking.
    unsubscribe();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    client.clear();
  });

  it("changes from waiting to receiving as answers come", async () => {
    let answer = status();
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify(answer), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const client = new QueryClient();
    const observer = new QueryObserver(client, tagStatusQuery("p1", "c1"));
    const unsubscribe = observer.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    const first = observer.getCurrentResult().data;
    expect(first && tagStatusLine(first).receiving).toBe(false);
    answer = status({ lastHitAt: new Date().toISOString(), hitsLast24h: 3 });
    await vi.advanceTimersByTimeAsync(5_000);
    const next = observer.getCurrentResult().data;
    expect(next && tagStatusLine(next).text).toMatch(
      /^Receiving data: last hit \d{1,2}:\d\d( [AP]M)?, 3 pageviews and events in 24 hours$/,
    );
    unsubscribe();
    client.clear();
  });

  it("stops asking once the connector is gone (404), without retrying", async () => {
    let gone = false;
    fetchMock.mockImplementation(async () =>
      gone
        ? new Response(JSON.stringify({ error: "Connector not found" }), {
            status: 404,
            headers: { "content-type": "application/json" },
          })
        : new Response(JSON.stringify(status()), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
    );
    const client = new QueryClient();
    const observer = new QueryObserver(client, tagStatusQuery("p1", "c1"));
    const unsubscribe = observer.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    gone = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(observer.getCurrentResult().error).toMatchObject({ status: 404 });
    // No retries and no more polls while the screen stays open.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    unsubscribe();
    client.clear();
  });

  it("keeps asking after other failures", async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify({ error: "boom" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
    );
    const client = new QueryClient();
    const observer = new QueryObserver(client, { ...tagStatusQuery("p1", "c1"), retry: false });
    const unsubscribe = observer.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    unsubscribe();
    client.clear();
  });
});

describe("the reload check", () => {
  const realFetch = globalThis.fetch;
  const reply = (body: unknown, code = 200) =>
    new Response(JSON.stringify(body), {
      status: code,
      headers: { "content-type": "application/json" },
    });
  const check = (over: Partial<TagCheck> = {}): TagCheck => ({
    checkedAt: "2026-12-07T14:03:00.000Z",
    url: "https://site.example.net/",
    domain: "site.example.net",
    cached: false,
    result: "not_found",
    message: "Still couldn't find the Pragnatics script on site.example.net.",
    detail: {},
    ...over,
  });
  /** Answers tag-status with a waiting status and tag-check with `answer` (a Response or a throw). */
  let answer: () => Response | Promise<Response>;
  let fetchMock: ReturnType<typeof vi.fn>;
  const calls = (end: string) => fetchMock.mock.calls.filter(([url]) => String(url).endsWith(end));
  beforeEach(() => {
    vi.useFakeTimers();
    answer = () => reply(check());
    fetchMock = vi.fn(async (url: string) =>
      String(url).endsWith("/tag-check") ? answer() : reply(status()),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });
  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = realFetch;
  });

  it("posts {} to tag-check and returns the server's answer", async () => {
    const client = new QueryClient();
    const done = await runTagCheck(client, "p1", "c1", "site.example.net");
    expect(done).toEqual({ state: "done", domain: "site.example.net", check: check() });
    const [[url, init]] = calls("/tag-check") as [[string, RequestInit]];
    expect(url).toBe(`/api${tagCheckPath("p1", "c1")}`);
    expect(url).toBe("/api/projects/p1/connectors/c1/tag-check");
    expect(init.method).toBe("POST");
    expect(init.body).toBe("{}");
    expect(new Headers(init.headers).get("content-type")).toBe("application/json");
    client.clear();
  });

  it.each([
    "not_found",
    "wont_run",
    "wrong_site_id",
    "domain_not_allowed",
    "csp_blocks",
    "ok",
    "unreachable",
  ] as const)("takes a %s answer as a finished check", async (result) => {
    answer = () => reply(check({ result, message: `Words for ${result}.` }));
    const done = await runTagCheck(new QueryClient(), "p1", "c1", "site.example.net");
    expect(done).toMatchObject({
      state: "done",
      check: { result, message: `Words for ${result}.` },
    });
    expect(checkView(done)?.message).toBe(`Words for ${result}.`);
  });

  it("shows the server's words for a 400, 404 or 429, and its own for anything else", async () => {
    answer = () => reply({ error: "That address isn't on this project's domains." }, 400);
    expect(await runTagCheck(new QueryClient(), "p1", "c1", "a.com")).toEqual({
      state: "failed",
      domain: "a.com",
      message: "That address isn't on this project's domains.",
    });
    answer = () => reply({ error: "Connector not found" }, 404);
    expect(await runTagCheck(new QueryClient(), "p1", "c1", "a.com")).toMatchObject({
      message: "Connector not found",
    });
    // Busy (a check of this site already runs): the server says to try again shortly.
    answer = () =>
      reply({ error: "A check of this site is already running. Try again in a few seconds." }, 429);
    expect(await runTagCheck(new QueryClient(), "p1", "c1", "a.com")).toMatchObject({
      message: "A check of this site is already running. Try again in a few seconds.",
    });
    for (const fail of [
      () => reply({ error: "boom" }, 500),
      () => reply({}, 429),
      () => reply({}, 404),
      () => reply(null),
      () => reply({ result: "ok" }),
      () => {
        throw new TypeError("Failed to fetch");
      },
    ]) {
      answer = fail;
      expect(await runTagCheck(new QueryClient(), "p1", "c1", null)).toEqual({
        state: "failed",
        domain: null,
        message: CHECK_FAILED,
      });
    }
    expect(CHECK_FAILED).toBe("Could not check your site just now.");
  });

  it("asks tag-status again at once on each press, and polling goes on every 5 seconds", async () => {
    const client = new QueryClient();
    const observer = new QueryObserver(client, tagStatusQuery("p1", "c1"));
    const unsubscribe = observer.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(calls("/tag-status")).toHaveLength(1);
    // A press 2 seconds in: tag-status is asked straight away, with the check.
    await vi.advanceTimersByTimeAsync(2_000);
    await runTagCheck(client, "p1", "c1", "site.example.net");
    expect(calls("/tag-status")).toHaveLength(2);
    expect(calls("/tag-check")).toHaveLength(1);
    // Polling goes on every 5 seconds from the latest answer, as after any poll
    // (React Query restarts its timer on each answer): at 7 s and 12 s.
    await vi.advanceTimersByTimeAsync(4_900);
    expect(calls("/tag-status")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(100);
    expect(calls("/tag-status")).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls("/tag-status")).toHaveLength(4);
    // tag-check is never polled: only a press asks it.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls("/tag-check")).toHaveLength(1);
    expect(calls("/tag-status")).toHaveLength(10);
    unsubscribe();
    client.clear();
  });

  it("names the project's first domain, the site the server opens; else the last check's", () => {
    expect(checkDomain({ state: "idle" }, ["site.example.net", "www.site.example.net"])).toBe(
      "site.example.net",
    );
    expect(checkDomain({ state: "idle" }, [])).toBeNull();
    expect(checkDomain({ state: "idle" }, undefined)).toBeNull();
    // After a redirect the answer names the page's site: the next check still names the project's.
    const redirected: CheckState = {
      state: "done",
      domain: "site.example.net",
      check: check({ domain: "www.other.example" }),
    };
    expect(checkDomain(redirected, ["site.example.net"])).toBe("site.example.net");
    expect(checkDomain(redirected, [])).toBe("site.example.net");
    expect(checkDomain({ state: "failed", domain: "x.com", message: CHECK_FAILED }, [])).toBe(
      "x.com",
    );
  });

  it("names a page it couldn't check as asked, not the site a redirect went to", () => {
    const view = checkView({
      state: "done",
      domain: "site.example.net",
      check: check({ result: "unreachable", domain: "www.other.example" }),
    });
    expect(view?.headline).toEqual({
      before: "Could not check ",
      domain: "site.example.net",
      after: "",
    });
    expect(view?.announce).toBe("Could not check site.example.net");
    // Any other result names the page's site, as the server's words do.
    const moved = checkView({
      state: "done",
      domain: "site.example.net",
      check: check({ result: "domain_not_allowed", domain: "www.other.example" }),
    });
    expect(moved?.headline.domain).toBe("www.other.example");
  });

  it("headlines wont_run in amber and keeps the server's words", () => {
    const view = checkView({
      state: "done",
      domain: "site.example.net",
      check: check({
        result: "wont_run",
        message: 'The Pragnatics script on site.example.net has type="text/plain": …',
        detail: { status: 200, reason: "consent" },
      }),
    });
    expect(view).toMatchObject({
      tone: "warn",
      headline: { before: "Script won't run on ", domain: "site.example.net", after: "" },
      message: 'The Pragnatics script on site.example.net has type="text/plain": …',
      announce: "Checked: script won't run on site.example.net",
    });
  });

  it("shows a result it doesn't know yet in amber, with the server's words", () => {
    const view = checkView({
      state: "done",
      domain: "site.example.net",
      check: check({ result: "something_new" as TagCheck["result"], message: "New words." }),
    });
    expect(view).toMatchObject({
      tone: "warn",
      headline: { before: "Checked ", domain: "site.example.net", after: "" },
      message: "New words.",
      announce: "Checked site.example.net",
    });
  });
});
