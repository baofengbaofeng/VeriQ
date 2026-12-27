// Load the translated site copy before binding controls to language changes.
/*
 * global siteCopy -- Defined by the locale script loaded before this entry.
 */
(() => {
    const root = document.documentElement;
    const language = document.querySelector("#language");
    const theme = document.querySelector("#theme");
    const menu = document.querySelector("#menu");
    const links = document.querySelector("#links");
    const dashboard = document.querySelector("#dashboard");
    const viewer = document.querySelector("dialog");
    const large = document.querySelector("#large");

    function remember(key, value) {
        try {
            localStorage.setItem(key, value);
        } catch {
            // The controls still work without persistent storage.
        }
    }

    function updatePreview() {
        const lang = language.value;
        const palette = root.dataset.theme;
        const contentLanguage = lang === "zh" ? "zh" : "en";
        theme.setAttribute("aria-label", siteCopy[lang][palette === "dark" ? "light" : "dark"]);
        dashboard.src = `./assets/screenshots/dashboard-${contentLanguage}-${palette}.svg`;
        for (const guide of document.querySelectorAll("[data-guide]")) {
            guide.search = new URLSearchParams({ lang: contentLanguage, theme: palette });
        }
    }

    function translate() {
        const lang = language.value;
        const copy = siteCopy[lang];
        root.lang = lang === "zh" ? "zh-CN" : lang;
        document.title = copy.title;
        document.querySelector("meta[name=description]").content = copy.intro;
        for (const node of document.querySelectorAll("[data-i18n]")) {
            node.textContent = copy[node.dataset.i18n];
        }
        for (const node of document.querySelectorAll("[data-label]")) {
            node.setAttribute("aria-label", copy[node.dataset.label]);
        }
        const readme = {
            en: "README.md",
            zh: "README.zh.md",
            ja: "README.jp.md",
            pt: "README.pt.md",
            es: "README.es.md",
        };
        for (const link of document.querySelectorAll("[data-setup]")) {
            link.href = `https://github.com/baofengbaofeng/VeriQ/blob/dev/${readme[lang]}#quickstart`;
        }
        dashboard.alt = large.alt = copy.alt;
        updatePreview();
    }

    let initial = navigator.language.split("-")[0];
    try {
        initial = localStorage.getItem("veriq-language") || initial;
    } catch {
        // Use the browser language when storage is unavailable.
    }
    language.value = Object.hasOwn(siteCopy, initial) ? initial : "en";
    translate();
    language.addEventListener("change", () => {
        translate();
        remember("veriq-language", language.value);
    });
    theme.addEventListener("click", () => {
        root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
        updatePreview();
        remember("veriq-theme", root.dataset.theme);
    });

    function setMenu(open) {
        menu.setAttribute("aria-expanded", String(open));
        links.classList.toggle("open", open);
        if (open) links.querySelector("a").focus();
    }
    document.addEventListener("click", (event) => {
        setMenu(menu.contains(event.target) && menu.getAttribute("aria-expanded") === "false");
    });
    document.querySelector("nav").addEventListener("focusout", (event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setMenu(false);
    });
    document.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && links.classList.contains("open")) {
            setMenu(false);
            menu.focus();
        }
    });
    function openViewer() {
        large.src = dashboard.src;
        viewer.showModal();
        viewer.querySelector(".pan").scrollTo(0, 0);
    }
    document.querySelector("#screenshot").addEventListener("click", openViewer);
    document.querySelector("#expand").addEventListener("click", openViewer);
    document.querySelector("#close").addEventListener("click", () => viewer.close());
    viewer.addEventListener("click", (event) => {
        if (event.target === viewer) viewer.close();
    });

    // The curves cross behind the dashboard, keeping the headings clear.
    const ribbon = document.querySelector(".waves g");
    for (let i = 0; i < 36; i++) {
        const line = document.createElementNS(ribbon.namespaceURI, "path");
        line.setAttribute(
            "d",
            `M-10 ${80 + i * 9} C230 ${460 - i * 8},350 ${-40 + i * 10},810 300 ` +
                `S1370 ${450 - i * 12},1610 ${120 + i * 8}`,
        );
        ribbon.append(line);
    }
})();
