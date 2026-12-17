/**
 * Organizes the model reply's Markdown text structure, keeping only links the user can actively open and preventing
 * message rendering from requesting remote resources on the user's behalf.
 * Completed messages reuse parsed results via memo, avoiding re-interpreting historical content on every streaming
 * update.
 */
import { createElement, memo, useMemo, type ReactNode } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { tx, useAppLocale } from "../../../i18n/locale";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../../components/table-view";
import { useTemporaryTable, TemporaryTableStatus } from "../../temporary-tables/temporary-table";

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

/**
 * Sanitized nodes transfer only text and attributes within the permitted scope; links in messages keep their
 * active-click path, and tables uniformly use the filterable UI.
 */
function renderNode(
    node: Node,
    index: number,
    tableNumbers: ReadonlyMap<HTMLTableElement, number> | undefined,
    exportAllowed: boolean,
): ReactNode {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent;
    if (!(node instanceof HTMLElement)) return null;
    if (tableNumbers && node instanceof HTMLTableElement) {
        return <MarkdownTable key={index} table={node} tableNumbers={tableNumbers} exportAllowed={exportAllowed} />;
    }

    const tag = node.localName;
    const props = {
        key: index,
        title: node.getAttribute("title") ?? undefined,
        href: tag === "a" ? (node.getAttribute("href") ?? undefined) : undefined,
        start: tag === "ol" ? (node.getAttribute("start") ?? undefined) : undefined,
        align: tag === "th" || tag === "td" ? (node.getAttribute("align") ?? undefined) : undefined,
    };
    const children = Array.from(node.childNodes, (child, position) =>
        renderNode(child, position, tableNumbers, exportAllowed),
    );
    return createElement(tag, props, ...children);
}

/**
 * Take display values from the message's native headers and cells, paginating in original record order. Old messages
 * without headers still keep all rows and their original content.
 */
const messageRowId = (row: { rowId: string }) => row.rowId;

function MarkdownTable({
    table,
    tableNumbers,
    exportAllowed,
}: {
    table: HTMLTableElement;
    tableNumbers: ReadonlyMap<HTMLTableElement, number>;
    exportAllowed: boolean;
}) {
    useAppLocale();
    const { headers, rows, width } = useMemo(() => {
        const headers = Array.from(table.tHead?.rows ?? []);
        const rows = Array.from(table.rows).filter((row) => row.parentElement !== table.tHead);
        const width = [...headers, ...rows].reduce((maximum, row) => Math.max(maximum, row.cells.length), 1);
        return { headers, rows, width };
    }, [table]);
    const snapshots = useMemo(
        () =>
            rows.map((row) => ({
                rowId: `row-${row.rowIndex}`,
                cells: Array.from(row.cells, (cell) => ({
                    id: `column-${cell.cellIndex}`,
                    text: cell.textContent ?? "",
                    html: cell.innerHTML,
                })),
            })),
        [rows],
    );
    const state = useTemporaryTable(snapshots, {
        kind: "MESSAGE_TABLE",
        sorting: { table: "messageRows", fields: { position: tx("Original order") } },
        rowId: messageRowId,
    });
    const view = state.view;
    const names = Array.from(
        { length: width },
        (_, position) =>
            headers.at(-1)?.cells[position]?.textContent?.trim() ||
            tx("Message column {{number}}", { number: position + 1 }),
    );
    const label = tx("Message table {{number}}", { number: tableNumbers.get(table) });

    return (
        <DataTable<(typeof snapshots)[number]>
            label={label}
            view={view}
            busy={state.busy}
            searchLabel={tx("Search message table {{number}}", { number: tableNumbers.get(table) })}
            exportAllowed={exportAllowed}
            actionTone="ghost"
            exportColumns={names.map((name, position) => ({
                label: name,
                value: (row) => row.cells[position]?.text,
            }))}
        >
            {state.error && <TemporaryTableStatus state={state} retryTone="ghost" />}
            <TableViewport>
                <Table aria-label={label}>
                    <thead>
                        {headers.length ? (
                            headers.map((row) => (
                                <tr key={row.rowIndex}>
                                    {Array.from(row.cells, (cell, index) =>
                                        renderNode(cell, index, tableNumbers, exportAllowed),
                                    )}
                                </tr>
                            ))
                        ) : (
                            <tr>
                                {names.map((name) => (
                                    <th key={name} scope="col">
                                        {name}
                                    </th>
                                ))}
                            </tr>
                        )}
                    </thead>
                    <TableBody columns={width} loading={state.busy && !state.error && !view.rows.length}>
                        {view.rows.length === 0 && (
                            <tr>
                                <TableStateCell colSpan={width}>
                                    {tx(rows.length ? "No matching rows." : "No message table rows.")}
                                </TableStateCell>
                            </tr>
                        )}
                        {view.rows.map((row) => (
                            <tr key={row.rowId}>
                                {row.cells.map((cell) => {
                                    const content = DOMPurify.sanitize(cell.html, {
                                        ALLOWED_TAGS: TEXT_TAGS,
                                        ALLOWED_ATTR: ["href", "title", "align", "start"],
                                        ALLOW_ARIA_ATTR: false,
                                        ALLOW_DATA_ATTR: false,
                                        ALLOWED_URI_REGEXP: LINK_URI,
                                        RETURN_DOM_FRAGMENT: true,
                                    });
                                    return (
                                        <td key={cell.id}>
                                            {Array.from(content.childNodes, (node, offset) =>
                                                renderNode(node, offset, tableNumbers, exportAllowed),
                                            )}
                                        </td>
                                    );
                                })}
                            </tr>
                        ))}
                    </TableBody>
                </Table>
            </TableViewport>
        </DataTable>
    );
}

/**
 * Final messages are first converted to a sanitized document fragment before rendering; original paragraph and
 * inline text order is preserved, and page changes do not re-parse the message.
 */
export const Markdown = memo(function Markdown({
    children,
    exportAllowed = true,
    staticTables = false,
}: {
    children: string;
    exportAllowed?: boolean;
    staticTables?: boolean;
}) {
    const fragment = DOMPurify.sanitize(marked.parse(children, { async: false }) as string, {
        ALLOWED_TAGS: TEXT_TAGS,
        ALLOWED_ATTR: ["href", "title", "align", "start"],
        ALLOW_ARIA_ATTR: false,
        ALLOW_DATA_ATTR: false,
        ALLOWED_URI_REGEXP: LINK_URI,
        RETURN_DOM_FRAGMENT: true,
    });
    const tableNumbers = staticTables
        ? undefined
        : new Map(Array.from(fragment.querySelectorAll("table"), (table, index) => [table, index + 1]));
    return (
        <div className="vq-agent-md">
            {Array.from(fragment.childNodes, (node, index) => renderNode(node, index, tableNumbers, exportAllowed))}
        </div>
    );
});
