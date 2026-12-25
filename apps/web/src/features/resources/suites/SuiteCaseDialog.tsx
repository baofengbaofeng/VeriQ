import { versionSummary } from "../../../components/OptionSummary";
import { validateSchema, type SuiteV1, type Browser } from "@veriq/contracts";
import { DialogActions } from "@veriq/ui";
import { useQuery } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { Button } from "../../../components/Button";
import { FilterMultiSelect } from "../../../components/CollectionFilterFields";
import { Field } from "../../../components/Field";
import { PagedSearchCombobox } from "../../../components/PagedSearchCombobox";
import { FormDialog } from "../../../components/FormDialog";
import { tx } from "../../../i18n/locale";
import type { ResourceAdapter } from "../adapters";
import { useVersionSource } from "../version-selection";

export type SuiteCase = SuiteV1["cases"][number];
type SuiteVersionSelection = { resourceId?: string; versionId: string };
export const suiteCasePlaceholder = "00000000-0000-4000-8000-000000000000";
const browserOptions = [
    ["chromium", "chromium"],
    ["firefox", "firefox"],
    ["webkit", "webkit"],
] as const;

export function useSuitePinnedVersion(id: string) {
    const { workspaceId, adapter, signal } = useVersionSource();
    return useQuery({
        queryKey: ["workspace", workspaceId, "version-option", id],
        queryFn: ({ signal: querySignal }) => adapter.versionOption(id, AbortSignal.any([signal, querySignal])),
        enabled: !!id && id !== suiteCasePlaceholder,
        retry: false,
    });
}

function SuiteVersionPicker({
    adapter,
    kind,
    value,
    onChange,
    invalid,
}: {
    adapter: ResourceAdapter;
    kind: "CASE" | "DATASET";
    value: SuiteVersionSelection;
    onChange: (value: SuiteVersionSelection) => void;
    invalid: boolean;
}) {
    const { workspaceId, signal } = useVersionSource();
    const id = useId();
    const row = useRef<HTMLDivElement>(null);
    const pinned = useSuitePinnedVersion(value.versionId);
    const resource = value.resourceId ?? pinned.data?.resourceId ?? "";
    const isCase = kind === "CASE";
    const versionRequired = isCase || !!(resource || value.versionId);
    const resourceLabel = tx(isCase ? "Suite case resource" : "Suite dataset resource");
    const versionLabel = tx(isCase ? "用例固定版本 / Case version" : "数据集固定版本 / Dataset version");
    return (
        <div className="vq-suite-version-fields" ref={row}>
            <Field
                label={resourceLabel}
                htmlFor={`${id}-resource`}
                required={isCase}
                invalid={isCase && invalid && !resource}
                hint={tx(
                    isCase ? "Search for the case to add to the suite." : "Choose a dataset if the case needs one.",
                )}
            >
                <PagedSearchCombobox
                    id={`${id}-resource`}
                    value={resource}
                    queryKey={["workspace", workspaceId, "suite-resources", kind]}
                    read={(params, request) => adapter.list({ ...params, kind, excludeStatus: "ARCHIVED" }, request)}
                    readSelected={adapter.resource}
                    signal={signal}
                    rowId={(row) => row.id}
                    rowLabel={(row) => row.name}
                    rowTooltip={(row) => `${row.name} · ${row.key}`}
                    onChange={(next) => {
                        if (next === resource) return;
                        onChange({ resourceId: next, versionId: "" });
                    }}
                    toggleLabel={resourceLabel}
                    fallbackLabel={pinned.data?.resourceName ?? ""}
                    placeholder={tx("选择 / Select")}
                    emptyLabel={tx("No resources available.")}
                    emptyOption={!isCase && resource ? { label: tx("No suite dataset"), when: "always" } : undefined}
                    loadingLabel={tx("Loading resources…")}
                    required={isCase}
                    portal
                    popupBoundary={row}
                    singleLineOptions
                />
            </Field>
            <Field
                label={versionLabel}
                htmlFor={`${id}-version`}
                required={versionRequired}
                invalid={invalid}
                hint={tx(isCase ? "Use a published version." : "Select a published version if a dataset is selected.")}
            >
                <PagedSearchCombobox
                    key={resource}
                    id={`${id}-version`}
                    value={value.versionId}
                    queryKey={["workspace", workspaceId, "suite-versions", kind, resource]}
                    enabled={!!resource}
                    disabled={!resource}
                    read={(params, request) =>
                        adapter.versionOptions({ ...params, kind, resourceId: resource }, request)
                    }
                    signal={signal}
                    rowId={(row) => row.id}
                    rowLabel={(row) => `v${row.versionNo}`}
                    columnHeaders={[tx("Version"), tx("Version ID")]}
                    selectionSummary={versionSummary}
                    rowColumns={(row) => [`v${row.versionNo}`, row.id]}
                    rowTooltip={(row) => `${row.resourceName} · v${row.versionNo} · ${row.id}`}
                    onChange={(versionId) => onChange({ resourceId: resource, versionId })}
                    toggleLabel={versionLabel}
                    fallbackColumns={pinned.data ? [`v${pinned.data.versionNo}`, value.versionId] : undefined}
                    fallbackLabel={pinned.data ? `v${pinned.data.versionNo}` : value.versionId}
                    placeholder={tx("Select version")}
                    emptyLabel={tx("No published versions available.")}
                    emptyOption={
                        value.versionId ? { label: tx("Select version"), when: "unfiltered-with-results" } : undefined
                    }
                    loadingLabel={tx("Loading versions…")}
                    required={versionRequired}
                    portal
                    fitPopupToContent
                    popupBoundary={row}
                    singleLineOptions
                />
            </Field>
        </div>
    );
}

export function SuiteCaseDialog({
    adapter,
    initial,
    adding,
    open,
    setOpen,
    afterClose,
    apply,
}: {
    adapter: ResourceAdapter;
    initial: SuiteCase;
    adding: boolean;
    open: boolean;
    setOpen: (open: boolean) => void;
    afterClose: () => void;
    apply: (entry: SuiteCase) => void;
}) {
    const [caseSelection, setCaseSelection] = useState<SuiteVersionSelection>({
        versionId: initial.versionId === suiteCasePlaceholder ? "" : initial.versionId,
    });
    const [datasetSelection, setDatasetSelection] = useState<SuiteVersionSelection>({
        versionId: initial.datasetVersionId ?? "",
    });
    const [roles, setRoles] = useState<string[]>(initial.roleKeys ?? []);
    const [roleInput, setRoleInput] = useState("");
    const [browsers, setBrowsers] = useState<Browser[]>(initial.browsers ?? []);
    const [submitted, setSubmitted] = useState(false);
    const [roleInvalid, setRoleInvalid] = useState(false);
    const missingCaseVersion = !caseSelection.versionId;
    const missingDatasetVersion = !!datasetSelection.resourceId && !datasetSelection.versionId;
    const roleId = useId();
    const browsersId = useId();
    const title = tx(adding ? "Add suite case" : "Edit suite case");
    const roleLabel = tx("Suite role keys");
    const browserLabel = tx("浏览器 / Browsers");
    const roleOccurrences = new Map<string, number>();

    function collectRoles() {
        const keys = roleInput.split(/[\s,，]+/u).filter(Boolean);
        if (keys.some((key) => validateSchema("Key", key).length)) {
            setRoleInvalid(true);
            return undefined;
        }
        return roles.concat([...new Set(keys)].filter((key) => !roles.includes(key)));
    }

    return (
        <FormDialog
            size="large"
            description={tx("Choose the fixed case version and its execution settings.")}
            open={open}
            onOpenChange={setOpen}
            title={title}
            onAfterClose={afterClose}
        >
            <form
                className="vq-suite-case-form"
                onSubmit={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    setSubmitted(true);
                    const nextRoles = collectRoles();
                    if (missingCaseVersion || missingDatasetVersion || !nextRoles) return;
                    apply({
                        versionId: caseSelection.versionId,
                        ...(datasetSelection.versionId && { datasetVersionId: datasetSelection.versionId }),
                        ...(nextRoles[0] && { roleKeys: [nextRoles[0], ...nextRoles.slice(1)] }),
                        ...(browsers[0] && { browsers: [browsers[0], ...browsers.slice(1)] }),
                    });
                }}
            >
                <SuiteVersionPicker
                    adapter={adapter}
                    kind="CASE"
                    value={caseSelection}
                    onChange={setCaseSelection}
                    invalid={submitted && missingCaseVersion}
                />
                <SuiteVersionPicker
                    adapter={adapter}
                    kind="DATASET"
                    value={datasetSelection}
                    onChange={setDatasetSelection}
                    invalid={submitted && missingDatasetVersion}
                />
                <Field
                    label={roleLabel}
                    htmlFor={roleId}
                    invalid={roleInvalid}
                    hint={tx(
                        roleInvalid
                            ? "Use a stable key such as reader."
                            : "Separate role keys with commas. Leave blank to use the case role.",
                    )}
                >
                    <input
                        id={roleId}
                        value={roleInput}
                        onFocus={() => setRoleInvalid(false)}
                        onChange={(event) => setRoleInput(event.target.value)}
                        onKeyDown={(event) => {
                            if (event.key !== "Enter" || event.nativeEvent.isComposing || !roleInput.trim()) return;
                            event.preventDefault();
                            const next = collectRoles();
                            if (!next) return;
                            setRoles(next);
                            setRoleInput("");
                        }}
                    />
                </Field>
                {!!roles.length && (
                    <div className="vq-suite-role-tags">
                        {roles.map((role, index) => {
                            const occurrence = (roleOccurrences.get(role) ?? 0) + 1;
                            roleOccurrences.set(role, occurrence);
                            return (
                                <Button
                                    key={`${role}:${occurrence}`}
                                    tone="secondary"
                                    aria-label={tx("Remove {{name}}", { name: role })}
                                    tooltip={tx("Remove {{name}}", { name: role })}
                                    onClick={() => setRoles(roles.filter((_, item) => item !== index))}
                                >
                                    <span>{role}</span>
                                    <svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14">
                                        <path
                                            d="M4 4l8 8m0-8-8 8"
                                            fill="none"
                                            stroke="currentColor"
                                            strokeWidth="1.5"
                                            strokeLinecap="round"
                                        />
                                    </svg>
                                </Button>
                            );
                        })}
                    </div>
                )}
                <Field
                    label={browserLabel}
                    htmlFor={browsersId}
                    hint={tx("Select one or more browsers. Leave blank to use the run's browsers.")}
                >
                    <FilterMultiSelect
                        id={browsersId}
                        label={browserLabel}
                        choices={browserOptions}
                        value={browsers}
                        onChange={setBrowsers}
                        placeholder={tx("Select browsers")}
                        portal
                    />
                </Field>
                <DialogActions>
                    <Button size="regular" tone="secondary" onClick={() => setOpen(false)}>
                        {tx("Cancel")}
                    </Button>
                    <Button size="regular" type="submit">
                        {tx(adding ? "Add suite case" : "Apply suite case changes")}
                    </Button>
                </DialogActions>
            </form>
        </FormDialog>
    );
}
