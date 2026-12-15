// The tag's script file, served at PRAGNATICS_SCRIPT_PATH (apps/api/src/tag.ts):
// the minified browser script the `@pragnatics/tracker` package builds
// (packages/tracker), and its Subresource Integrity value. The SRI value
// pins this exact file, so each Pragnatics upgrade that changes the script
// changes it too: a page that adds integrity=… to the snippet must take the
// new value after each upgrade, or browsers refuse the script.

import { TRACKER_JS, TRACKER_SRI } from "@pragnatics/tracker";
import type { TagScript } from "./tag.ts";

export function loadTagScript(): TagScript {
  return { js: TRACKER_JS, sri: TRACKER_SRI };
}
