import { requirePresent } from "@veriq/contracts/required";
import type { RecordingCandidate } from "../shared/recording";
import schema from "@veriq/contracts/schemas/platform-v1.schema.json";

const validRoles: ReadonlySet<string> = new Set(
    requirePresent(requirePresent(schema.$defs.LocatorV1.oneOf[1]).properties.role).enum,
);

/**
 * Derives only the common roles needed by recording from the DOM structure, without reading control values or
 * approximate accessible names; the full role range is provided by the contract dropdown.
 */
export function elementRole(element: Element): string | undefined {
    const explicit = element
        .getAttribute("role")
        ?.toLowerCase()
        .split(" ")
        .find((role) => validRoles.has(role.trim()));
    if (explicit) return explicit.trim();
    if (element instanceof HTMLInputElement) {
        const type = element.type;
        if (type === "hidden") return;
        if (["button", "submit", "reset", "image", "file"].includes(type)) return "button";
        if (type === "checkbox" || type === "radio") return type;
        if (type === "number") return "spinbutton";
        if (type === "range") return "slider";
        if (["text", "search", "email", "tel", "url"].includes(type)) {
            const reference = element.getAttribute("list");
            if (
                reference &&
                element.getRootNode() instanceof Document &&
                document.getElementById(reference) instanceof HTMLDataListElement
            )
                return "combobox";
            if (type === "search") return "searchbox";
        }
        return "textbox";
    }
    if (element.matches("button")) return "button";
    if (element.matches("a[href], area[href]")) return "link";
    if (element.matches("table")) return "table";
    if (element.matches("ul, ol, menu")) return "list";
    if (element instanceof HTMLSelectElement) return element.multiple || element.size > 1 ? "listbox" : "combobox";
    if (element instanceof HTMLDataListElement) return "listbox";
    if (element.matches("textarea")) return "textbox";
}

const roles = new Set([
    "button",
    "checkbox",
    "combobox",
    "link",
    "list",
    "listbox",
    "menuitem",
    "radio",
    "searchbox",
    "switch",
    "tab",
    "table",
    "textbox",
]);
const normalize = (text: string) =>
    text
        .replace(/[\u200b\u00ad]/g, "")
        .trim()
        .replace(/\s+/g, " ");
const unsafeText = [
    "textarea,output,[contenteditable]:not([contenteditable=false i])",
    "input:is([type=submit],[type=button],[type=reset])",
].join(",");

/**
 * Reads only static text nodes and never touches form value. When whole-tree counting cannot be completed safely, the
 * 10001 sentinel is retained, forbidding a false report of a unique match.
 * Text normalization, innermost matching, and label precedence match the pinned Playwright version and are validated
 * against real Electron.
 */
export function recordingCandidates(
    event: Event,
    selected: Element | undefined,
    allowMetadata: (element: Element) => boolean,
): RecordingCandidate[] {
    const elements = selected
        ? [selected]
        : event.composedPath().filter((node): node is Element => node instanceof Element);
    const named = elements.find((element) => element.hasAttribute("veriq-id"));
    const value = named?.getAttribute("veriq-id");
    const roleTarget = elements.find((element) => roles.has(elementRole(element) ?? ""));
    const role = roleTarget && elementRole(roleTarget);
    const target = selected ?? roleTarget ?? elements[0];
    if (!target?.isConnected) return [];
    const nodes: Element[] = [];
    const tree = document.createTreeWalker(document, NodeFilter.SHOW_ELEMENT);
    let incomplete = false;
    for (let node = tree.nextNode(); node; node = tree.nextNode()) {
        if (!(node instanceof Element)) continue;
        if (nodes.length >= 10000 || node.shadowRoot) {
            incomplete = true;
            break;
        }
        nodes.push(node);
    }
    const count = (predicate: (element: Element) => boolean) => (incomplete ? 10001 : nodes.filter(predicate).length);
    const visibility = new Map<Element, boolean | undefined>();
    let roleBudget = 10000;
    function roleVisible(element: Element): boolean | undefined {
        if (visibility.has(element)) return visibility.get(element);
        if (--roleBudget < 0) return undefined;
        const style = getComputedStyle(element);
        if (style.display === "contents") return undefined;
        if (!element.checkVisibility() || style.visibility !== "visible") return false;
        let depth = 0;
        for (let node: Element | null = element; node; node = node.parentElement) {
            if (++depth > 128 || --roleBudget < 0) return undefined;
            if (node.getAttribute("aria-hidden")?.toLowerCase() === "true") return false;
        }
        visibility.set(element, true);
        return true;
    }
    let roleIncomplete = incomplete;
    const roleMatches = nodes.filter((node) => {
        const current = elementRole(node);
        if (current === "none" || current === "presentation") roleIncomplete = true;
        if (!role || current !== role) return false;
        const visible = roleVisible(node);
        if (visible === undefined) roleIncomplete = true;
        return visible === true;
    }).length;
    const result: RecordingCandidate[] = [];
    if (value && value.length <= 80 && /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(value))
        result.push({
            locator: { by: "veriqId", value },
            matches: count((node) => node.getAttribute("veriq-id") === value),
        });
    if (role && roles.has(role))
        result.push({
            locator: { by: "role", role: role as Extract<RecordingCandidate["locator"], { by: "role" }>["role"] },
            matches: roleIncomplete ? 10001 : roleMatches,
        });

    // Structural location keeps only HTML tags and same-type sibling indices, never concatenating page attributes such
    // as id, name, or value that might echo credentials.
    const parts: { tag: string; index: number }[] = [];
    let structureBudget = 10000;
    for (let node: Element | null = target; node; node = node.parentElement) {
        if (--structureBudget < 0 || parts.length >= 128) break;
        if (node.namespaceURI !== "http://www.w3.org/1999/xhtml" || !/^[a-z][a-z0-9-]*$/.test(node.localName)) break;
        let index = 1;
        for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
            if (--structureBudget < 0) break;
            if (sibling.localName === node.localName && sibling.namespaceURI === node.namespaceURI) index++;
        }
        if (structureBudget < 0) break;
        parts.unshift({ tag: node.localName, index });
    }
    if (parts[0]?.tag === "html") {
        const css = parts.map(({ tag, index }) => `${tag}:nth-of-type(${index})`).join(" > ");
        const xpath = `/${parts.map(({ tag, index }) => `${tag}[${index}]`).join("/")}`;
        if (css.length <= 4096)
            result.push({
                locator: { by: "css", value: css },
                matches: incomplete ? 10001 : document.querySelectorAll(css).length,
            });
        if (xpath.length <= 4096)
            result.push({
                locator: { by: "xpath", value: xpath },
                matches: document.evaluate(xpath, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE)
                    .snapshotLength,
            });
    }
    if (!allowMetadata(target)) return result;
    const cache = new Map<Node, string | undefined>();
    let textBudget = 10000;
    function text(node: Node, depth = 0): string | undefined {
        if (cache.has(node)) return cache.get(node);
        if (--textBudget < 0 || depth > 128) return undefined;
        if (node instanceof Element && node.matches("script,style,noscript,head,head *")) return "";
        if (node instanceof Element && (node.matches(unsafeText) || node.shadowRoot)) return undefined;
        let full = "";
        for (const child of node.childNodes) {
            if (--textBudget < 0) {
                cache.set(node, undefined);
                return undefined;
            }
            const part = child instanceof Text ? child.data : child instanceof Element ? text(child, depth + 1) : "";
            if (part === undefined || full.length + part.length > 4096) {
                cache.set(node, undefined);
                return undefined;
            }
            full += part;
        }
        cache.set(node, full);
        return full;
    }
    function labels(node: Element): (string | undefined)[] {
        const rawReferences = node.getAttribute("aria-labelledby") ?? "";
        if (rawReferences.length > 4096) return [undefined];
        const references = rawReferences.split(/\s+/).filter(Boolean);
        if (references.length > 256) return [undefined];
        const referenced =
            node.ariaLabelledByElements ??
            references.map((id) => document.getElementById(id)).filter((entry): entry is HTMLElement => entry !== null);
        if (referenced.length > 256) return [undefined];
        if (referenced.length) return referenced.map((entry) => text(entry));
        const aria = node.getAttribute("aria-label");
        if (aria && aria.length > 4096) return [undefined];
        if (aria?.trim()) return [aria];
        if (node instanceof HTMLInputElement && node.type === "hidden") return [];
        if (
            node instanceof HTMLInputElement ||
            node instanceof HTMLTextAreaElement ||
            node instanceof HTMLSelectElement ||
            node instanceof HTMLButtonElement ||
            node instanceof HTMLMeterElement ||
            node instanceof HTMLOutputElement ||
            node instanceof HTMLProgressElement
        )
            return node.labels && node.labels.length > 256
                ? [undefined]
                : Array.from(node.labels ?? []).map((entry) => text(entry));
        return [];
    }
    function addText(by: "text" | "label" | "placeholder", raw: string | undefined) {
        if (!raw || raw.length > 4096 || raw.includes("{{") || !normalize(raw)) return;
        const value = by === "placeholder" ? raw : normalize(raw);
        let uncertain = incomplete;
        let matches = 0;
        for (const node of nodes) {
            if (by === "placeholder") {
                if (node.getAttribute("placeholder") === value) matches++;
            } else if (by === "label") {
                const entries = labels(node);
                if (entries.some((entry) => entry === undefined)) uncertain = true;
                if (entries.some((entry) => entry !== undefined && normalize(entry) === value)) matches++;
            } else {
                const full = text(node);
                if (full === undefined) {
                    uncertain = true;
                    continue;
                }
                if (normalize(full) !== value) continue;
                if (
                    !Array.from(node.children).some((child) => {
                        const childText = text(child);
                        return childText !== undefined && normalize(childText) === value;
                    })
                )
                    matches++;
            }
        }
        result.push({ locator: { by, value, exact: true }, matches: uncertain ? 10001 : matches });
    }
    if (!target.matches("input,textarea,select,output,[contenteditable]:not([contenteditable=false i])")) {
        const targetText = text(target);
        if (
            targetText !== undefined &&
            !Array.from(target.children).some((child) => {
                const childText = text(child);
                return childText !== undefined && normalize(childText) === normalize(targetText);
            })
        )
            addText("text", targetText);
    }
    const label = labels(target).find((entry) => entry !== undefined && normalize(entry));
    addText("label", label);
    if (target.matches("input,textarea")) addText("placeholder", target.getAttribute("placeholder") ?? undefined);
    return result;
}
