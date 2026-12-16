import { useCallback, type ReactNode } from "react";
import { SheetDismissalProvider } from "../components/sheet-interaction";
import { BrowserOperationAudit } from "../features/audit/BrowserOperationAudit";
import { useUiAudit } from "../features/audit/audit-context";

function SheetAudit({ children }: { children: ReactNode }) {
    const record = useUiAudit();
    const onDismiss = useCallback(() => record("dismissSheet"), [record]);
    return <SheetDismissalProvider value={onDismiss}>{children}</SheetDismissalProvider>;
}

export function ConsoleAudit({ accountId, children }: { accountId: string | undefined; children: ReactNode }) {
    return (
        <BrowserOperationAudit accountId={accountId}>
            <SheetAudit>{children}</SheetAudit>
        </BrowserOperationAudit>
    );
}
