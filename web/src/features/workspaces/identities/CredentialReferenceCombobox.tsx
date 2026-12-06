import { useId } from "react";
import { Field } from "../../../components";
import { PagedSearchCombobox } from "../../../components/PagedSearchCombobox";
import { tx, useAppLocale } from "../../../i18n/locale";
import type { CredentialSummary, IdentityAdapter } from "./identity-adapter";

const referenceKey = (row: CredentialSummary) => row.secretRef;

/**
 * Rotation searches distinct references on the server and retains the selected key outside the loaded batches.
 */
export function CredentialReferenceCombobox({
    adapter,
    workspaceId,
    scope,
    value,
    disabled,
    onChange,
}: {
    adapter: Pick<IdentityAdapter, "credentials">;
    workspaceId: string;
    scope: AbortSignal;
    value: string;
    disabled: boolean;
    onChange: (reference: string) => void;
}) {
    const id = useId();
    useAppLocale();
    const selectLabel = tx("Select an existing reference");
    return (
        <Field
            htmlFor={id}
            label={tx("引用 Key / Secret ref")}
            hint={tx("Existing credential reference hint")}
            required
        >
            <PagedSearchCombobox
                id={id}
                queryKey={["workspace", workspaceId, "credential-refs"]}
                signal={scope}
                read={(params, signal) => adapter.credentials({ ...params, distinctRef: true }, signal)}
                readSelected={async (secretRef, signal) => {
                    const result = await adapter.credentials({ secretRef, distinctRef: true, size: 1 }, signal);
                    return result.items[0];
                }}
                rowId={referenceKey}
                rowLabel={referenceKey}
                value={value}
                onChange={onChange}
                fallbackLabel={value || selectLabel}
                emptyLabel={(term) =>
                    tx(term ? "No matching credential references." : "No existing credential references.")
                }
                placeholder={tx("Search credential references")}
                toggleLabel={selectLabel}
                loadingLabel={tx("Loading credential references…")}
                enabled={!disabled}
                disabled={disabled}
                required
                portal
            />
        </Field>
    );
}
