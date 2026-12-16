import { Button } from "./Button";
import { tx } from "../i18n/locale";

export function FilterDialogButton({ onClick }: { onClick: () => void }) {
    return (
        <Button
            size="regular"
            tone="secondary"
            aria-haspopup="dialog"
            className="vq-table-filter-button"
            onClick={onClick}
        >
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
                <path d="M2 4.5h12M4.5 8h7M6.5 11.5h3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
            {tx("Filter")}
        </Button>
    );
}
