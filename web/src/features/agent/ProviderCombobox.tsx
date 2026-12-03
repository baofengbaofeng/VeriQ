/**
 * Model providers are read in batches by server search conditions; when the current batch does not contain the
 * selected ID, the detail API fills in the name and model.
 */
import { useEffect, useState } from "react";
import { useQueries } from "@tanstack/react-query";
import { useSelectedOptions } from "../../components/collection-page";
import { tx } from "../../i18n/locale";
import type { AiAdapter } from "../ai/adapters";
import { AgentCombobox } from "./sessions/AgentCombobox";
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
    const [search, setSearch] = useState("");
    const [query, setQuery] = useState({ search: "", pages: 1 });
    const searching = search.trim() !== query.search;
    useEffect(() => {
        if (!searching) return;
        const timer = setTimeout(() => setQuery({ search: search.trim(), pages: 1 }), 250);
        return () => clearTimeout(timer);
    }, [search, searching]);
    const batches = useQueries({
        queries: Array.from({ length: query.pages }, (_, index) => {
            const params = { page: index + 1, size: 100, q: query.search || undefined };
            return {
                queryKey: [...scope, "providers", params],
                queryFn: ({ signal: request }: { signal: AbortSignal }) =>
                    providers.providers(params, AbortSignal.any([signal, request])),
            };
        }),
    });
    const rows = [
        ...new Map(batches.flatMap((batch) => batch.data?.items ?? []).map((item) => [item.id, item])).values(),
    ];
    const available = useSelectedOptions(
        [...scope, "provider-details"],
        [value ?? ""],
        rows,
        (item) => item.id,
        (id, request) => providers.provider(id, AbortSignal.any([signal, request])),
    );
    const selected = available.find((item) => item.id === value);
    const label = value
        ? selected
            ? `${selected.name} · ${selected.model}`
            : `${value} · ${tx("Selected provider is missing from this page")}`
        : emptyLabel;
    const options = [
        { id: "", label: emptyLabel, disabled: false },
        ...(searching ? [] : rows).map((item) => ({
            id: item.id,
            label: `${item.name} · ${item.model}`,
            disabled: !item.enabled,
        })),
    ];
    const busy = searching || batches.some((batch) => batch.isPending || batch.isFetching);
    const error = batches.find((batch) => batch.error)?.error;
    const more = query.pages < (batches[0]?.data?.totalPages ?? 0);
    return (
        <AgentCombobox
            id={id}
            value={value ?? ""}
            label={label}
            options={options}
            search={search}
            onSearch={setSearch}
            onReset={() => {
                setSearch("");
                setQuery({ search: "", pages: 1 });
            }}
            onChange={(value) => onChange(value || null)}
            more={more}
            less={query.pages > 1}
            onMore={() => setQuery((current) => ({ ...current, pages: current.pages + 1 }))}
            onLess={() => setQuery((current) => ({ ...current, pages: current.pages - 1 }))}
            busy={busy}
            error={error}
            retry={() => {
                for (const batch of batches) if (batch.error) void batch.refetch();
            }}
            placeholder={tx("Search model providers")}
            toggleLabel={tx("Select model provider")}
            loadingLabel={tx("Loading model providers…")}
            disabled={disabled}
            required
            aria-describedby={describedBy}
        />
    );
}
