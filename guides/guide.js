(() => {
    const params = new URLSearchParams(window.location.search);
    let language = params.get("lang");
    let theme = params.get("theme");
    try {
        language ??= localStorage.getItem("veriq.language") ?? localStorage.getItem("veriq-language");
        theme ??= localStorage.getItem("veriq.theme") ?? localStorage.getItem("veriq-theme");
    } catch {
        // The article iframe can use an opaque origin. Its URL already carries the app preferences.
    }
    const root = document.documentElement;
    root.lang = language === "zh" ? "zh-CN" : "en";
    root.dataset.theme = theme === "dark" ? "dark" : "light";
    if (params.get("view") === "full") root.dataset.guideView = "full";

    document.addEventListener("DOMContentLoaded", () => {
        const heading = document.querySelector(`.guide-article article[lang="${root.lang}"] h1`);
        if (heading) document.title = `${heading.textContent.trim()} · VeriQ`;
    });
})();
