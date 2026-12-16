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

const UA_CACHE_MAX = 4_000;
const botCache = new Map<string, boolean>();
const parsedUaCache = new Map<
  string,
  { browser: string | null; os: string | null; baseDevice: string }
>();

function cacheSet<V>(map: Map<string, V>, key: string, value: V) {
  if (map.size >= UA_CACHE_MAX) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/** Whether a user agent is a known bot or crawler. No user agent at all counts as a bot. */
export function isBotAgent(userAgent: string | null | undefined): boolean {
  if (!userAgent?.trim()) return true;
  const cached = botCache.get(userAgent);
  if (cached !== undefined) return cached;
  const result = isbot(userAgent);
  cacheSet(botCache, userAgent, result);
  return result;
}

function parseUa(userAgent: string) {
  const cached = parsedUaCache.get(userAgent);
  if (cached) return cached;
  let type: string | undefined;
  try {
    type = Bowser.parse(userAgent).platform.type;
  } catch {
    type = undefined;
  }
  const baseDevice =
    type === "mobile" || type === "tablet" ? type : type === "tv" ? "smarttv" : "desktop";
  const parsed = {
    browser: browserName(userAgent),
    os: detectOS(userAgent),
    baseDevice,
  };
  cacheSet(parsedUaCache, userAgent, parsed);
  return parsed;
}

function applyScreen(baseDevice: string, screen: string | null): string {
  if (baseDevice === "desktop" && screen) {
    const x = screen.indexOf("x");
    const width = Number(x >= 0 ? screen.slice(0, x) : screen);
    if (width <= 1920) return "laptop";
  }
  return baseDevice;
}

/** Device type, as Umami's getDevice: a desktop with a screen up to 1920 wide is a laptop. */
export function deviceOf(userAgent: string, screen: string | null): string {
  return applyScreen(parseUa(userAgent).baseDevice, screen);
}

/** Browser, OS and device of one hit. */
export function detectClient(userAgent: string, screen: string | null): TagClientInfo {
  const { browser, os, baseDevice } = parseUa(userAgent);
  return {
    browser,
    os,
    device: applyScreen(baseDevice, screen),
  };
}
