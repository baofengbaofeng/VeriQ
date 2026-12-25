const root = document.documentElement;
const language = root.lang === "zh-CN" ? "zh" : "en";
const theme = root.dataset.theme;
const desktop = root.dataset.guidePlatform === "desktop";
const articleDirectory = desktop ? "./" : "./browser/";
const copy =
    language === "zh"
        ? {
              title: desktop ? "VeriQ · 桌面使用指南" : "VeriQ · 使用指南",
              contents: "指南目录",
              dark: "深色主题",
              light: "浅色主题",
              loading: "正在加载指南",
              unavailable: "无法加载指南，请刷新页面重试",
          }
        : {
              title: desktop ? "VeriQ · Desktop user guide" : "VeriQ · User guide",
              contents: "Guide contents",
              dark: "Dark mode",
              light: "Light mode",
              loading: "Loading the guide",
              unavailable: "Unable to load the guide. Refresh the page to try again",
          };
const contents = document.querySelector("#guide-contents");
const frame = document.querySelector("#guide-frame");
const status = document.querySelector("#guide-status");

function catalogLink(page, lang = language, appearance = theme) {
    return `?${new URLSearchParams({ page, lang, theme: appearance })}`;
}

function navigationIcon(name) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const use = document.createElementNS(svg.namespaceURI, "use");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("width", "16");
    svg.setAttribute("height", "16");
    use.setAttribute("href", `./admin-icons.svg#${name}`);
    svg.append(use);
    return svg;
}

async function loadCatalog() {
    document.querySelector("#guide-title").textContent = copy.title;
    document.title = copy.title;
    contents.setAttribute("aria-label", copy.contents);
    status.textContent = copy.loading;
    try {
        const response = await fetch(`${articleDirectory}catalog.json`);
        if (!response.ok) throw new Error("Guide catalog unavailable");
        const groups = await response.json();
        const pages = groups.flatMap((group) => group.pages);
        const requested = new URLSearchParams(window.location.search).get("page");
        const current = pages.find((page) => page.id === requested) ?? pages[0];

        for (const group of groups) {
            const heading = document.createElement("h2");
            heading.textContent = group.title[language];
            if (!desktop && group.icon) heading.prepend(navigationIcon(group.icon));
            const list = document.createElement("ul");
            for (const page of group.pages) {
                const entry = document.createElement("li");
                const link = document.createElement("a");
                link.textContent = page.title[language];
                link.href = catalogLink(page.id);
                if (page === current) {
                    link.setAttribute("aria-current", "page");
                    if (!desktop) {
                        document.querySelector("#guide-group").textContent = group.title[language];
                        document.querySelector("#guide-page").before(navigationIcon("chevron-right"));
                        document.querySelector("#guide-page").textContent = page.title[language];
                        document.querySelector(".guide-location").hidden = false;
                    }
                }
                entry.append(link);
                list.append(entry);
            }
            contents.append(heading, list);
        }

        const languageLink = document.querySelector("#guide-language");
        languageLink.lang = language === "zh" ? "en" : "zh-CN";
        languageLink.textContent = language === "zh" ? "English" : "中文";
        languageLink.href = catalogLink(current.id, language === "zh" ? "en" : "zh");
        const themeLink = document.querySelector("#guide-theme");
        themeLink.textContent = theme === "dark" ? copy.light : copy.dark;
        themeLink.href = catalogLink(current.id, language, theme === "dark" ? "light" : "dark");
        const params = new URLSearchParams({ lang: language, theme });
        if (!desktop) {
            languageLink.prepend(navigationIcon("globe"));
            themeLink.prepend(navigationIcon(theme === "dark" ? "sun" : "moon"));
            params.set("view", "full");
        }
        frame.title = current.title[language];
        frame.src = `${articleDirectory}${current.id}.html?${params}`;
        frame.hidden = false;
        status.hidden = true;
        contents.querySelector('[aria-current="page"]').scrollIntoView({ block: "nearest" });
    } catch {
        status.textContent = copy.unavailable;
    }
}

void loadCatalog();
