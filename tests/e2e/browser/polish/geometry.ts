// Measure the painted frame once. Compound fields have a smaller, borderless inner input.
export function inspectFieldFrames(root: Element) {
    const issues: string[] = [];
    // Chromium can return dimensions for content of a closed <details> during a forced layout.
    const visible = (el: Element) =>
        el.checkVisibility({ visibilityProperty: true }) && el.getBoundingClientRect().width > 0;
    const frames = root.querySelectorAll(
        ".vq-user-search, .vq-workspace-picker, .vq-select-trigger, " +
            "select:not([multiple], [size]), input:is(:not([type]), " +
            "[type=text], [type=search], [type=url], [type=email], " +
            "[type=tel], [type=password], [type=number])",
    );
    for (const [index, el] of Array.from(frames).entries()) {
        const css = getComputedStyle(el);
        const { height } = el.getBoundingClientRect();
        if (!visible(el) || !height || !parseFloat(css.borderTopWidth)) continue;
        const target = el.localName + "[" + index + "]";
        if (height !== 36) issues.push("control-height " + target + " " + height + "px");
        if (css.borderRadius !== "8px") issues.push("control-radius " + target + " " + css.borderRadius);
    }
    for (const group of root.querySelectorAll(".vq-http-versions, .vq-http-credentials")) {
        if (!visible(group)) continue;
        const pickers = group.querySelectorAll('.vq-workspace-picker [role="combobox"]');
        if (Array.from(pickers).filter(visible).length !== 2)
            issues.push(group.matches(".vq-http-credentials") ? "http-credential-picker" : "http-version-picker");
    }
    const jsonGroups = ".vq-value, .vq-json-property, .vq-json-member";
    const nestedGroups =
        ".vq-item, .vq-case-step-item-fields, .vq-case-step-fields .vq-section, " +
        ".recording-tool-content fieldset, .recording-step, " +
        ".desktop-settings-content fieldset, .desktop-retention fieldset";
    for (const group of root.querySelectorAll(jsonGroups + ", " + nestedGroups)) {
        if (!visible(group)) continue;
        const css = getComputedStyle(group);
        if (
            parseFloat(css.borderTopWidth) &&
            parseFloat(css.borderInlineStartWidth) &&
            parseFloat(css.borderInlineEndWidth) &&
            parseFloat(css.borderBottomWidth)
        )
            issues.push(group.matches(jsonGroups) ? "json-group-frame" : "nested-form-frame");
    }
    for (const group of root.querySelectorAll(".vq-compact-json")) {
        const type = group.querySelector(':scope > .vq-field [role="combobox"]');
        const input = group.querySelector(":scope > .vq-json-add input");
        const add = group.querySelector(":scope > .vq-json-add button");
        if (!type || !input || !add || !visible(group)) continue;
        const addBounds = add.getBoundingClientRect();
        const controls = [type.getBoundingClientRect(), input.getBoundingClientRect(), addBounds];
        const centers = controls.map((box) => box.top + box.height / 2);
        if (group.getBoundingClientRect().width > 520 && Math.max(...centers) - Math.min(...centers) > 1)
            issues.push("json-add-row");
        for (const remove of group.querySelectorAll(":scope > .vq-json-member > .vq-icon-button")) {
            if (Math.abs(remove.getBoundingClientRect().right - addBounds.right) > 1) {
                issues.push("json-action-edge");
                break;
            }
        }
        if (group.scrollWidth > group.clientWidth + 1) issues.push("json-overflow");
    }
    return issues;
}

// Runs in the page. Only rule names, structural positions and CSS pixel deltas leave the browser.
export function inspectGeometry() {
    const issues = new Set<string>();
    const rect = (el: Element) => el.getBoundingClientRect();
    const visible = (el: Element) =>
        rect(el).width > 1 &&
        rect(el).height > 1 &&
        !el.closest(".vq-visually-hidden,[hidden]") &&
        getComputedStyle(el).visibility === "visible";
    const controls =
        "input:not([type=checkbox],[type=radio],[type=hidden],[type=file]),.vq-select-trigger,.vq-workspace-combobox";
    const single = (parent: Element) => {
        const matches = Array.from(parent.querySelectorAll(controls)).filter(
            (el) =>
                visible(el) &&
                !el.parentElement?.closest(".vq-workspace-combobox") &&
                el.closest("table") === parent.closest("table"),
        );
        const [match] = matches;
        if (matches.length !== 1 || !match) return;
        return match.querySelector(".vq-workspace-picker") ?? match;
    };
    const compare = (rule: string, where: string, ...values: number[]) => {
        const delta = Math.max(...values) - Math.min(...values);
        if (delta > 1) issues.add(rule + " " + where + " " + Math.round(delta * 10) / 10 + "px");
    };
    // A centered line can sit inside a perfectly aligned full-width block.
    const textStart = (el: Element) => {
        const nodes = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        const range = document.createRange();
        for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
            if (!node.textContent?.trim() || node.parentElement?.closest(".vq-visually-hidden,[hidden]")) continue;
            range.selectNodeContents(node);
            for (const box of range.getClientRects()) if (box.width > 0) return box.left;
        }
    };
    for (const [index, group] of document
        .querySelectorAll(".vq-skill-preview nav, .vq-skill-preview nav details")
        .entries()) {
        const rows = Array.from(group.querySelectorAll(":scope > button")).filter(visible);
        if (rows.length < 2) continue;
        const where = "folder" + index;
        compare("file-row-start", where, ...rows.map((row) => rect(row).left));
        compare("file-row-end", where, ...rows.map((row) => rect(row).right));
        const icons = rows.map((row) => row.querySelector("svg")).filter((icon) => icon !== null);
        compare("file-icon-start", where, ...icons.map((icon) => rect(icon).left));
        compare("file-name-start", where, ...rows.map(textStart).filter((start) => start !== undefined));
    }
    for (const [index, intro] of document.querySelectorAll(".vq-workspace-dialog > .vq-dialog-intro").entries()) {
        const title = intro.parentElement?.querySelector(":scope > .vq-card-heading > h2");
        if (!title || !visible(title) || !visible(intro)) continue;
        const heading = textStart(title);
        const note = intro.querySelector(':scope > [role="note"]');
        const description = note ? rect(note).left : textStart(intro);
        if (note && visible(note)) {
            const label = note.querySelector("span");
            const start = label && textStart(label);
            if (label && start != null) compare("dialog-note-start", "dialog" + index, start, rect(label).left);
        }
        if (heading !== undefined && description !== undefined)
            compare("dialog-intro-start", "dialog" + index, heading, description);
    }
    for (const [index, surface] of document.querySelectorAll<HTMLElement>("[data-vq-dialog]").entries()) {
        if (!visible(surface)) continue;
        const where = "surface" + index;
        const box = rect(surface);
        const sheet = surface.matches(".vq-sheet");
        const style = getComputedStyle(surface);
        if (sheet) {
            const title = surface.querySelector(".vq-sheet-title");
            const desc = surface.querySelector(":scope > .vq-sheet-desc");
            const body = surface.querySelector(":scope > .vq-sheet-body");
            if (title && body && visible(title) && visible(body)) {
                const start = textStart(title);
                const hint = desc && visible(desc) ? textStart(desc) : undefined;
                if (start !== undefined && hint !== undefined) compare("drawer-intro-start", where, start, hint);
                const header = surface.querySelector(":scope > .vq-sheet-header");
                if (header) {
                    const bar = document.querySelector(".vq-header");
                    if (bar && visible(bar))
                        compare("drawer-header-bottom", where, rect(bar).bottom, rect(header).bottom);
                    const head = getComputedStyle(header);
                    const content = getComputedStyle(body);
                    compare(
                        "drawer-padding",
                        where,
                        ...[head.paddingLeft, head.paddingRight, content.paddingLeft, content.paddingRight].map(
                            parseFloat,
                        ),
                    );
                }
            }
        } else {
            compare(
                "dialog-padding",
                where,
                24,
                ...[style.paddingLeft, style.paddingRight, style.paddingTop, style.paddingBottom].map(parseFloat),
            );
            compare("dialog-center", where, innerWidth / 2, box.left + box.width / 2);
            compare("dialog-center-y", where, innerHeight / 2, box.top + box.height / 2);
            const actions = surface.querySelector(":scope > .vq-workspace-form-actions");
            if (actions && visible(actions) && surface.querySelector(":scope > .vq-monaco-field")) {
                if (surface.scrollHeight > surface.clientHeight + 1) issues.add("editor-actions-overflow " + where);
            }
        }
    }
    const center = (box: DOMRect) => box.top + box.height / 2;
    const peers = (where: string, boxes: DOMRect[]) => {
        if (boxes.length < 2) return;
        compare("row-controls-top", where, ...boxes.map((b) => b.top));
        compare("row-controls-center", where, ...boxes.map(center));
        compare("row-controls-bottom", where, ...boxes.map((b) => b.bottom));
    };
    const checkField = (control: Element, where: string) => {
        const box = rect(control);
        const field = control.closest(".vq-field");
        const label = field?.querySelector(":scope > label .vq-field-label, :scope > .vq-field-label");
        if (label && visible(label)) compare("label-start", where, box.left, rect(label).left);
        const hint = field?.querySelector(":scope > .vq-field-hint");
        if (hint && visible(hint)) {
            compare("hint-start", where, box.left, rect(hint).left);
            compare("hint-gap", where, 4, rect(hint).top - box.bottom);
            return rect(hint);
        }
    };
    for (const [index, table] of document.querySelectorAll<HTMLTableElement>("table[data-vq-table]").entries()) {
        if (!visible(table)) continue;
        const editor = table.matches(".vq-case-declaration-table,.vq-fixture-member-table");
        // Measure the visible field borders, not the padded cells or the full-width scroll viewport.
        const member = table.matches(".vq-fixture-member-table");
        const parentType = member
            ? table.closest(".vq-typed-field")?.querySelector(":scope > .vq-field .vq-select-trigger")
            : null;
        const boundary = parentType && visible(parentType) ? rect(parentType) : rect(table);
        const columns = new Map<number, DOMRect>();
        for (const row of table.rows) {
            if (!visible(row) || row.parentElement === table.tHead) continue;
            const where = "table" + index + "/row" + row.rowIndex;
            const boxes: DOMRect[] = [];
            const hints: DOMRect[] = [];
            for (const cell of row.cells) {
                if (cell.colSpan !== 1 || !visible(cell)) continue;
                const control = single(cell);
                if (!control) continue;
                const box = rect(control);
                const pos = where + "/col" + cell.cellIndex;
                if (member && cell.cellIndex === 0) compare("member-left", pos, box.left, boundary.left);
                if (member && cell.cellIndex === 2) compare("member-right", pos, box.right, boundary.right);
                boxes.push(box);
                const other = columns.get(cell.cellIndex);
                if (other) {
                    compare("column-edges-left", pos, box.left, other.left);
                    compare("column-edges-right", pos, box.right, other.right);
                } else columns.set(cell.cellIndex, box);
                const bounds = rect(cell);
                if (box.left < bounds.left - 1 || box.right > bounds.right + 1) issues.add("cell-overflow " + pos);
                if (editor) {
                    const hint = checkField(control, pos);
                    if (hint) hints.push(hint);
                    const style = getComputedStyle(cell);
                    compare("field-inset", pos, box.left - bounds.left, parseFloat(style.paddingLeft));
                }
            }
            peers(where, boxes);
            const firstBox = boxes[0];
            if (!editor || !firstBox) continue;
            const action = row.querySelector(":scope > .vq-table-action-column");
            const icon =
                action?.querySelector("button") ?? row.querySelector(":scope > td > .vq-fixture-member-entry > button");
            if (icon && visible(icon)) {
                compare("action-center", where, center(firstBox), center(rect(icon)));
                if (action && rect(action).width > rect(icon).width + 26) issues.add("action-space " + where);
            }
            if (hints.length > 1) compare("hint-row", where, ...hints.map((h) => h.top));
            // Constrained editors may wrap. Flag narrow wrapped hints only if another column has room.
            if (hints.some((h) => h.height > 24 && h.width < 130) && boxes.some((b) => b.width > 260))
                issues.add("cramped-hint " + where);
        }
    }
    for (const [index, grid] of document.querySelectorAll(".vq-case-basics,.vq-case-resource-grid").entries()) {
        if (!visible(grid)) continue;
        const rows = new Map<number, DOMRect[]>();
        for (const cell of grid.children) {
            if (!visible(cell) || cell.querySelector("table")) continue;
            const control = single(cell);
            if (!control) continue;
            const y = rect(cell).top;
            const boxes = rows.get(y) ?? [];
            checkField(control, "grid" + index + "/field" + Array.from(grid.children).indexOf(cell));
            boxes.push(rect(control));
            rows.set(y, boxes);
        }
        let n = 0;
        for (const boxes of rows.values()) peers("grid" + index + "/row" + n++, boxes);
    }
    for (const menu of document.querySelectorAll("[role=listbox],.vq-table-filter-menu")) {
        if (!visible(menu)) continue;
        const bounds = rect(menu);
        if (bounds.left < -1 || bounds.right > innerWidth + 1 || menu.scrollWidth > menu.clientWidth + 1)
            issues.add("menu-overflow");
    }
    return Array.from(issues);
}
