import { describe, expect, it } from "vitest";
import { ApiError } from "./api.ts";
import { ADSENSE_NOT_SET_UP, adsenseStartError } from "./connectors.ts";

describe("AdSense sign-in not set up on the server", () => {
  it("says it plainly, without the server's setting names", () => {
    const missing = new ApiError(
      400,
      "Sign in with Google needs your own Google OAuth client: set PRAGNATICS_GOOGLE_OAUTH_CLIENT_ID and PRAGNATICS_GOOGLE_OAUTH_CLIENT_SECRET on the server.",
    );
    expect(adsenseStartError(missing)).toBe(ADSENSE_NOT_SET_UP);
    expect(ADSENSE_NOT_SET_UP).not.toMatch(/PRAGNATICS_|pragnatics-ads/);
    expect(ADSENSE_NOT_SET_UP).toMatch(/docs\/self-host\.md/);
  });

  it("passes any other failure on as it came", () => {
    expect(
      adsenseStartError(new ApiError(403, "Only admins and managers can add connectors")),
    ).toBe("Only admins and managers can add connectors");
    expect(adsenseStartError(new Error("Network down"))).toBe("Network down");
  });
});
