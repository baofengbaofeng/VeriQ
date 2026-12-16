import type { HTMLAttributes, ReactNode, TdHTMLAttributes, ThHTMLAttributes } from "react";
import { Link, type LinkProps } from "react-router-dom";
import { tx, useAppLocale } from "../i18n/locale";
import "./table-actions.css";

function withClass(base: string, className?: string) {
    return className ? `${base} ${className}` : base;
}

/**
 * Preserve the column association and accessible name without displaying header text.
 */
export function TableActionHeader({ className, ...props }: Omit<ThHTMLAttributes<HTMLTableCellElement>, "children">) {
    useAppLocale();
    return (
        <th
            scope="col"
            aria-label={tx("Actions")}
            {...props}
            className={withClass("vq-table-action-column", className)}
        />
    );
}

export function TableActionCell({ className, ...props }: TdHTMLAttributes<HTMLTableCellElement>) {
    return <td {...props} className={withClass("vq-table-action-column", className)} />;
}

/**
 * Keep row actions on one line. The feature supplies their order and permission checks.
 */
export function RowActions({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
    return <div {...props} className={withClass("vq-table-row-actions", className)} />;
}

/**
 * Reserve the position of a row-specific icon without adding a focusable or actionable control.
 */
export function RowActionSlot({ children, reserve = true }: { children: ReactNode; reserve?: boolean }) {
    return (
        children ||
        (reserve ? <span aria-hidden="true" className="vq-btn vq-icon-button vq-table-action-slot" /> : null)
    );
}

/**
 * An icon-only route link has the same interaction area as a row button and keeps native link semantics.
 */
export function IconLink({ className, ...props }: LinkProps & { "aria-label": string }) {
    return <Link {...props} className={withClass("vq-icon-button vq-icon-link", className)} />;
}
