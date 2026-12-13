// Resolve the palette before the stylesheet paints the first frame.
(() => {
    let theme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    try {
        const saved = localStorage.getItem("veriq-theme");
        if (saved === "light" || saved === "dark") theme = saved;
    } catch {
        // Storage can be disabled for local previews.
    }
    document.documentElement.dataset.theme = theme;
})();
