import { inspectFieldFrames, inspectGeometry } from "./geometry.ts";
import type { Page } from "@playwright/test";
import { createRequire } from "node:module";

const axePath = createRequire(import.meta.url).resolve("axe-core/axe.min.js");

// Return measurements, never HTML, labels, IDs, query strings or field values from a real account.
export async function inspect(page: Page, accessibility = true) {
    const result = await page.evaluate(() => {
        const issues = new Set<string>();
        const visible = (el: HTMLElement) =>
            el.offsetWidth > 0 && el.offsetHeight > 0 && getComputedStyle(el).visibility === "visible";
        const all = (s: string) => Array.from(document.querySelectorAll<HTMLElement>(s)).filter(visible);
        const check = (el: HTMLElement, rule: string) => {
            const cls = Array.from(el.classList)
                .filter((c) => /^vq-[a-z-]+$/.test(c))
                .slice(0, 2)
                .join(".");
            issues.add(rule + " " + el.localName + (cls ? "." + cls : ""));
        };
        const root = document.documentElement;
        // Only a Vite development build supplies JSX locations. Missing metadata stays unobserved.
        type Owner = { _debugSource?: { fileName: string; lineNumber: number }; return?: Owner };
        const origins = new Set<string>();
        for (const dialog of all("[role=dialog],[role=alertdialog],dialog[open]")) {
            const key = Object.keys(dialog).find((name) => name.startsWith("__reactFiber$"));
            if (!key) continue;
            let owner = Reflect.get(dialog, key) as Owner | undefined;
            while (owner) {
                const source = owner._debugSource;
                const file = source?.fileName
                    ?.replaceAll("\\", "/")
                    .match(/\/(apps\/(?:web|desktop)\/src|packages\/ui\/src)\/([\w./-]+\.tsx)$/);
                if (file && source) origins.add(file[1] + "/" + file[2] + ":" + source.lineNumber);
                owner = owner.return;
            }
        }
        if (root.scrollWidth > Math.max(1280, innerWidth) + 1) check(root, "page-overflow");
        for (const el of all(".vq-sheet,.vq-sheet-body,[role=dialog],main,.vq-preview-demo")) {
            if (el.scrollWidth > el.clientWidth + 1) check(el, "surface-overflow");
            if (el.matches(".vq-sheet")) {
                const box = el.getBoundingClientRect();
                if (Math.abs(box.right - innerWidth) > 1 || box.top !== 0 || Math.abs(box.bottom - innerHeight) > 1)
                    check(el, "sheet-edge");
                const max = innerWidth >= 1920 && el.matches(".vq-sheet-push") ? innerWidth - 1280 : innerWidth;
                if (box.width < Math.min(425, innerWidth) - 1 || box.width > max + 1)
                    check(el, "sheet-width=" + box.width);
            }
        }
        const controls = all(
            ".vq-select-trigger,.vq-btn:not(.vq-icon-button),.vq-button:not(.vq-icon-button),.vq-filter-button",
        );
        for (const el of controls) {
            if (el.hasAttribute("data-vq-icon-only")) continue;
            if (!el.innerText.trim() && !el.matches(".vq-select-trigger")) continue;
            if (el.offsetHeight !== 36) check(el, "control-height=" + el.offsetHeight);
            const css = getComputedStyle(el);
            if (css.paddingLeft !== "12px" || css.paddingRight !== "12px")
                check(el, "padding=" + css.paddingLeft + "/" + css.paddingRight);
        }
        for (const el of all(".vq-icon-button,.vq-icon-link")) {
            const css = getComputedStyle(el);
            if (css.boxShadow !== "none" || parseFloat(css.borderLeftWidth) > 0) check(el, "icon-surface");
        }
        for (const el of all("main th,main td,label,.vq-btn,.vq-state,.vq-nav a,.vq-select-trigger,.vq-sheet-title")) {
            const css = getComputedStyle(el);
            if (css.fontSize !== "12px") check(el, "font=" + css.fontSize);
        }
        for (const el of all("th.vq-table-row-number, th.vq-table-selection-column, th.vq-table-sequence")) {
            if (Math.abs(el.getBoundingClientRect().width - 50) > 1) check(el, "column-width=" + el.offsetWidth);
            if (getComputedStyle(el).textAlign !== "center") check(el, "column-alignment");
        }
        // Compare the elements that paint the labels, including sort buttons and editable column names.
        const headings = all('thead th, th[scope="col"], [role="columnheader"], .vq-option-header');
        if (headings.length && !matchMedia("(forced-colors: active)").matches) {
            const expected = root.dataset.theme === "dark" ? "rgb(152, 162, 179)" : "rgb(102, 112, 133)";
            for (const heading of headings) {
                for (const label of [heading, ...heading.querySelectorAll("*")]) {
                    if (!(label instanceof HTMLElement) || !visible(label)) continue;
                    if (
                        label.closest(
                            'select, [role="combobox"], [role="alert"], [data-vq-icon-only], .vq-field-required',
                        )
                    )
                        continue;
                    const hasText = Array.from(label.childNodes).some(
                        (node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim(),
                    );
                    if (hasText && getComputedStyle(label).color !== expected) check(label, "header-color");
                }
            }
        }
        for (const table of document.querySelectorAll<HTMLTableElement>("table[data-vq-table]")) {
            if (table.tHead?.rows.length !== 1 || !visible(table)) continue;
            for (const head of table.tHead.rows[0].cells) {
                const cells = Array.from(table.rows, (row) => row.cells[head.cellIndex]).filter(
                    (cell) => cell?.colSpan === 1 && visible(cell),
                );
                const badges = cells.filter((cell) => cell.querySelector(":scope > .vq-state:only-child"));
                const group = cells.some(
                    (cell) => cell.matches(".vq-table-start") || cell.querySelectorAll(".vq-state").length > 1,
                );
                if (!badges.length && !cells.some((cell) => cell.querySelectorAll(".vq-state").length > 1)) continue;
                for (const cell of [head, ...badges]) {
                    const alignment = getComputedStyle(cell).textAlign;
                    if (group ? alignment === "center" : alignment !== "center")
                        check(head, group ? "group-badge" : "single-badge");
                }
            }
        }
        for (const el of all("td time[datetime]")) {
            if (!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(el.innerText.trim())) check(el, "time-format");
            if (!/mono|consolas|menlo/i.test(getComputedStyle(el).fontFamily)) check(el, "time-font");
        }
        for (const el of all(".vq-preview-body [role=status], .vq-spinner")) {
            if (/^(loading|正在加载|加载中)[.… ]*$/i.test(el.innerText.trim())) check(el, "loading-text");
        }
        for (const el of all("main table[data-vq-table] td, [role=option]")) {
            if (/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/i.test(el.innerText)) check(el, "uuid-review");
        }
        return {
            issues: Array.from(issues),
            origins: Array.from(origins),
            tables: all("main table").length,
            controls: controls.length,
            alerts: all("[role=alert]").filter((el) => el.innerText.trim()).length,
            language: root.lang,
            theme: root.dataset.theme,
        };
    });
    result.issues.push(...(await page.locator("html").evaluate(inspectFieldFrames)));
    result.issues.push(...(await page.evaluate(inspectGeometry)));
    const violations: string[] = [];
    if (accessibility) {
        await page.addScriptTag({ path: axePath });
        const findings = await page.evaluate(async () => {
            const engine = (window as Window & { axe?: typeof import("axe-core") }).axe;
            if (!engine) throw new Error("axe unavailable");
            const report = await engine.run(document, {
                runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
                iframes: false,
            });
            return report.violations.map((v) => v.id + "(" + v.nodes.length + ")");
        });
        violations.push(...findings);
    }
    return { ...result, violations };
}
