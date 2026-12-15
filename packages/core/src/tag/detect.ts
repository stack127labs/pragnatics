// Browser, operating system and device from a hit's user agent, worked out
// on the server; the user agent itself is then thrown away (never stored).
// Browser and OS names come from detect-browser (MIT), as in Umami, so a
// site that moves from Umami to Pragnatics' tag keeps the same names
// ("chrome", "Mac OS", "Windows 10"). The device type comes from bowser
// (MIT), with Umami's rule that a desktop screen at most 1920 pixels wide is
// a laptop. Bots are recognised with isbot (Unlicense), a maintained list.
//
// Adapted from Umami v3.5.0, src/lib/detect.ts (getDevice). Copyright (c)
// 2022 Umami Software, Inc. MIT licence: THIRD_PARTY_NOTICES.md.

import Bowser from "bowser";
import { browserName, detectOS } from "detect-browser";
import { isbot } from "isbot";

export interface TagClientInfo {
  browser: string | null;
  os: string | null;
  /** desktop, laptop, mobile, tablet or smarttv. */
  device: string;
}

/** Whether a user agent is a known bot or crawler. No user agent at all counts as a bot. */
export function isBotAgent(userAgent: string | null | undefined): boolean {
  if (!userAgent?.trim()) return true;
  return isbot(userAgent);
}

/** Device type, as Umami's getDevice: a desktop with a screen up to 1920 wide is a laptop. */
export function deviceOf(userAgent: string, screen: string | null): string {
  let type: string | undefined;
  try {
    type = Bowser.parse(userAgent).platform.type;
  } catch {
    type = undefined;
  }
  const device =
    type === "mobile" || type === "tablet" ? type : type === "tv" ? "smarttv" : "desktop";
  const width = Number(screen?.split("x")[0]);
  if (device === "desktop" && screen && width <= 1920) return "laptop";
  return device;
}

/** Browser, OS and device of one hit. */
export function detectClient(userAgent: string, screen: string | null): TagClientInfo {
  return {
    browser: browserName(userAgent),
    os: detectOS(userAgent),
    device: deviceOf(userAgent, screen),
  };
}
