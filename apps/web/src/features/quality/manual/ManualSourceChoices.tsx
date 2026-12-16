import type { PlatformComponents } from "@veriq/contracts";
import { Field } from "../../../components";
import { PagedSearchCombobox } from "../../../components/PagedSearchCombobox";
import { tx } from "../../../i18n/locale";
import { pageQueryString } from "../../../lib/page-query";
import { request } from "../../../transport/api";
import { CloudResourceAdapter } from "../../resources/adapters";

type Schemas = PlatformComponents["schemas"];

export function ManualSourceChoices({
    id,
    workspaceId,
    signal,
    documentId,
    caseVersionId,
    disabled,
    setDocumentId,
    setCaseVersionId,
}: {
    id: string;
    workspaceId: string;
    signal: AbortSignal;
    documentId: string;
    caseVersionId: string;
    disabled: boolean;
    setDocumentId: (value: string) => void;
    setCaseVersionId: (value: string) => void;
}) {
    const paths = `/workspaces/${workspaceId}/requirement-documents`;
    const resources = new CloudResourceAdapter(workspaceId);
    const shared = {
        signal,
        disabled,
        loadingLabel: tx("Loading VeriQ…"),
        emptyOption: { label: tx("No linked source"), when: "always" as const },
        portal: true,
    };
    return (
        <>
            <Field
                label={tx("Requirement revision")}
                htmlFor={`${id}-document`}
                hint={tx("Manual test requirement revision hint")}
            >
                <PagedSearchCombobox
                    {...shared}
                    id={`${id}-document`}
                    queryKey={["workspace", workspaceId, "manual-test-requirements"]}
                    read={(page, requestSignal) =>
                        request<Schemas["RequirementDocumentPageEnvelope"]["data"]>(
                            paths + pageQueryString({ ...page, parsedOnly: true }),
                            "GET",
                            undefined,
                            requestSignal,
                        )
                    }
                    readSelected={(selection, requestSignal) =>
                        request<Schemas["RequirementDocumentDTO"]>(
                            `${paths}/${selection}`,
                            "GET",
                            undefined,
                            requestSignal,
                        )
                    }
                    rowId={(row) => row.documentId}
                    rowLabel={(row) => `${row.key} v${row.revision} ${row.title ?? row.sourceName}`}
                    value={documentId}
                    onChange={setDocumentId}
                    fallbackLabel={documentId}
                    placeholder={tx("Search requirement documents")}
                    toggleLabel={tx("Requirement revision")}
                    emptyLabel={tx("No requirement documents.")}
                />
            </Field>
            <Field
                label={tx("Published case version")}
                htmlFor={`${id}-case-version`}
                hint={tx("Manual test published case version hint")}
            >
                <PagedSearchCombobox
                    {...shared}
                    id={`${id}-case-version`}
                    queryKey={["workspace", workspaceId, "manual-test-case-versions"]}
                    read={(page, requestSignal) => resources.versionOptions({ ...page, kind: "CASE" }, requestSignal)}
                    readSelected={async (selection, requestSignal) => {
                        const version = await resources.versionOption(selection, requestSignal);
                        return version.kind === "CASE" ? version : undefined;
                    }}
                    rowId={(row) => row.id}
                    rowLabel={(row) => `${row.resourceName} v${row.versionNo}`}
                    value={caseVersionId}
                    onChange={setCaseVersionId}
                    fallbackLabel={caseVersionId}
                    placeholder={tx("Search published case versions")}
                    toggleLabel={tx("Published case version")}
                    emptyLabel={tx("No published versions available.")}
                />
            </Field>
        </>
    );
}
