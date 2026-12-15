import { HttpError, NotJsonAnswer, ServiceFormatError } from "@pragnatics/connectors";
import { PragnaticsError } from "@pragnatics/core";
import { describe, expect, it } from "vitest";
import { KeyRefused, NoKeyWorks } from "./credentials.ts";
import { describeError } from "./engine.ts";
import { plainHttpError, plainReason, UNEXPECTED_ERROR, withoutServiceText } from "./errors.ts";

const SECRET = "sk_live_0123456789abcdef";

describe("plain sync errors", () => {
  it("keeps Pragnatics' description, the status and a known code, never the service's text", () => {
    const error = new HttpError(
      `GET /api/websites/1/stats failed: HTTP 401 {"error":"Bad token ${SECRET}"}`,
      401,
    );
    expect(plainHttpError(error)).toBe(
      "GET /api/websites/1/stats failed: HTTP 401, the service didn't accept the key. The key may be wrong, expired or revoked: save a working key for this connection.",
    );
    const bing = new HttpError(
      `Bing GetQueryStats failed: HTTP 400 ERROR!!! InvalidApiKey ${SECRET}`,
      400,
    );
    expect(plainHttpError(bing)).toBe(
      "Bing GetQueryStats failed: HTTP 400 InvalidApiKey, the service didn't accept the request or the key.",
    );
    const wait = new HttpError("GA4 runReport failed: HTTP 429 quota", 429, 90_000);
    expect(plainHttpError(wait)).toBe(
      "GA4 runReport failed: HTTP 429, too many requests right now. Try again in a few minutes (asked to wait 90 s).",
    );
  });

  it("cleans errors that wrap one, and names the service when the message doesn't", () => {
    const http = new HttpError(`GET /api/x failed: HTTP 500 <html>${SECRET}</html>`, 500);
    const step = new PragnaticsError(`Reading pageviews: ${http.message}`, { cause: http });
    expect(describeError(step, "Umami")).toBe(
      "Umami: Reading pageviews: GET /api/x failed: HTTP 500, the service had a problem. Try again in a few minutes.",
    );
    const refused = new KeyRefused(`${describeError(http)} (this token cannot see the repo)`, http);
    const none = new NoKeyWorks(
      `No key works for Site: the key from "A" (${describeError(refused)})`,
      refused,
    );
    const text = describeError(none);
    expect(text).not.toContain(SECRET);
    expect(text).toContain("HTTP 500, the service had a problem");
    // Already in Pragnatics' words: cleaning it again changes nothing.
    expect(describeError(new PragnaticsError(text))).toBe(text);
  });

  it("cuts answer text copied into a message without its error", () => {
    expect(withoutServiceText(null, `Check failed: HTTP 403 {"message":"${SECRET}"}`)).toBe(
      "Check failed: HTTP 403, the key doesn't have access to this.",
    );
    expect(withoutServiceText(null, "the request timed out after 60000 ms")).toBe(
      "the request timed out after 60000 ms",
    );
  });

  it("never repeats the text of an error that is not Pragnatics' own", () => {
    // What JSON.parse says about an answer that is not JSON quotes the answer.
    const parse = new SyntaxError(`"${SECRET}" is not valid JSON`);
    expect(describeError(parse)).toBe(
      `${UNEXPECTED_ERROR} (SyntaxError). If it keeps happening, report it with this message`,
    );
    expect(describeError(new Error(`BigQuery query failed: ${SECRET}`))).toBe(
      `${UNEXPECTED_ERROR} (Error). If it keeps happening, report it with this message`,
    );
    expect(describeError(SECRET)).toBe(UNEXPECTED_ERROR);
    // Even when it wraps an HttpError: only Pragnatics' own wrappers are read.
    const http = new HttpError(`GET /x failed: HTTP 500 ${SECRET}`, 500);
    expect(describeError(new Error(http.message, { cause: http }))).not.toContain(SECRET);
    expect(plainReason(new Error(`x could not connect: ${SECRET}`))).toBe(UNEXPECTED_ERROR);
    // Pragnatics' own errors keep their words.
    const notJson = new NotJsonAnswer("GET /x");
    expect(describeError(notJson)).toBe("GET /x answered with something that is not JSON");
    expect(plainReason(notJson)).toBe(
      "its answer wasn't data Pragnatics can read. Check that this is the service's address",
    );
    expect(
      describeError(new ServiceFormatError("Bing's answer is not in the expected format")),
    ).toBe("Bing's answer is not in the expected format");
    expect(describeError(new PragnaticsError("GET host/x could not connect: ECONNREFUSED"))).toBe(
      "GET host/x could not connect: ECONNREFUSED",
    );
    const aborted = new DOMException("This operation was aborted", "AbortError");
    expect(describeError(aborted)).toBe("stopped before it finished");
  });
});
