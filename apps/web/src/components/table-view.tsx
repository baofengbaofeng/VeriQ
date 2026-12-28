/**
 * Unify the table's search scope, current page, and accessible pagination buttons, while keeping each business table
 * in control of its search fields and server-side query boundary.
 */
import {
    Children,
    cloneElement,
    createContext,
    createElement,
    forwardRef,
    Fragment,
    isValidElement,
    useContext,
    useLayoutEffect,
    useRef,
    useState,
    type HTMLAttributes,
    type ReactElement,
    type ReactNode,
    type TableHTMLAttributes,
    type TdHTMLAttributes,
} from "react";
import { UuidText, compactUuidText } from "@veriq/ui";
import { useDisplayTimeZone, useTableTimestamp } from "../i18n/display-time-zone";
import type { TableExportColumns } from "./table-export";
import { defaultSearchLength, limitSearchText, type TableExportSource } from "../lib/page-query";
import { SortMenu, type TableSort } from "./table-sort";
import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, X, type LucideIcon } from "lucide-react";
import { Button, ButtonPath, IconButton } from "./Button";
import { TableResetButton } from "./TableFilters";
import { Select, SelectItem } from "./Select";
import { Spinner } from "./Spinner";
import { tx, useAppLocale } from "../i18n/locale";

export type { TableExportColumn } from "./table-export";

type PaginationView = { page: number; pageCount: number; setPage: (page: number) => void };

/**
 * The caller owns authorization, search and paging. Only the caller can supply the total match count.
 */
export type TableDataView<Row> = PaginationView & {
    unpaged?: boolean;
    readFailed?: boolean;
    rows: readonly Row[];
    exportSource?: TableExportSource<Row> | undefined;
    /**
     * A host-owned save replaces the browser download and shares its cancellation and error state.
     */
    saveWorkbook?: ((signal: AbortSignal) => Promise<void>) | undefined;
    search: string;
    setSearch: (value: string) => void;
    pageSize: number;
    setPageSize: (value: number) => void;
    filteredCount?: number;
    sort?: TableSort | undefined;
};

/**
 * Recognize identifier columns in user-defined dataset schemas.
 */
export function isIdentifierField(field?: string) {
    return !!field && (/(?:^|[_ -])(?:id|uuid)$/i.test(field) || /(?:Id|ID|Uuid|UUID)$/.test(field));
}

const standardPageSizes = [5, 10, 20, 25, 50, 100];
const NumberedTable = createContext(false);

function withTableRows(
    children: ReactNode,
    renderRow: (row: ReactElement<{ children?: ReactNode }>) => ReactNode,
): ReactNode {
    return Children.map(children, (child) => {
        if (!isValidElement<{ children?: ReactNode }>(child)) return child;
        if (child.type === Fragment) return cloneElement(child, {}, withTableRows(child.props.children, renderRow));
        return child.type === "tr" ? renderRow(child) : child;
    });
}

function tableRows(children: ReactNode, numbered: boolean) {
    let rowNumber = 0;
    return withTableRows(children, (row) => {
        const cells = Children.toArray(row.props.children);
        const cell = cells[0];
        // Keep an empty/loading row as one full-width cell, without consuming a row number.
        if (cells.length === 1 && isValidElement<{ colSpan?: number }>(cell) && cell.props.colSpan !== undefined) {
            return numbered ? cloneElement(row, {}, cloneElement(cell, { colSpan: cell.props.colSpan + 1 })) : row;
        }
        const content = Children.map(row.props.children, (cell) => {
            if (
                !isValidElement<{ children?: ReactNode; "data-vq-number"?: boolean }>(cell) ||
                (cell.type !== "td" && cell.type !== "th")
            )
                return cell;
            const value = cell.props.children;
            if (typeof value === "number") return cloneElement(cell, { "data-vq-number": true });
            // Free-form text such as a system log can mention a UUID verbatim.
            if (typeof value !== "string" || value.length !== 36 || compactUuidText(value) === value) return cell;
            return cloneElement(cell, {}, <UuidText>{value}</UuidText>);
        });
        return numbered
            ? cloneElement(row, {}, <td className="vq-table-row-number">{++rowNumber}</td>, content)
            : cloneElement(row, {}, content);
    });
}

/**
 * Add numbering only at the native table boundaries, so feature-owned rows and cell content remain intact.
 */
export function Table({
    className,
    appearance,
    numberRows = true,
    children,
    ...props
}: TableHTMLAttributes<HTMLTableElement> & { appearance?: "standard"; numberRows?: boolean }) {
    useAppLocale();
    const table = useRef<HTMLTableElement>(null);
    useLayoutEffect(() => {
        if (!numberRows) return;
        const element = table.current;
        const header = element?.tHead?.querySelector<HTMLTableCellElement>(".vq-table-row-number");
        if (!element || !header) return;
        // Automatic table layout may distribute extra width to the row number column.
        const measure = () => {
            const width = header.getBoundingClientRect().width;
            if (width) element.style.setProperty("--vq-table-row-number-offset", `${width}px`);
        };
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(header, { box: "border-box" });
        return () => observer.disconnect();
    }, [numberRows]);

    useLayoutEffect(() => {
        const element = table.current;
        if (!element) return;
        const align = () => {
            const header = element.tHead?.rows;
            if (!header || header.length !== 1) return;
            const columns = new Map<number, "start" | "center">();
            const rows = Array.from(element.rows);
            for (const row of rows) {
                for (const cell of row.cells) {
                    const index = cell.cellIndex;
                    if (cell.colSpan !== 1 || cell.classList.contains("vq-table-action-column")) continue;
                    // Keep the header and all rows aligned. Known group columns stay left even on sparse pages.
                    if (columns.get(index) === "start") continue;
                    const badges = Array.from(cell.querySelectorAll(".vq-state, [data-slot=badge]")).filter(
                        (badge) => badge.closest("table") === element,
                    );
                    if (cell.classList.contains("vq-table-start") || badges.length > 1) {
                        columns.set(index, "start");
                    } else if (
                        badges.length ||
                        cell.matches(".vq-table-center,[data-vq-number],[data-column-id=status]")
                    ) {
                        columns.set(index, "center");
                    }
                }
            }
            for (const row of rows) {
                for (const cell of row.cells) {
                    const alignment = cell.colSpan === 1 ? columns.get(cell.cellIndex) : undefined;
                    cell.toggleAttribute("data-vq-center", alignment === "center");
                    cell.toggleAttribute("data-vq-start", alignment === "start");
                }
            }
        };
        align();
        // Nested row components can change independently of the table shell.
        const observer = new MutationObserver(align);
        observer.observe(element, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ["class", "data-slot", "data-vq-number", "data-column-id"],
        });
        return () => observer.disconnect();
    }, []);
    const classes = appearance === "standard" ? ["vq-user-table", className].filter(Boolean).join(" ") : className;
    const sections = Children.map(children, (section) => {
        if (!isValidElement<{ children?: ReactNode }>(section)) return section;
        if (section.type === "tbody") return cloneElement(section, {}, tableRows(section.props.children, numberRows));
        if (!numberRows) return section;
        if (section.type === "colgroup") {
            return cloneElement(section, {}, <col className="vq-table-row-number" />, section.props.children);
        }
        if (section.type !== "thead") return section;
        let rowCount = 0;
        withTableRows(section.props.children, (row) => {
            rowCount++;
            return row;
        });
        let first = true;
        return cloneElement(
            section,
            {},
            withTableRows(section.props.children, (row) => {
                if (!first) return row;
                first = false;
                return cloneElement(
                    row,
                    {},
                    <th
                        className="vq-table-row-number"
                        scope="col"
                        rowSpan={rowCount > 1 ? rowCount : undefined}
                        aria-label={tx("Line number")}
                    >
                        #
                    </th>,
                    row.props.children,
                );
            }),
        );
    });
    return (
        <NumberedTable.Provider value={numberRows}>
            <table
                {...props}
                ref={table}
                className={classes}
                data-vq-table=""
                data-vq-numbered={numberRows || undefined}
            >
                {sections}
            </table>
        </NumberedTable.Provider>
    );
}

/**
 * Tables with wide rows scroll within the viewport. Import previews can opt out of edge pinning.
 */
export const TableViewport = forwardRef<
    HTMLElement,
    HTMLAttributes<HTMLElement> & { as?: "div" | "section"; pinEdges?: boolean }
>(({ as = "div", pinEdges = true, className, ...props }, ref) =>
    createElement(as, {
        ...props,
        ref,
        className: className ? `table-scroll ${className}` : "table-scroll",
        "data-unpinned-columns": pinEdges ? undefined : true,
    }),
);
TableViewport.displayName = "TableViewport";

/**
 * Ordinary empty rows share one label. Keep explicit errors, retry controls and spinner nodes intact.
 */
export function TableStateCell({ className, children, ...props }: TdHTMLAttributes<HTMLTableCellElement>) {
    useAppLocale();
    const message = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        const label = message.current;
        const area = label?.closest("table")?.parentElement;
        if (!label || !area?.matches(".table-scroll")) return;
        // Size containment on the viewport itself collapses tables in intrinsically sized fieldsets.
        const observer = new ResizeObserver(([entry]) => {
            if (entry) label.style.maxInlineSize = entry.contentRect.width + "px";
        });
        observer.observe(area);
        return () => observer.disconnect();
    }, []);
    return (
        <td {...props} className={className ? `vq-table-empty ${className}` : "vq-table-empty"}>
            <div ref={message} className="vq-table-state-content">
                {isValidElement(children) ? children : tx("No data")}
            </div>
        </td>
    );
}

/**
 * Cancel unfinished exports when the query, display preferences or access scope changes.
 */
function TableDownload<Row>({
    label,
    view,
    columns,
    disabled,
    tone,
}: {
    label: string;
    view: TableDataView<Row>;
    columns: TableExportColumns<Row>;
    disabled: boolean;
    tone: "secondary" | "ghost";
}) {
    const timestamp = useTableTimestamp();
    const { exportSource, filteredCount } = view;
    const active = useRef<AbortController>();
    const [pending, setPending] = useState(false);
    const [error, setError] = useState("");
    useLayoutEffect(() => {
        return () => {
            active.current?.abort();
            active.current = undefined;
        };
    }, []);

    async function download() {
        if (!exportSource || !filteredCount || disabled || active.current) return;
        const controller = new AbortController();
        active.current = controller;
        setPending(true);
        setError("");
        try {
            // A denied or cancelled native save must never fall through to an unguarded Blob download.
            if (view.saveWorkbook) {
                await view.saveWorkbook(controller.signal);
                return;
            }
            const { tableWorkbook } = await import("./table-export");
            const file = await tableWorkbook(exportSource, columns, filteredCount, controller.signal);
            controller.signal.throwIfAborted();
            const name =
                label
                    .replace(/[^\p{L}\p{N}-]+/gu, "-")
                    .replace(/^-+|-+$/gu, "")
                    .slice(0, 72) || "table";
            const date = timestamp(new Date().toISOString()).replace(/[-:]/gu, "").replace(" ", "-");
            const link = document.createElement("a");
            link.download = `${name}-${date}.xlsx`;
            const url = URL.createObjectURL(file);
            link.href = url;
            try {
                link.click();
            } finally {
                window.setTimeout(() => URL.revokeObjectURL(url), 1000);
            }
        } catch (failure) {
            if (!controller.signal.aborted)
                setError(failure instanceof RangeError ? "Excel size limit" : "Table export failed");
        } finally {
            if (active.current === controller) {
                active.current = undefined;
                setPending(false);
            }
        }
    }
    return (
        <>
            <Button
                className="vq-data-table-download"
                tone={tone}
                disabled={
                    disabled ||
                    pending ||
                    !exportSource ||
                    !filteredCount ||
                    (typeof columns !== "function" && !columns.length)
                }
                aria-busy={pending || undefined}
                tooltip={pending ? tx("Preparing workbook") : tx("Download all matches as XLSX")}
                onClick={() => void download()}
            >
                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
                    <ButtonPath pending={pending} d="M8 2v8m-3-3 3 3 3-3M3 10v3h10v-3" />
                </svg>
                {tx("Download table")}
            </Button>
            {error && <span role="alert">{tx(error)}</span>}
        </>
    );
}

/**
 * Data tables across the site use a unified toolbar, native table, and footer. The layout does not define business
 * columns, nor does it decide for the caller which query scope needs pagination.
 * A filter menu and reset entry can be placed between search and download; other tables keep the original toolbar and
 * existing standalone filter row. Fixed detail tables omit the paginated view and use just the shared frame.
 */
export function DataTable<Row>({
    label,
    view,
    searchLabel,
    searchMaxLength = defaultSearchLength,
    compactControls = false,
    exportColumns,
    exportAllowed = true,
    actionTone = "secondary",
    pageSizes = standardPageSizes,
    pageSizeLabel,
    paginationLabel,
    actions,
    filters,
    beforeDownload,
    children,
    busy = false,
}: {
    label: string;
    view?: TableDataView<Row>;
    searchLabel?: string;
    searchMaxLength?: number;
    compactControls?: boolean;
    exportColumns?: TableExportColumns<Row>;
    exportAllowed?: boolean;
    actionTone?: "secondary" | "ghost";
    pageSizes?: readonly number[];
    pageSizeLabel?: string;
    paginationLabel?: string;
    actions?: ReactNode;
    filters?: ReactNode;
    beforeDownload?: ReactNode;
    children: ReactNode;
    busy?: boolean;
}) {
    const { language } = useAppLocale();
    const timeZone = useDisplayTimeZone();
    if (!view)
        return (
            <div className="vq-data-table">
                {actions && (
                    <div className="vq-data-table-toolbar">
                        <div className="vq-data-table-controls">{actions}</div>
                    </div>
                )}
                {children}
            </div>
        );

    const sizes = [...new Set([...pageSizes, view.pageSize])].sort((a, b) => a - b);
    const format = new Intl.NumberFormat(language);
    const start = view.rows.length ? (view.page - 1) * view.pageSize + 1 : 0;
    const end = start ? start + view.rows.length - 1 : 0;
    // Failed refreshes can retain old totals after the caller hides the rows. Reset only the footer so
    // retry still requests the original page. Successful out-of-range pages retain the server total.
    const unavailable = view.readFailed && !view.rows.length;
    const count = unavailable && view.filteredCount !== undefined ? 0 : view.filteredCount;
    const summary = {
        first: format.format(start),
        last: format.format(end),
        count: count === undefined ? undefined : format.format(count),
    };
    const range = tx(count === undefined ? "Showing {{first}} to {{last}}" : "Table showing filtered entries", summary);
    const visibleRange = start === end ? summary.first : `${summary.first}–${summary.last}`;
    const compactRange =
        count === undefined
            ? visibleRange
            : count > 9999
              ? tx("Table total entries", summary)
              : `${visibleRange} / ${summary.count}`;
    const search = searchLabel && (
        <TableSearch
            label={searchLabel}
            value={view.search}
            onChange={view.setSearch}
            maxLength={searchMaxLength}
            clearable={compactControls}
        />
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
                contentClassName="vq-data-table-size-menu"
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
        <div className="vq-data-table" data-compact-controls={compactControls || undefined}>
            <div className="vq-data-table-toolbar">
                {!view.unpaged && size}
                <div className="vq-data-table-controls">
                    {search}
                    {beforeDownload ??
                        (!compactControls && searchLabel && <TableResetButton onReset={() => view.setSearch("")} />)}
                    {view.sort && <SortMenu sort={view.sort} />}
                    {exportColumns && (
                        <TableDownload
                            key={JSON.stringify([
                                view.exportSource?.key,
                                exportAllowed,
                                language,
                                timeZone,
                                label,
                                count,
                            ])}
                            label={label}
                            view={view}
                            columns={exportColumns}
                            disabled={!exportAllowed || busy || !view.rows.length}
                            tone={actionTone}
                        />
                    )}
                    {actions}
                </div>
            </div>
            {filters && <div className="vq-data-table-filters">{filters}</div>}
            {children}
            {!view.unpaged && (
                <div className="vq-data-table-footer">
                    <span className="vq-data-table-count" aria-live="polite">
                        {compactControls ? (
                            <>
                                <span className="vq-visually-hidden">{range}</span>
                                <span aria-hidden="true">{compactRange}</span>
                            </>
                        ) : (
                            range
                        )}
                    </span>
                    <TablePagination
                        view={unavailable ? { page: 1, pageCount: 1, setPage: view.setPage } : view}
                        label={paginationLabel ?? label}
                        busy={busy}
                        compact={compactControls}
                        transparent={actionTone === "ghost"}
                    />
                </div>
            )}
        </div>
    );
}

/**
 * Keep the headers and controls visible while the current page is loading without rows.
 * The status label is announced by the spinner without rendering text in the cell.
 */
export function TableBody({
    columns,
    loading,
    loadingLabel,
    layout = "records",
    children,
}: {
    columns: number;
    layout?: "records" | "fields";
    loading?: boolean;
    loadingLabel?: string;
    children: ReactNode;
}) {
    useAppLocale();
    const numberRows = useContext(NumberedTable);
    if (loading) {
        return (
            <tbody>
                <tr>
                    <TableStateCell className="vq-table-spinner-cell" colSpan={columns + Number(numberRows)}>
                        <Spinner label={loadingLabel ?? tx("正在加载 / Loading…")} size="compact" />
                    </TableStateCell>
                </tr>
            </tbody>
        );
    }
    return <tbody>{layout === "fields" ? children : tableRows(children, numberRows)}</tbody>;
}

/**
 * The label names the search field independently of its decorative icon.
 */
export function TableSearch({
    label,
    icon,
    value,
    onChange,
    maxLength,
    clearable = false,
}: {
    label: string;
    icon?: ReactElement;
    value: string;
    onChange: (value: string) => void;
    maxLength?: number;
    clearable?: boolean;
}) {
    const input = useRef<HTMLInputElement>(null);
    return (
        <div className="vq-user-search">
            {icon ?? (
                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
                    <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.5" />
                    <path d="m10.5 10.5 3 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
            )}
            <input
                ref={input}
                type="search"
                aria-label={label}
                placeholder={label}
                value={value}
                maxLength={maxLength === undefined ? undefined : maxLength * 2}
                onChange={(event) => onChange(limitSearchText(event.currentTarget.value, maxLength))}
            />
            {clearable && value && (
                <IconButton
                    tone="ghost"
                    aria-label={tx("Clear search")}
                    tooltip={tx("Clear search")}
                    onClick={() => {
                        onChange("");
                        input.current?.focus();
                    }}
                >
                    <X size={14} aria-hidden="true" />
                </IconButton>
            )}
        </div>
    );
}

/**
 * Page buttons are generated from the real total page count and navigate directly to the selected server page.
 */
export function TablePagination({
    view: { page, pageCount, setPage },
    label,
    busy = false,
    transparent = false,
    compact = false,
}: {
    view: PaginationView;
    label: string;
    busy?: boolean;
    transparent?: boolean;
    compact?: boolean;
}) {
    useAppLocale();
    const radius = compact ? 1 : 2;
    const first = Math.max(1, Math.min(page - radius, pageCount - 2 * radius));
    const pages = Array.from({ length: Math.min(pageCount, 2 * radius + 1) }, (_, index) => first + index);
    function navigationButton(name: string, Icon: LucideIcon, target: number, disabled: boolean) {
        return compact ? (
            <IconButton
                tone="ghost"
                aria-label={name}
                tooltip={name}
                disabled={busy || disabled}
                onClick={() => setPage(target)}
            >
                <Icon size={16} aria-hidden="true" />
            </IconButton>
        ) : (
            <button type="button" disabled={busy || disabled} onClick={() => setPage(target)}>
                {name}
            </button>
        );
    }
    return (
        <nav className={transparent ? "vq-pagination vq-pagination-transparent" : "vq-pagination"} aria-label={label}>
            {navigationButton(tx("First page"), ChevronsLeft, 1, page <= 1)}
            {navigationButton(tx("Previous"), ChevronLeft, page - 1, page <= 1)}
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
            {navigationButton(tx("Next"), ChevronRight, page + 1, page >= pageCount)}
            {navigationButton(tx("Last page"), ChevronsRight, pageCount, page >= pageCount)}
        </nav>
    );
}
