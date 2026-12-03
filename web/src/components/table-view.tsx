/**
 * Unify the table's search scope, current page, and accessible pagination buttons, while keeping each business table
 * in control of its search fields and server-side query boundary.
 */
import { useState, type ReactNode } from "react";
import { Button } from "./Button";
import { Select, SelectItem } from "./Select";
import { tx, useAppLocale } from "../i18n/locale";

type PaginationView = { page: number; pageCount: number; setPage: (page: number) => void };

/**
 * The business page owns authorization scope, search conditions, and backend pagination requests; the shared table
 * shell handles only the visible rows of the current page and the interaction controls, and never infers the full set.
 */
export type TableDataView<Row> = PaginationView & {
    rows: readonly Row[];
    search: string;
    setSearch: (value: string) => void;
    pageSize: number;
    setPageSize: (value: number) => void;
    filteredCount?: number;
};

/**
 * The caller declares downloadable display values per column; the table shell never takes values from the record
 * object, hidden cells, or business action entries.
 */
export type TableExportColumn<Row> = {
    label: string;
    value: (row: Row) => string | number | boolean | null | undefined;
};

const standardPageSizes = [5, 10, 20, 25, 50, 100];

/**
 * A leading formula marker, tab, or carriage-return/newline in text is interpreted specially by spreadsheets; export
 * preserves the original value and uses a text prefix to block formula execution.
 * Numbers and booleans are supplied by the controlled columns, and negative numbers are kept as numbers. All fields
 * are escaped uniformly so commas, quotes, and line breaks cannot split a cell.
 */
function csvCell(value: ReturnType<TableExportColumn<never>["value"]>) {
    const text = String(value ?? "");
    const formula = typeof value === "string" && /^\s*[=+@＝＋＠－-]|^[\t\r\n]/u.test(value);
    return `"${formula ? "'" : ""}${text.replaceAll('"', '""')}"`;
}

/**
 * Generate a UTF-8 encoded file readable by spreadsheet applications, in current-page order. The browser handles the
 * download; local paths and file system permissions remain with the host.
 */
function downloadTablePage<Row>(label: string, rows: readonly Row[], columns: readonly TableExportColumn<Row>[]) {
    const lines = [
        columns.map((column) => csvCell(column.label)).join(","),
        ...rows.map((row) => columns.map((column) => csvCell(column.value(row))).join(",")),
    ];
    const url = URL.createObjectURL(
        new Blob(["\uFEFF", lines.join("\r\n"), "\r\n"], { type: "text/csv;charset=utf-8" }),
    );
    const link = document.createElement("a");
    const filename =
        label
            .replace(/[^\p{L}\p{N}-]+/gu, "-")
            .replace(/^-+|-+$/gu, "")
            .slice(0, 72) || "table";
    link.href = url;
    link.download = `${filename}.csv`;
    link.click();
    // The host starts the download asynchronously; release the file URL after the click event returns, while also
    // avoiding an unreleased object left behind by every export.
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

/**
 * Data tables across the site use a unified toolbar, native table, and footer. The layout does not define business
 * columns, nor does it decide for the caller which query scope needs pagination.
 * A filter menu and reset entry can be placed between search and download; other tables keep the original toolbar and
 * existing standalone filter row.
 */
export function DataTable<Row>({
    label,
    view,
    searchLabel,
    searchMaxLength = 254,
    exportColumns,
    exportAllowed = true,
    pageSizes = standardPageSizes,
    pageSizeLabel,
    paginationLabel,
    allowPageJump = true,
    actions,
    filters,
    beforeDownload,
    children,
    busy = false,
}: {
    label: string;
    view: TableDataView<Row>;
    searchLabel?: string;
    searchMaxLength?: number;
    exportColumns?: readonly TableExportColumn<Row>[];
    exportAllowed?: boolean;
    pageSizes?: readonly number[];
    pageSizeLabel?: string;
    paginationLabel?: string;
    allowPageJump?: boolean;
    actions?: ReactNode;
    filters?: ReactNode;
    beforeDownload?: ReactNode;
    children: ReactNode;
    busy?: boolean;
}) {
    const { language } = useAppLocale();
    const sizes = [...new Set([...pageSizes, view.pageSize])].sort((a, b) => a - b);
    const format = new Intl.NumberFormat(language);
    const start = view.rows.length ? (view.page - 1) * view.pageSize + 1 : 0;
    const end = start ? start + view.rows.length - 1 : 0;
    // The match total is returned together with the current page by the trusted data source; even when the current
    // request is out of range, the true total is preserved, and the frontend must not guess the set size from the
    // current row count.
    const count = view.filteredCount;
    const summary = {
        first: format.format(start),
        last: format.format(end),
        count: count === undefined ? undefined : format.format(count),
    };
    const search = searchLabel && (
        <TableSearch label={searchLabel} value={view.search} onChange={view.setSearch} maxLength={searchMaxLength} />
    );
    const size = (
        <div className="vq-data-table-size">
            <span>{tx("Table show entries prefix")}</span>
            <Select
                value={String(view.pageSize)}
                onValueChange={(value) => view.setPageSize(Number(value))}
                aria-label={pageSizeLabel ?? tx("Rows per page")}
                appearance="default-dropdown"
                size="compact"
                disabled={busy}
                escapeClosesSelectOnly
            >
                {sizes.map((size) => (
                    <SelectItem key={size} value={String(size)}>
                        {size}
                    </SelectItem>
                ))}
            </Select>
            <span>{tx("Table show entries suffix")}</span>
        </div>
    );
    return (
        <div className="vq-data-table">
            <div className="vq-data-table-toolbar">
                {size}
                <div className="vq-data-table-controls">
                    {search}
                    {beforeDownload}
                    {exportColumns && (
                        <Button
                            className="vq-data-table-download"
                            tone="secondary"
                            disabled={!exportAllowed || busy || view.rows.length === 0 || exportColumns.length === 0}
                            title={tx("Download current page as CSV")}
                            onClick={() => downloadTablePage(label, view.rows, exportColumns)}
                        >
                            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
                                <path
                                    d="M8 2v8m-3-3 3 3 3-3M3 10v3h10v-3"
                                    stroke="currentColor"
                                    strokeWidth="1.5"
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                />
                            </svg>
                            {tx("Download table")}
                        </Button>
                    )}
                    {actions}
                </div>
            </div>
            {filters && <div className="vq-data-table-filters">{filters}</div>}
            {children}
            <div className="vq-data-table-footer">
                <span className="vq-data-table-count" aria-live="polite">
                    {tx(
                        count === undefined ? "Showing {{first}} to {{last}}" : "Table showing filtered entries",
                        summary,
                    )}
                </span>
                <TablePagination
                    view={view}
                    label={paginationLabel ?? label}
                    busy={busy}
                    allowPageJump={allowPageJump}
                />
            </div>
        </div>
    );
}

/**
 * The search field uses the caller-provided field description as its accessible name and reuses the console search
 * icon and input styling, so multi-table pages can distinguish their search fields.
 */
export function TableSearch({
    label,
    value,
    onChange,
    maxLength,
}: {
    label: string;
    value: string;
    onChange: (value: string) => void;
    maxLength?: number;
}) {
    return (
        <div className="vq-user-search">
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
                <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.5" />
                <path d="m10.5 10.5 3 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
            <input
                type="search"
                aria-label={label}
                placeholder={label}
                value={value}
                maxLength={maxLength}
                onChange={(event) => onChange(event.currentTarget.value)}
            />
        </div>
    );
}

/**
 * Pagination buttons are generated from the real total page count returned by the backend and show a specific-page
 * input as needed, without requiring a walk or cache of all previous pages first.
 */
export function TablePagination({
    view: { page, pageCount, setPage },
    label,
    busy = false,
    allowPageJump = true,
}: {
    view: PaginationView;
    label: string;
    busy?: boolean;
    allowPageJump?: boolean;
}) {
    useAppLocale();
    const [jump, setJump] = useState("");
    const first = Math.max(1, Math.min(page - 2, pageCount - 4));
    const pages = Array.from({ length: Math.min(pageCount, first + 4) - first + 1 }, (_, index) => first + index);
    return (
        <nav className="vq-pagination" aria-label={label}>
            <button type="button" disabled={busy || page <= 1} onClick={() => setPage(page - 1)}>
                {tx("Previous")}
            </button>
            {pages.map((number) => (
                <button
                    key={number}
                    type="button"
                    className="vq-page"
                    aria-current={number === page ? "page" : undefined}
                    disabled={busy}
                    onClick={() => setPage(number)}
                >
                    {number}
                </button>
            ))}
            <button type="button" disabled={busy || page >= pageCount} onClick={() => setPage(page + 1)}>
                {tx("Next")}
            </button>
            {allowPageJump && pageCount > 5 && (
                <input
                    type="number"
                    min={1}
                    max={pageCount}
                    step={1}
                    aria-label={tx("Go to page")}
                    value={jump}
                    disabled={busy}
                    onChange={(event) => setJump(event.target.value)}
                    onKeyDown={(event) => {
                        if (event.key !== "Enter") return;
                        event.preventDefault();
                        const target = Number(jump);
                        if (Number.isSafeInteger(target) && target >= 1 && target <= pageCount) {
                            setPage(target);
                            setJump("");
                        }
                    }}
                />
            )}
        </nav>
    );
}
