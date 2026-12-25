import type { components } from "@veriq/contracts/openapi";
import { PagedSearchCombobox } from "../../../components/PagedSearchCombobox";
import { tx } from "../../../i18n/locale";
import { pageQueryString, type PageQuery } from "../../../lib/page-query";
import { request } from "../../../transport/api";

type Schemas = components["schemas"];
type OptionsPage = Schemas["TestDefectExecutionOptionsEnvelope"]["data"];
type Scope = { source: "manual" | "automated" } | { defectId: string };

export function DefectExecutionCombobox({
    root,
    scope,
    signal,
    id,
    value,
    required,
    disabled,
    allowEmpty,
    onChange,
    onFocus,
    "aria-describedby": describedBy,
    "aria-invalid": invalid,
}: {
    root: string;
    scope: Scope;
    signal?: AbortSignal;
    id: string;
    value: string;
    required: boolean;
    disabled: boolean;
    allowEmpty?: boolean;
    onChange: (id: string) => void;
    onFocus: () => void;
    "aria-describedby"?: string;
    "aria-invalid"?: boolean;
}) {
    const filters = "source" in scope ? { source: scope.source.toUpperCase() } : { defectId: scope.defectId };
    const searchLabel = tx("Search executions by title or ID");
    const read = (page: PageQuery & { executionId?: string }, signal: AbortSignal) =>
        request<OptionsPage>(
            `${root}/execution-options${pageQueryString({ ...filters, ...page })}`,
            "GET",
            undefined,
            signal,
        );

    return (
        <PagedSearchCombobox
            id={id}
            value={value}
            queryKey={["workspace", root, "defect-execution-options", filters]}
            read={read}
            readSelected={async (executionId, signal) => (await read({ size: 1, executionId }, signal)).items[0]}
            rowId={(row) => row.id}
            singleLineOptions
            columnHeaders={[tx("Title"), tx("Outcome"), tx("Execution ID")]}
            rowColumns={({ title, outcome, id }) => {
                const result = tx(outcome === "BLOCKED" ? "Test execution blocked" : `Run outcome: ${outcome}`);
                return [title ?? "", result, id];
            }}
            fallbackLabel={value}
            placeholder={searchLabel}
            toggleLabel={tx("source" in scope ? "Source execution ID" : "Retest execution ID")}
            loadingLabel={tx("Loading VeriQ…")}
            emptyLabel={tx("No eligible test executions")}
            emptyOption={allowEmpty ? { label: tx("No retest selected"), when: "unfiltered-with-results" } : undefined}
            signal={signal}
            required={required}
            disabled={disabled}
            aria-describedby={describedBy}
            aria-invalid={invalid}
            onChange={onChange}
            onFocus={onFocus}
            portal
        />
    );
}
