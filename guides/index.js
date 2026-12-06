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
            const list = document.createElement("ul");
            for (const page of group.pages) {
                const entry = document.createElement("li");
                const link = document.createElement("a");
                link.textContent = page.title[language];
                link.href = catalogLink(page.id);
                if (page === current) link.setAttribute("aria-current", "page");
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
        frame.title = current.title[language];
        frame.src = `${articleDirectory}${current.id}.html?${new URLSearchParams({ lang: language, theme })}`;
        frame.hidden = false;
        status.hidden = true;
        contents.querySelector('[aria-current="page"]').scrollIntoView({ block: "nearest" });
    } catch {
        status.textContent = copy.unavailable;
    }
}

void loadCatalog();
