import { inspectFieldFrames, inspectGeometry } from "./geometry.ts";
import type { Page, Response } from "@playwright/test";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";

const axePath = createRequire(import.meta.url).resolve("axe-core/axe.min.js");

type TableLabel = { field: "device" | "workspace" | "employee" | "email" | "notice" | "roleRefDigest"; text: string };

// A demo name can include a random UUID. Only accept an exact source label from the corresponding
// response. Never exempt a bare UUID or a label containing the row's own referenced identifiers.
export async function tableLabels(response: Response, environmentWorkspace?: string): Promise<TableLabel[]> {
    const path = new URL(response.url()).pathname;
    if (!response.ok() || response.request().method() !== "GET") return [];
    const draft = path.match(/^\/api\/v1\/workspaces\/([\da-f-]{36})\/resources\/([\da-f-]{36})\/draft$/i);
    if (draft) {
        if (draft[1] !== environmentWorkspace) return [];
    } else if (
        !/^\/api\/v1\/(?:workspaces\/[\da-f-]+\/(?:devices|audit)|admin\/(?:audit|users)|notifications)$/i.test(path)
    )
        return [];
    const data = await response.json();
    if (draft && (data?.resourceId !== draft[2] || data.content?.kind !== "ENVIRONMENT")) return [];
    const items = draft ? data.content.document?.roles : data.items;
    if (!Array.isArray(items)) return [];
    const labels: TableLabel[] = [];
    const bareUuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
    for (const row of items) {
        if (!row || typeof row !== "object") continue;
        const ids = Object.entries(row)
            .filter(([key]) => /^(?:id|\w+Ids?)$/.test(key))
            .flatMap(([, value]) => (Array.isArray(value) ? value : [value]))
            .map((value) => String(value).toLowerCase());
        if (draft) ids.push(draft[1].toLowerCase(), draft[2].toLowerCase());
        function add(field: TableLabel["field"], text: unknown) {
            if (typeof text !== "string" || bareUuid.test(text.trim())) return;
            const matches = text.match(/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/gi);
            if (!matches || matches.some((id) => ids.includes(id.toLowerCase()))) return;
            // Keep the reference name out of measurement arguments and diagnostics. Bind the
            // comparison to this workspace, environment and role even after sorting or paging.
            if (field === "roleRefDigest") {
                const key = JSON.stringify([environmentWorkspace, data.resourceId, row.roleKey, text]);
                labels.push({ field, text: createHash("sha256").update(key).digest("hex") });
            } else labels.push({ field, text });
        }
        if (draft && typeof row.roleKey === "string" && row.roleKey.trim()) add("roleRefDigest", row.secretRef);
        if (path.endsWith("/devices")) add("device", row.name);
        if (path.endsWith("/audit")) add("workspace", row.workspaceName);
        if (path.endsWith("/users")) {
            add("employee", row.displayName);
            add("email", row.email);
        }
        if (path.endsWith("/notifications") && row.planName && row.workspaceName) {
            if (bareUuid.test(row.planName.trim()) || bareUuid.test(row.workspaceName.trim())) continue;
            add("notice", `【${row.workspaceName}】${row.planName}`);
            add("notice", `[${row.workspaceName}] ${row.planName}`);
        }
    }
    return labels;
}

// Return measurements, never HTML, labels, IDs, query strings or field values from a real account.
export async function inspect(page: Page, accessibility = true, labels: TableLabel[] = []) {
    const result = await page.evaluate(async (sources) => {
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
        for (const bar of all(".vq-data-table:not([data-compact-controls]) > .vq-data-table-toolbar")) {
            const size = bar.querySelector<HTMLElement>(":scope > .vq-data-table-size");
            const search = bar.querySelector<HTMLElement>(":scope > .vq-data-table-controls > .vq-user-search");
            if (!size || !search || !visible(size) || !visible(search) || bar.clientWidth > 620) continue;
            const a = size.getBoundingClientRect();
            const b = search.getBoundingClientRect();
            if (a.bottom <= b.top || b.bottom <= a.top) check(bar, "search-wrap");
        }
        for (const table of document.querySelectorAll<HTMLTableElement>("table[data-vq-table]")) {
            if (table.tHead?.rows.length !== 1 || !visible(table)) continue;
            const area = table.parentElement;
            if (area?.matches(".table-scroll") && area.scrollWidth > area.clientWidth + 1) {
                const start = area.getBoundingClientRect().left + area.clientLeft;
                let left = start;
                let right = start + area.clientWidth;
                let scrollable = false;
                for (const head of table.tHead.rows[0].cells) {
                    if (!visible(head)) continue;
                    const style = getComputedStyle(head);
                    const box = head.getBoundingClientRect();
                    if (style.position !== "sticky") scrollable = true;
                    else if (style.left !== "auto") left = Math.max(left, box.right);
                    else if (style.right !== "auto") right = Math.min(right, box.left);
                }
                if (scrollable && right <= left) check(table, "pinned-overlap");
                // Measure the label itself. A centered cell can still place its text outside the viewport.
                for (const cell of table.querySelectorAll<HTMLElement>(":scope > tbody > tr > td.vq-table-empty")) {
                    if (!visible(cell) || cell.querySelector("button,[role],svg")) continue;
                    const text = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
                    let node = text.nextNode();
                    while (node && !node.textContent?.trim()) node = text.nextNode();
                    if (!node || text.nextNode()) continue;
                    const range = document.createRange();
                    range.selectNodeContents(node);
                    const label = range.getBoundingClientRect();
                    if (
                        !label.width ||
                        !label.height ||
                        getComputedStyle(node.parentElement ?? cell).visibility !== "visible"
                    )
                        continue;
                    if (Math.abs(label.left + label.width / 2 - start - area.clientWidth / 2) > 1)
                        check(cell, "state-offset");
                }
            }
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
        const uuid = /[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/i;
        async function originalLabel(el: HTMLElement) {
            if (
                !(el instanceof HTMLTableCellElement) ||
                el.matches("[data-vq-identifier]") ||
                el.querySelector("[data-vq-identifier]")
            )
                return false;
            const text = el.innerText;
            const matches = (field: TableLabel["field"], value = text) =>
                sources.some((label) => label.field === field && label.text === value);
            const table = el.closest("table");
            if (
                el.cellIndex === 3 &&
                table?.matches('[aria-label="业务角色身份"],[aria-label="Business role identities"]')
            ) {
                const heading = table.tHead?.rows[0]?.cells[3]?.innerText;
                const role = el.closest("tr")?.cells[1]?.innerText;
                const resource = location.pathname.match(/^\/resources\/environments\/([\da-f-]{36})$/i)?.[1];
                const workspaces = new URLSearchParams(location.search).getAll("workspaceId");
                if (
                    !resource ||
                    workspaces.length !== 1 ||
                    !role ||
                    (heading !== "凭证引用" && heading !== "Secret reference")
                )
                    return false;
                const key = JSON.stringify([workspaces[0], resource, role, text]);
                const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
                return matches(
                    "roleRefDigest",
                    Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, "0")).join(""),
                );
            }
            if (el.cellIndex === 1 && el.closest(".vq-runtime-devices-table")) return matches("device");
            if (el.cellIndex === 1 && el.closest(".vq-operation-audit-table")) return matches("workspace");
            if (el.closest(".vq-admin-user-table")) {
                if (el.querySelector(".vq-admin-user-email")) return matches("email");
                const name = el.querySelector<HTMLElement>(".vq-admin-user-name")?.innerText;
                if (name && text.endsWith(name) && !uuid.test(text.slice(0, -name.length)))
                    return matches("employee", name);
            }
            if (el.matches(".vq-notification-table td.vq-table-summary")) {
                const prefix = text.replace(/(?:（[^（）]*）| \([^()]*\))$/, "");
                return !uuid.test(text.slice(prefix.length)) && matches("notice", prefix);
            }
            return false;
        }
        for (const el of all("main table[data-vq-table] td, [role=option]")) {
            if (uuid.test(el.innerText) && !(await originalLabel(el))) check(el, "uuid-review");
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
    }, labels);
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
