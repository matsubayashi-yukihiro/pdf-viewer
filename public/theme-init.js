// Set the background before the PDF viewer bundle loads. The app applies
// the full palette and tracks subsequent system changes.
try {
  const mode = JSON.parse(localStorage.getItem("folio-theme") || "null")?.mode
  if (mode === "sepia" || mode === "dark") document.documentElement.dataset.theme = mode
  if (mode === "system" && matchMedia("(prefers-color-scheme: dark)").matches)
    document.documentElement.dataset.theme = "dark"
} catch {
  // Leave the default light background in place.
}
