// The method screens of the page group setup pop-up (setup.tsx): Path rule,
// Leave out pages, Sitemap, Paste a list, Upload a file, API, and the list of
// a way's saved pages. Each is drawn in the same Frame: a back link to home,
// the title, a line on what it does, the big number block (what this method
// brings in: teal "+N", or orange "−N" for exclude rules), its controls,
// then Back and the main button at fixed places in the footer.
//
// A method screen works on its own copy; "Add to group" (or "Done") hands
// the result to home, Back drops it.

export { ApiScreen } from "./setup-methods/ApiScreen.tsx";
export { ExcludeScreen } from "./setup-methods/ExcludeScreen.tsx";
export { FileScreen } from "./setup-methods/FileScreen.tsx";
export type { MethodProps } from "./setup-methods/Frame.tsx";
export { FOOT_BUTTON, FOOT_SMALL, Frame, Lead } from "./setup-methods/Frame.tsx";
export { ListedScreen } from "./setup-methods/ListedScreen.tsx";
export { PasteScreen } from "./setup-methods/PasteScreen.tsx";
export { PathScreen } from "./setup-methods/PathScreen.tsx";
export { SitemapScreen } from "./setup-methods/SitemapScreen.tsx";
