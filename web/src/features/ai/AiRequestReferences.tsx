import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { validateSchema, type ResourceKind } from "@veriq/contracts";
import { Field } from "../../components";
import { PagedSearchCombobox } from "../../components/PagedSearchCombobox";
import { tx, useAppLocale } from "../../i18n/locale";
import { ApiError } from "../../transport/api";
import { CloudReportAdapter } from "../reports/adapters";
import type { Resource, ResourceAdapter, ResourceVersionOption } from "../resources/adapters";
import { resourcePages } from "../resources/resource-routes";
import { aiI18n } from "./i18n";

export type AiReferenceInputs = { versions: ResourceVersionOption[]; resourceId: string; runId: string };

const referenceKinds: readonly ResourceKind[] = ["ELEMENT_CATALOG", "DATASET", "FIXTURE", "FLOW", "ASSERTION"];
export const maxAiReferenceVersions = 20;

const versionLabel = (version: ResourceVersionOption) =>
    `${version.resourceName} · v${version.versionNo} · ${tx(resourcePages[version.kind].label)}`;
const caseLabel = (resource: Resource) => `${resource.name} · ${resource.key}`;

/**
 * Keep selector searches separate from the reference IDs that are sent for review.
 */
export function AiRequestReferences({
    workspaceId,
    resources,
    signal,
    fieldPrefix,
    value,
    invalid,
    disabled,
    runRequired,
    onVersionsChange,
    onCaseChange,
    onRunChange,
    clearError,
}: {
    workspaceId: string;
    resources: ResourceAdapter;
    signal: AbortSignal;
    fieldPrefix: string;
    value: AiReferenceInputs;
    invalid: Partial<Record<keyof AiReferenceInputs, boolean>>;
    disabled: boolean;
    runRequired: boolean;
    onVersionsChange: (versions: ResourceVersionOption[]) => void;
    onCaseChange: (id: string) => void;
    onRunChange: (id: string) => void;
    clearError: (field: keyof AiReferenceInputs) => void;
}) {
    const { language } = useAppLocale();
    const { t } = useTranslation("ai", { i18n: aiI18n });
    const reports = useMemo(() => new CloudReportAdapter(workspaceId), [workspaceId]);
    const key = ["workspace", workspaceId, "ai", "references"];
    const chosen = new Set(value.versions.map((version) => version.id));
    const versionLimitReached = chosen.size >= maxAiReferenceVersions;
    const selectedVersions = value.versions.map((version) => ({
        id: version.id,
        label: versionLabel(version),
        removeLabel: t("removeVersion", { version: versionLabel(version) }),
    }));
    const emptyOption = { label: t("clearReference"), when: "always" } as const;
    const shared = { signal, disabled, fallbackLabel: "", emptyLabel: t("noReferences"), loadingLabel: t("loading") };

    return (
        <div className="vq-ai-request-references">
            <Field
                label={t("versions")}
                htmlFor={`${fieldPrefix}-versions`}
                hint={t("versionsHint")}
                invalid={invalid.versions}
            >
                <PagedSearchCombobox
                    {...shared}
                    id={`${fieldPrefix}-versions`}
                    queryKey={[...key, "versions"]}
                    pageSize={100 / referenceKinds.length}
                    read={async (params, request) => {
                        // Page by eligible kind before merging, so unrelated versions cannot consume the result slots.
                        const pages = await Promise.all(
                            referenceKinds.map((kind) =>
                                resources.versionOptions({ ...params, kind, excludeArchived: true }, request),
                            ),
                        );
                        return {
                            items: pages.flatMap((page) => page.items),
                            totalPages: Math.max(...pages.map((page) => page.totalPages)),
                        };
                    }}
                    rowId={(version) => version.id}
                    rowLabel={versionLabel}
                    value=""
                    placeholder={t("searchVersions")}
                    toggleLabel={t("versions")}
                    multiple={{
                        label: t("selectedVersions"),
                        selected: selectedVersions,
                        onRemove: (id) => {
                            clearError("versions");
                            onVersionsChange(value.versions.filter((item) => item.id !== id));
                        },
                    }}
                    isOptionDisabled={(version) => versionLimitReached && !chosen.has(version.id)}
                    onFocus={() => clearError("versions")}
                    onChange={(id, version) => {
                        if (version && !chosen.has(id) && !versionLimitReached) {
                            onVersionsChange([...value.versions, version]);
                        }
                    }}
                />
            </Field>
            <Field
                label={t("resource")}
                htmlFor={`${fieldPrefix}-case`}
                hint={t("resourceHint")}
                invalid={invalid.resourceId}
            >
                <PagedSearchCombobox
                    {...shared}
                    id={`${fieldPrefix}-case`}
                    queryKey={[...key, "cases"]}
                    read={async (params, request) => {
                        if (params.q && validateSchema("Id", params.q).length === 0) {
                            const resource = await resources.resource(params.q, request).catch((error: unknown) => {
                                if (error instanceof ApiError && error.status === 404) return undefined;
                                throw error;
                            });
                            const items = resource?.kind === "CASE" && resource.status !== "ARCHIVED" ? [resource] : [];
                            return { items, totalPages: 1 };
                        }
                        return resources.list({ ...params, kind: "CASE", excludeStatus: "ARCHIVED" }, request);
                    }}
                    readSelected={resources.resource}
                    rowId={(item) => item.id}
                    rowLabel={caseLabel}
                    value={value.resourceId}
                    fallbackLabel={value.resourceId}
                    emptyOption={value.resourceId ? emptyOption : undefined}
                    placeholder={t("searchCases")}
                    toggleLabel={t("resource")}
                    onFocus={() => clearError("resourceId")}
                    onChange={onCaseChange}
                />
            </Field>
            <Field
                label={t("run")}
                htmlFor={`${fieldPrefix}-run`}
                hint={t("runHint")}
                required={runRequired}
                invalid={invalid.runId}
            >
                <PagedSearchCombobox
                    {...shared}
                    id={`${fieldPrefix}-run`}
                    queryKey={[...key, "runs"]}
                    read={(params, request) => reports.list({ ...params, order: "CREATED_DESC" }, request)}
                    readSelected={reports.run}
                    rowId={(run) => run.id}
                    rowLabel={(run) =>
                        [
                            new Date(run.createdAt).toLocaleString(language, { timeZone: "Asia/Shanghai" }),
                            run.outcome ? tx(`Run outcome: ${run.outcome}`) : tx(`Run state: ${run.state}`),
                            run.id,
                        ].join(" · ")
                    }
                    value={value.runId}
                    fallbackLabel={value.runId}
                    emptyOption={value.runId ? emptyOption : undefined}
                    placeholder={t("searchRuns")}
                    toggleLabel={t("run")}
                    required={runRequired}
                    onFocus={() => clearError("runId")}
                    onChange={onRunChange}
                />
            </Field>
        </div>
    );
}
