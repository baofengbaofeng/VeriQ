import { ApiError } from "../transport/api";
import { tx, useAppLocale } from "../i18n/locale";
import { Button } from "./Button";

/**
 * A retry can remove its trigger. Keep keyboard navigation inside the same table.
 */
export function retryTable(trigger: HTMLElement, retry: () => unknown) {
    const table = trigger.closest(".vq-data-table");
    const target =
        table?.querySelector<HTMLInputElement>('input[type="search"]:enabled') ??
        table?.querySelector<HTMLButtonElement>('.vq-data-table-controls button[aria-haspopup="menu"]:enabled');
    target?.focus();
    void retry();
}

/**
 * An alert and an optional retry button when a query fails, preventing a blank page from swallowing ApiError
 * information. Without retry, only the error text is shown.
 * retry is bound to refetch by the caller; this component does not touch the adapter directly.
 */
export function ErrorState({ error, retry }: { error: Error; retry?: () => void }) {
    useAppLocale();
    return (
        <div role="alert" className="vq-query-error">
            <span>{requestErrorMessage(error)}</span>
            {retry && (
                <Button tone="secondary" onClick={(event) => retryTable(event.currentTarget, retry)}>
                    {tx("重试 / Retry")}
                </Button>
            )}
        </div>
    );
}

/**
 * * An alert for queries and the operation result share the same safe error summary, so the server error code and
 * request identifier can still be cross-checked after the dialog migration.
 */
export function requestErrorMessage(error: unknown) {
    if (error instanceof ApiError) {
        const message = tx(error.message);
        if (error.code === error.message && message !== error.code) {
            return error.requestId ? message + " · " + error.requestId : message;
        }
        return tx("{{value0}} · {{value1}} · Request {{value2}}", {
            value0: error.code,
            value1: message,
            value2: error.requestId,
        });
    }
    return error instanceof Error ? tx(error.message) : tx("Operation failed");
}
