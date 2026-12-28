/**
 * Organizes the model reply's Markdown text structure, keeping only links the user can actively open and preventing
 * message rendering from requesting remote resources on the user's behalf.
 * Completed messages reuse parsed results via memo, avoiding re-interpreting historical content on every streaming
 * update.
 */
import { createElement, memo, type ReactNode } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { Tooltip } from "../../../components/Tooltip";
import { tx, useAppLocale } from "../../../i18n/locale";

// Conversations may display common document formatting; elements and attributes are kept within the allowed set, and
// images, media, and inline styles have no entry for loading resources on their own.
const TEXT_TAGS = [
    "a",
    "blockquote",
    "br",
    "code",
    "del",
    "em",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "hr",
    "li",
    "ol",
    "p",
    "pre",
    "span",
    "strong",
    "table",
    "tbody",
    "td",
    "th",
    "thead",
    "tr",
    "ul",
];

// Allow web, email, and relative links; the regex permits only relative addresses without a protocol prefix and
// rejects other custom protocols that contain a colon.
const LINK_URI = /^(?:(?:https?|mailto):|[^a-z]|[a-z0-9+.-]+(?:[^a-z0-9+.:-]|$))/i;

// Render only the sanitized document. Tables keep the authored columns and order, including inline links.
function renderNode(node: Node, index: number, tableNumbers: ReadonlyMap<HTMLTableElement, number>): ReactNode {
    if (node.nodeType === Node.TEXT_NODE) {
        if (!node.textContent?.trim() && node.parentElement?.matches("table, thead, tbody, tr")) return null;
        return node.textContent;
    }
    if (!(node instanceof HTMLElement)) return null;
    const tag = node.localName;
    const props = {
        key: index,
        href: tag === "a" ? (node.getAttribute("href") ?? undefined) : undefined,
        start: tag === "ol" ? (node.getAttribute("start") ?? undefined) : undefined,
        align: tag === "th" || tag === "td" ? (node.getAttribute("align") ?? undefined) : undefined,
    };
    const children = Array.from(node.childNodes, (child, i) => renderNode(child, i, tableNumbers));
    if (node instanceof HTMLTableElement) {
        return (
            <div key={index} className="vq-agent-md-table">
                <table aria-label={tx("Message table {{number}}", { number: tableNumbers.get(node) })}>
                    {children}
                </table>
            </div>
        );
    }
    const element = createElement(tag, props, ...children);
    // Only links that retained their destination after sanitization can expose a text hint.
    const title = props.href !== undefined && node.getAttribute("title")?.trim();
    if (!title) return element;
    return (
        <Tooltip key={index} content={title} disableHoverableContent>
            {element}
        </Tooltip>
    );
}

export const Markdown = memo(function Markdown({ children }: { children: string }) {
    useAppLocale();
    const fragment = DOMPurify.sanitize(marked.parse(children, { async: false }) as string, {
        ALLOWED_TAGS: TEXT_TAGS,
        ALLOWED_ATTR: ["href", "title", "align", "start"],
        ALLOW_ARIA_ATTR: false,
        ALLOW_DATA_ATTR: false,
        ALLOWED_URI_REGEXP: LINK_URI,
        RETURN_DOM_FRAGMENT: true,
    });
    const tableNumbers = new Map(Array.from(fragment.querySelectorAll("table"), (table, index) => [table, index + 1]));
    return (
        <div className="vq-agent-md">
            {Array.from(fragment.childNodes, (node, index) => renderNode(node, index, tableNumbers))}
        </div>
    );
});
