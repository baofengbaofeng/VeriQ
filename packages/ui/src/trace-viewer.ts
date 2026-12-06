export type TraceViewerPreferences = {
    language: "zh" | "en";
    theme: "light" | "dark";
};

export function traceViewerPreferences(language: TraceViewerPreferences["language"]): TraceViewerPreferences {
    const setting = document.documentElement.dataset.theme;
    const dark = setting ? setting === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
    return { language, theme: dark ? "dark" : "light" };
}

// Serialized for the Web iframe and the isolated desktop window. Keep all viewer logic inside this function.
function installTraceViewerPreferences(initial: TraceViewerPreferences, typography: string) {
    const container = document.getElementById("root");
    if (!container || document.getElementById("veriq-trace-preferences")) return;
    const root = container;
    if (typography) {
        const style = document.createElement("style");
        style.textContent = typography;
        document.head.append(style);
        document.documentElement.setAttribute("data-veriq-trace-viewer", "");
    }

    const labels: Record<string, string> = {
        Actions: "操作",
        Metadata: "元数据",
        Action: "操作时",
        Before: "操作前",
        After: "操作后",
        Locator: "定位器",
        Call: "调用",
        Log: "日志",
        Errors: "错误",
        Console: "控制台",
        Network: "网络",
        Source: "源码",
        Attachments: "附件",
        Annotations: "注释",
        Settings: "设置",
        Theme: "主题",
        "Dark mode": "深色",
        "Light mode": "浅色",
        System: "跟随系统",
        "Filter actions": "筛选操作",
        "Select file": "选择文件",
        "Drop Playwright Trace to load": "将 Playwright 录制文件拖到这里",
        "Loading Playwright Trace...": "正在加载 Playwright 录制…",
        "Show all": "显示全部",
        "Clear filter": "清除筛选",
        "Previous action": "上一步",
        "Next action": "下一步",
        "Pick locator": "选取定位器",
        "DOM Snapshot": "DOM 快照",
        "Open snapshot in a new tab": "在新标签页打开快照",
        "Copy to clipboard": "复制到剪贴板",
        "Playback position": "播放位置",
        "Playback speed": "播放速度",
        Close: "关闭",
        Play: "播放",
        Pause: "暂停",
        Copy: "复制",
        Time: "时间",
        Browser: "浏览器",
        Viewport: "视口",
        Parameters: "参数",
        "Return value": "返回值",
        Name: "名称",
        Method: "方法",
        Status: "状态",
        Type: "类型",
        Size: "大小",
        Duration: "耗时",
        Headers: "标头",
        Request: "请求",
        Response: "响应",
        Preview: "预览",
        Body: "正文",
        Timing: "计时",
    };
    const textControls = [
        ".tabbed-pane-tab-label",
        ".tabbed-pane select option",
        ".settings-view label",
        ".settings-view option",
        ".workbench-loader button",
        ".workbench-loader .title",
        ".progress-content .title",
        ".network-filters button",
        ".network-grid-view [role=columnheader]",
        ".network-grid-view th",
        ".network-request-details-tab button",
    ].join(", ");
    const attributeControls = "button, input, select, [role=tab], .playback-scrubber, .snapshot-switcher > iframe";
    const attributes = ["aria-label", "placeholder", "title"];
    type Edit = { original: string; translated: string };
    const textEdits = new WeakMap<Text, Edit>();
    const attributeEdits = new WeakMap<Element, Map<string, Edit>>();
    let language = initial.language;

    function translation(value: string): Edit | undefined {
        const key = value.trim();
        const label = Object.hasOwn(labels, key) ? labels[key] : undefined;
        if (!label) return;
        return { original: value, translated: value.replace(key, label) };
    }

    function translateText(node: Text) {
        if (!node.parentElement?.matches(textControls)) return;
        const value = node.data;
        const previous = textEdits.get(node);
        if (language === "en") {
            if (previous?.translated === value) node.data = previous.original;
            textEdits.delete(node);
            return;
        }
        if (previous?.translated === value) return;
        const next = translation(value);
        if (next) {
            textEdits.set(node, next);
            node.data = next.translated;
        } else textEdits.delete(node);
    }

    function translateAttributes(element: Element) {
        if (!element.matches(attributeControls)) return;
        const edits = attributeEdits.get(element) ?? new Map<string, Edit>();
        for (const attribute of attributes) {
            const value = element.getAttribute(attribute);
            const previous = edits.get(attribute);
            if (language === "en") {
                if (previous && previous.translated === value) element.setAttribute(attribute, previous.original);
                edits.delete(attribute);
            } else if (value !== null && value !== previous?.translated) {
                const next = translation(value);
                if (next) {
                    edits.set(attribute, next);
                    element.setAttribute(attribute, next.translated);
                } else edits.delete(attribute);
            }
        }
        if (edits.size) attributeEdits.set(element, edits);
        else attributeEdits.delete(element);
    }

    function translateSubtree(element: Element) {
        const controls = `${textControls}, ${attributeControls}`;
        for (const control of [element, ...element.querySelectorAll(controls)]) {
            translateAttributes(control);
            for (const child of control.childNodes) if (child instanceof Text) translateText(child);
        }
    }

    const toolbar = document.createElement("div");
    toolbar.id = "veriq-trace-preferences";
    toolbar.style.cssText =
        "display:flex;justify-content:flex-end;gap:12px;padding:4px 10px;flex:none;" +
        "border-bottom:1px solid var(--vscode-panel-border);font:inherit";
    document.body.style.flexDirection = "column";
    root.style.flex = "1";
    root.style.minHeight = "0";
    root.before(toolbar);

    const languageLabel = document.createElement("label");
    const languageText = document.createTextNode("");
    const languageSelect = document.createElement("select");
    languageSelect.add(new Option("English", "en"));
    languageSelect.add(new Option("简体中文", "zh"));
    languageLabel.append(languageText, languageSelect);

    const themeLabel = document.createElement("label");
    const themeText = document.createTextNode("");
    const themeSelect = document.createElement("select");
    const light = new Option("Light", "light");
    const dark = new Option("Dark", "dark");
    themeSelect.add(light);
    themeSelect.add(dark);
    themeLabel.append(themeText, themeSelect);
    toolbar.append(languageLabel, themeLabel);

    function setLanguage(value: TraceViewerPreferences["language"]) {
        language = value;
        document.documentElement.lang = value === "zh" ? "zh-CN" : "en";
        document.title = value === "zh" ? "Playwright Trace 回看" : "Playwright Trace Viewer";
        languageSelect.value = value;
        languageText.data = value === "zh" ? "语言 " : "Language ";
        themeText.data = value === "zh" ? "主题 " : "Theme ";
        light.textContent = value === "zh" ? "浅色" : "Light";
        dark.textContent = value === "zh" ? "深色" : "Dark";
        translateSubtree(root);
    }

    function setTheme(value: TraceViewerPreferences["theme"]) {
        const root = document.documentElement;
        const choice = `${value}-mode`;
        try {
            localStorage.setItem("theme", choice);
        } catch {
            // The explicit theme still works when the viewer has no storage access.
        }
        root.classList.toggle("dark-mode", value === "dark");
        root.classList.toggle("light-mode", value === "light");
        themeSelect.value = value;
    }

    setLanguage(initial.language);
    setTheme(initial.theme);
    languageSelect.addEventListener("change", () => setLanguage(languageSelect.value === "zh" ? "zh" : "en"));
    themeSelect.addEventListener("change", () => setTheme(themeSelect.value === "dark" ? "dark" : "light"));
    window.addEventListener("message", (event: MessageEvent) => {
        if (window.parent === window || event.source !== window.parent || event.origin !== location.origin) return;
        if (event.data?.method !== "veriq-trace-preferences") return;
        const preferences = event.data.preferences;
        if (preferences?.language === "en" || preferences?.language === "zh") setLanguage(preferences.language);
        if (preferences?.theme === "light" || preferences?.theme === "dark") setTheme(preferences.theme);
    });

    // Keep Playwright's own settings page and the toolbar aligned when either sets the theme.
    new MutationObserver(() => {
        themeSelect.value = document.documentElement.classList.contains("dark-mode") ? "dark" : "light";
    }).observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    new MutationObserver((records) => {
        if (language === "en") return;
        for (const record of records) {
            if (record.target instanceof Text) translateText(record.target);
            else if (record.type === "attributes" && record.target instanceof Element)
                translateAttributes(record.target);
            for (const node of record.addedNodes) {
                if (node instanceof Text) translateText(node);
                else if (node instanceof Element) translateSubtree(node);
            }
        }
    }).observe(root, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: attributes,
    });
}

export function traceViewerPreferencesScript(initial: TraceViewerPreferences, typography = ""): string {
    // Some bundlers insert a function-name helper, which the separate viewer realm does not otherwise have.
    const args = [JSON.stringify(initial), JSON.stringify(typography)].join(",");
    const installer = installTraceViewerPreferences.toString();
    return `(()=>{const __name=(value)=>value;(${installer})(${args});})();`;
}
