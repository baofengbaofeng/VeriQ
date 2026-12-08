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
    if (!container || document.documentElement.hasAttribute("data-veriq-trace-viewer")) return;
    const root = container;
    const documentRoot = document.documentElement;
    documentRoot.setAttribute("data-veriq-trace-viewer", "");
    const style = document.createElement("style");
    style.textContent = `${typography}
        .progress-content[role="status"] {
            display: grid;
            min-block-size: 112px;
            padding: 0;
            place-items: center;
            color: #465fff;
        }
        .dark-mode .progress-content[role="status"] {
            color: #9cb9ff;
        }
        .progress-content[role="status"] > :is(.title, .progress-wrapper) {
            display: none;
        }
        .progress-content > .vq-spinner {
            inline-size: 36px;
            block-size: 36px;
        }
        @media (prefers-reduced-motion: no-preference) {
            .progress-content > .vq-spinner {
                animation: vq-spin 1s linear infinite;
            }
        }
        @keyframes vq-spin {
            to { transform: rotate(1turn); }
        }
    `;
    document.head.append(style);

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

    function updateProductName() {
        const product = root.querySelector(".workbench-loader-header .product");
        if (product && product.textContent !== "Playwright Trace") product.textContent = "Playwright Trace";
    }

    function updateLoadProgress() {
        const progress = root.querySelector(".progress-dialog > .progress-content");
        if (!progress) return;
        // Match the shared Spinner in the viewer's separate document without loading resources into it.
        if (!progress.querySelector(".vq-spinner")) {
            progress.insertAdjacentHTML(
                "beforeend",
                `<svg class="vq-spinner" aria-hidden="true" viewBox="0 0 24 24" fill="none">
                    <path d="M21 12a9 9 0 11-6.219-8.56" stroke="currentColor" stroke-width="2"
                        stroke-linecap="round" stroke-linejoin="round" />
                </svg>`,
            );
            progress.setAttribute("role", "status");
        }
        const label = language === "zh" ? "正在加载 Playwright 录制…" : "Loading Playwright Trace...";
        if (progress.getAttribute("aria-label") !== label) progress.setAttribute("aria-label", label);
    }

    function setLanguage(value: TraceViewerPreferences["language"]) {
        language = value;
        documentRoot.lang = value === "zh" ? "zh-CN" : "en";
        translateSubtree(root);
        updateLoadProgress();
    }

    let theme = initial.theme;
    function applyTheme() {
        documentRoot.classList.toggle("dark-mode", theme === "dark");
        documentRoot.classList.toggle("light-mode", theme === "light");
    }

    function setTheme(value: TraceViewerPreferences["theme"]) {
        theme = value;
        try {
            localStorage.setItem("theme", `${theme}-mode`);
        } catch {
            // Apply the current appearance even when the isolated viewer has no storage.
        }
        applyTheme();
    }

    document.title = "Playwright Trace";
    updateProductName();
    setLanguage(initial.language);
    setTheme(initial.theme);
    window.addEventListener("message", (event: MessageEvent) => {
        if (window.parent === window || event.source !== window.parent || event.origin !== location.origin) return;
        if (event.data?.method !== "veriq-trace-preferences") return;
        const preferences = event.data.preferences;
        if (preferences?.language === "en" || preferences?.language === "zh") setLanguage(preferences.language);
        if (preferences?.theme === "light" || preferences?.theme === "dark") setTheme(preferences.theme);
    });

    new MutationObserver(applyTheme).observe(documentRoot, { attributes: true, attributeFilter: ["class"] });
    new MutationObserver((records) => {
        if (records.some((record) => record.type === "childList")) {
            updateProductName();
            updateLoadProgress();
        }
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
