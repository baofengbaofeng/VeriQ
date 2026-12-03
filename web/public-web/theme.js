/**
 * Apply the stored theme while the page parses, avoiding a light background flash while React and the editor
 * bundle load; fall back to light when no preference can be read.
 */
try {
    document.documentElement.dataset.theme = localStorage.getItem("veriq.theme") === "dark" ? "dark" : "light";
} catch {
    document.documentElement.dataset.theme = "light";
}
document.documentElement.style.colorScheme = document.documentElement.dataset.theme;
