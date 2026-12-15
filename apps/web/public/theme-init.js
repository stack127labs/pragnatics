// Runs before the first paint: picks light or dark from the saved choice, else
// the system setting. Kept in step with src/lib/theme.ts.
(() => {
  let saved = null;
  try {
    saved = localStorage.getItem("pragnatics-theme");
  } catch {}
  const dark =
    saved === "dark" || (saved !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  document.documentElement.style.colorScheme = dark ? "dark" : "light";
})();
