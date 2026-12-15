import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Failed } from "../components/dashboard/Failed.tsx";
import { PREPARING } from "./analytics.ts";
import { ApiError } from "./api.ts";
import { describeError } from "./errors.ts";

describe("describeError", () => {
  it("hides JavaScript runtime errors behind technical details", () => {
    const err = new TypeError("Cannot read properties of undefined (reading 'visitors')");
    const out = describeError(err);
    expect(out.summary).toBe(
      "Something unexpected happened while showing this page. Try again, or reload.",
    );
    expect(out.summary).not.toContain("undefined");
    expect(out.summary).not.toContain("visitors");
    expect(out.detail).toBe("TypeError: Cannot read properties of undefined (reading 'visitors')");
  });

  it("turns browser network failures into a plain connection message", () => {
    expect(describeError(new TypeError("Failed to fetch"))).toEqual({
      summary: "Could not reach the server. Check your connection and try again.",
      detail: "TypeError: Failed to fetch",
    });
    expect(describeError(new TypeError("Load failed"))).toEqual({
      summary: "Could not reach the server. Check your connection and try again.",
      detail: "TypeError: Load failed",
    });
  });

  it("explains stale JS chunks after a deploy", () => {
    const out = describeError(
      new TypeError("Failed to fetch dynamically imported module: /assets/traffic-123.js"),
    );
    expect(out.summary).toContain("newer version");
    expect(out.detail).toContain("dynamically imported module");
  });

  it("uses the preparing message for 503 without noisy details", () => {
    expect(describeError(new ApiError(503, "Counting copy not ready"))).toEqual({
      summary: PREPARING,
      detail: null,
    });
  });

  it("gives 500 responses a plain message with HTTP detail behind disclosure", () => {
    const out = describeError(new ApiError(500, "database connection terminated", "db_error"));
    expect(out.summary).toBe("The server hit a problem. Try again in a moment.");
    expect(out.detail).toBe("HTTP 500 (db_error): database connection terminated");
  });

  it("prefers ApiError.plain and keeps differing technical detail separately", () => {
    const out = describeError(
      new ApiError(
        400,
        "filter field unsupported on totals",
        "bad_filter",
        "This filter needs raw data.",
      ),
    );
    expect(out.summary).toBe("This filter needs raw data.");
    expect(out.detail).toBe("HTTP 400 (bad_filter): filter field unsupported on totals");
  });

  it("keeps plain 4xx API messages directly without duplicate detail", () => {
    expect(describeError(new ApiError(400, "From must be on or before To."))).toEqual({
      summary: "From must be on or before To.",
      detail: null,
    });
  });

  it("handles unknown non-Error values safely", () => {
    expect(describeError(null)).toEqual({
      summary: "Something went wrong. Try again, or reload the page.",
      detail: null,
    });
    expect(describeError("unexpected panic")).toEqual({
      summary: "Something went wrong. Try again, or reload the page.",
      detail: "unexpected panic",
    });
  });
});

describe("Failed", () => {
  it("renders a plain summary, Retry button, and collapsed technical details for runtime errors", () => {
    const html = renderToStaticMarkup(
      createElement(Failed, {
        what: "the traffic numbers",
        error: new TypeError("Cannot read properties of undefined (reading 'visitors')"),
        onRetry: () => {},
      }),
    );
    expect(html).toContain("Couldn&#x27;t load the traffic numbers.");
    expect(html).toContain("Something unexpected happened");
    expect(html).toContain("Retry");
    expect(html).toContain("<details");
    expect(html).toContain("Technical details");
    expect(html).toContain("Cannot read properties of undefined");
  });

  it("omits Technical details when there is no extra technical message", () => {
    const html = renderToStaticMarkup(
      createElement(Failed, {
        what: "the numbers",
        error: new ApiError(503, "Still building"),
        onRetry: () => {},
      }),
    );
    expect(html).toContain(PREPARING);
    expect(html).not.toContain("<details");
  });
});
