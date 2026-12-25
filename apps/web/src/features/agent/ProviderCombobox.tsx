/**
 * Model providers are read in batches by server search conditions; when the current batch does not contain the
 * selected ID, the detail API fills in the name and model.
 */
import { PagedSearchCombobox } from "../../components/PagedSearchCombobox";
import { tx, useAppLocale } from "../../i18n/locale";
import type { AiAdapter } from "../ai/adapters";
import { AgentError } from "./feedback";

export function ProviderCombobox({
    id,
    scope,
    providers,
    signal,
    value,
    emptyLabel,
    disabled,
    onChange,
    "aria-describedby": describedBy,
}: {
    id: string;
    scope: readonly string[];
    providers: Pick<AiAdapter, "providers" | "provider">;
    signal: AbortSignal;
    value: string | null;
    emptyLabel: string;
    disabled: boolean;
    onChange: (value: string | null) => void;
    "aria-describedby"?: string;
}) {
    useAppLocale();
    return (
        <PagedSearchCombobox
            id={id}
            queryKey={[...scope, "providers"]}
            signal={signal}
            read={(params, request) => providers.providers(params, request)}
            readSelected={(selected, request) => providers.provider(selected, request)}
            rowId={(item) => item.id}
            singleLineOptions
            columnHeaders={[tx("Provider"), tx("Model")]}
            rowColumns={(item) => [item.name, item.model]}
            isOptionDisabled={(item) => !item.enabled}
            value={value ?? ""}
            fallbackLabel={value ? `${value} · ${tx("Selected provider is missing from this page")}` : emptyLabel}
            emptyOption={{ label: emptyLabel, when: "always" }}
            emptyLabel={tx("No conversations in this list.")}
            onChange={(selected) => onChange(selected || null)}
            renderError={(error, retry) => <AgentError error={error} retry={retry} />}
            placeholder={tx("Search model providers")}
            toggleLabel={tx("Select model provider")}
            loadingLabel={tx("Loading model providers…")}
            disabled={disabled}
            required
            eager
            aria-describedby={describedBy}
        />
    );
}
