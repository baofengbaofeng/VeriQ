import { versionSummary } from "../../components/OptionSummary";
import type { Workspace } from "../workspaces/adapters";
import { PlanDeviceTable, RequiredChoices } from "./PlanChoices";
import { DialogActions } from "@veriq/ui";
import { tx, useAppLocale } from "../../i18n/locale";
import { useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { validateSchema, type PlatformComponents } from "@veriq/contracts";
import { request } from "../../transport/api";
import { Button } from "../../components/Button";
import { SourceEditor } from "../../components/SourceEditor";
import { PagedSearchCombobox } from "../../components/PagedSearchCombobox";
import { Field } from "../../components/Field";
import { FilterMultiSelect } from "../../components/CollectionFilterFields";
import { nonBlankTextPattern, parseInputJson } from "../../components/inline-form-validation";
import { Select, SelectItem } from "../../components/Select";
import type { useAction } from "../../components/ui";
import { CloudResourceAdapter } from "../resources/adapters";

type S = PlatformComponents["schemas"];
type Plan = S["ExecutionPlanDTO"];
type Write = S["ExecutionPlanWrite"];
const OVERLAP_POLICIES = ["QUEUE", "SKIP", "REJECT"] as const;
const emptyPlanErrors = {
    suite: false,
    environment: false,
    roles: false,
    variables: false,
    browsers: false,
    runtimes: false,
};

/**
 * The resource version selector pages resources and published versions separately; when the selected resource
 * changes it clears the version immediately, and only immutable versions returned by the server can be written to
 * the form. When editing an old plan, it keeps the explicit version ID instead of silently substituting the latest.
 */
function VersionSelector({
    workspace,
    kind,
    value,
    invalid,
    onChange,
    signal,
}: {
    workspace: string;
    kind: "SUITE" | "ENVIRONMENT";
    value: string;
    invalid: boolean;
    onChange: (value: string) => void;
    signal: AbortSignal;
}) {
    useAppLocale();
    const row = useRef<HTMLDivElement>(null);
    const adapter = useMemo(() => new CloudResourceAdapter(workspace), [workspace]);
    const [resourceChoice, setResourceChoice] = useState<string>();
    const pinned = useQuery({
        queryKey: ["workspace", workspace, "pinned-version", value],
        queryFn: ({ signal: q }) => adapter.versionOption(value, AbortSignal.any([signal, q])),
        enabled: !!value,
    });
    const selectedVersion = pinned.data?.kind === kind ? pinned.data : undefined;
    const resource = resourceChoice ?? selectedVersion?.resourceId ?? "";
    const isSuite = kind === "SUITE";
    const resourceId = `plan-${kind.toLowerCase()}-resource`;
    const versionId = `plan-${kind.toLowerCase()}-version`;
    const resourceLabel = tx(isSuite ? "套件 / Suite" : "环境 / Environment");
    const versionLabel = tx(isSuite ? "Suite version" : "Environment version");
    const resourcePrompt = tx("选择资源 / Select resource");
    const versionPrompt = tx("选择已发布版本 / Select published version");
    const versionInvalid = invalid && !value;
    return (
        <div className="vq-plan-version-row" ref={row}>
            <Field
                label={resourceLabel}
                hint={tx("Choose a resource to see its versions.")}
                htmlFor={resourceId}
                invalid={versionInvalid && !resource}
                required
            >
                <PagedSearchCombobox
                    id={resourceId}
                    portal
                    required
                    queryKey={["workspace", workspace, "plan-resources", kind]}
                    read={(params, q) => adapter.list({ ...params, kind, excludeStatus: "ARCHIVED" }, q)}
                    readSelected={adapter.resource}
                    signal={signal}
                    value={resource}
                    rowId={(row) => row.id}
                    rowLabel={(row) => row.name}
                    rowTooltip={(row) => `${row.name} · ${row.key}`}
                    placeholder={resourcePrompt}
                    fallbackLabel={resource || resourcePrompt}
                    toggleLabel={resourceLabel}
                    loadingLabel={tx("Loading resources…")}
                    emptyLabel={tx("No resources available.")}
                    emptyOption={resource ? { label: resourcePrompt, when: "unfiltered-with-results" } : undefined}
                    onChange={(id) => {
                        if (id === resource) return;
                        setResourceChoice(id);
                        onChange("");
                    }}
                />
            </Field>
            <Field
                label={versionLabel}
                hint={tx("Use a published version.")}
                htmlFor={versionId}
                invalid={versionInvalid}
                required
            >
                <PagedSearchCombobox<S["ResourceVersionOptionDTO"]>
                    key={resource}
                    id={versionId}
                    portal
                    minPopupWidth={360}
                    popupBoundary={row}
                    singleLineOptions
                    queryKey={["workspace", workspace, "plan-versions", resource]}
                    read={(params, q) => adapter.versionOptions({ ...params, kind, resourceId: resource }, q)}
                    signal={signal}
                    value={value}
                    disabled={!resource}
                    enabled={!!resource}
                    required
                    rowId={(row) => row.id}
                    rowLabel={(row) => `v${row.versionNo}`}
                    columnHeaders={[tx("Version"), tx("Version ID")]}
                    selectionSummary={versionSummary}
                    rowColumns={(row) => [`v${row.versionNo}`, row.id]}
                    rowTooltip={(row) => `v${row.versionNo} · ${row.id}`}
                    placeholder={versionPrompt}
                    toggleLabel={versionLabel}
                    loadingLabel={tx("Loading versions…")}
                    fallbackColumns={selectedVersion ? [`v${selectedVersion.versionNo}`, value] : undefined}
                    fallbackLabel={selectedVersion ? `v${selectedVersion.versionNo}` : value || versionPrompt}
                    emptyLabel={tx("No published versions available.")}
                    emptyOption={value ? { label: versionPrompt, when: "unfiltered-with-results" } : undefined}
                    onChange={(id) => {
                        setResourceChoice(resource);
                        onChange(id);
                    }}
                />
            </Field>
            {pinned.error && <p role="alert">{pinned.error.message}</p>}
        </div>
    );
}

export function PlanEditor({
    editing,
    workspace,
    signal,
    busy,
    act,
    refresh,
    close,
}: {
    editing: Plan | null;
    workspace: Workspace;
    signal: AbortSignal;
    busy: boolean;
    act: ReturnType<typeof useAction>["submit"];
    refresh: () => Promise<unknown>;
    close: () => void;
}) {
    const base = "/workspaces/" + workspace.id;
    const [planErrors, setPlanErrors] = useState(emptyPlanErrors);
    const clearPlanError = (key: keyof typeof emptyPlanErrors) =>
        setPlanErrors((current) => (current[key] ? { ...current, [key]: false } : current));
    const [name, setName] = useState(editing?.name ?? ""),
        [suite, setSuite] = useState(editing?.suiteVersionId ?? ""),
        [environment, setEnvironment] = useState(editing?.environmentVersionId ?? ""),
        [roles, setRoles] = useState(editing?.roleKeys.join(", ") ?? "reader"),
        [variables, setVariables] = useState(JSON.stringify(editing?.variables ?? {}, null, 4)),
        [browsers, setBrowsers] = useState<string[]>(editing?.browsers ?? ["chromium"]),
        [runtimeIds, setRuntimeIds] = useState<string[]>(editing?.runtimeIds ?? []),
        [policy, setPolicy] = useState<Write["overlapPolicy"]>(editing?.overlapPolicy ?? "QUEUE"),
        [retries, setRetries] = useState(String(editing?.maxCaseRetries ?? 0));
    const missingVersions = { suite: !suite, environment: !environment };
    const validBrowsers = browsers.length === 1 && browsers[0] === "chromium";
    return (
        <form
            className="vq-plan-section vq-plan-editor"
            aria-label={tx("Execution plan form")}
            onInvalid={() => setPlanErrors((current) => ({ ...current, ...missingVersions }))}
            onSubmit={(e) => {
                e.preventDefault();
                const roleKeys = roles
                    .split(",")
                    .map((role) => role.trim())
                    .filter(Boolean);
                const parsedVariables = parseInputJson(variables);
                const invalid = {
                    ...missingVersions,
                    roles:
                        roleKeys.length < 1 ||
                        roleKeys.length > 32 ||
                        new Set(roleKeys).size !== roleKeys.length ||
                        roleKeys.some((role) => Array.from(role).length > 80),
                    variables: validateSchema("JsonObject", parsedVariables).length > 0,
                    browsers: !validBrowsers,
                    runtimes: runtimeIds.length === 0,
                };
                setPlanErrors(invalid);
                if (Object.values(invalid).some(Boolean)) return;
                void act(
                    async (complete) => {
                        const body: Write = {
                            name,
                            suiteVersionId: suite,
                            environmentVersionId: environment,
                            roleKeys,
                            browsers: ["chromium"],
                            runtimeIds,
                            overlapPolicy: policy,
                            maxCaseRetries: Number(retries),
                            variables: parsedVariables as Write["variables"],
                            ...(editing ? { revision: editing.revision } : {}),
                        };
                        await request(
                            base + "/execution-plans" + (editing ? "/" + editing.id : ""),
                            editing ? "PUT" : "POST",
                            body,
                            signal,
                        );
                        complete(editing ? "Execution plan updated." : "Execution plan created.", () => {
                            if (!signal.aborted) close();
                        });
                        await refresh();
                    },
                    {
                        waitingFrom: (e.nativeEvent as SubmitEvent).submitter,
                        signal,
                        dismissible: false,
                    },
                );
            }}
        >
            <Field label={tx("Plan name")} hint={tx("Use a name that identifies the run configuration.")} required>
                <input
                    required
                    pattern={nonBlankTextPattern(160)}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                />
            </Field>
            <VersionSelector
                workspace={workspace.id}
                kind="SUITE"
                value={suite}
                invalid={planErrors.suite}
                onChange={(version) => {
                    setSuite(version);
                    if (version) clearPlanError("suite");
                }}
                signal={signal}
            />
            <VersionSelector
                workspace={workspace.id}
                kind="ENVIRONMENT"
                value={environment}
                invalid={planErrors.environment}
                onChange={(version) => {
                    setEnvironment(version);
                    if (version) clearPlanError("environment");
                }}
                signal={signal}
            />
            <Field
                label={tx("Plan roles")}
                hint={tx("Separate environment role keys with commas.")}
                invalid={planErrors.roles}
                required
            >
                <input
                    required
                    value={roles}
                    onFocus={() => clearPlanError("roles")}
                    onChange={(e) => setRoles(e.target.value)}
                />
            </Field>
            <Field
                label={tx("Plan variables")}
                hint={tx("Enter a JSON object with values to use at the start of each run.")}
                invalid={planErrors.variables}
                htmlFor="plan-variables"
                required
            >
                <SourceEditor
                    id="plan-variables"
                    label="Plan variables"
                    value={variables}
                    readOnly={busy}
                    automaticTabNavigation
                    onFocus={() => clearPlanError("variables")}
                    onChange={setVariables}
                />
            </Field>
            <div className="vq-plan-spaced-field">
                {!validBrowsers && (
                    <p role="alert">
                        {tx("Select Chromium to replace the incompatible browser selection.")} {browsers.join(", ")}
                    </p>
                )}
                <Field
                    label={tx("浏览器 / Browsers")}
                    hint={tx("Execution plans require Chromium.")}
                    htmlFor="plan-browsers"
                    invalid={planErrors.browsers}
                    required
                >
                    <FilterMultiSelect
                        id="plan-browsers"
                        label={tx("浏览器 / Browsers")}
                        placeholder={tx("Select browsers")}
                        value={validBrowsers ? browsers : []}
                        choices={[["chromium", "chromium"]]}
                        onChange={setBrowsers}
                        onFocus={() => clearPlanError("browsers")}
                        disabled={busy}
                        portal
                        required
                    />
                </Field>
            </div>
            <RequiredChoices
                label={tx("执行设备 / Runtimes")}
                hint={tx("Select one or more devices.")}
                invalid={planErrors.runtimes}
                clearError={() => clearPlanError("runtimes")}
            >
                <PlanDeviceTable
                    workspace={workspace.id}
                    signal={signal}
                    selected={runtimeIds}
                    onChange={setRuntimeIds}
                    disabled={busy}
                />
            </RequiredChoices>
            <div className="vq-plan-spaced-field">
                <Field
                    label={tx("Overlap policy")}
                    hint={tx("Choose what happens when a prior run is still active.")}
                    htmlFor="plan-overlap"
                    required
                >
                    <Select
                        id="plan-overlap"
                        appearance="default-dropdown"
                        escapeClosesSelectOnly
                        required
                        disabled={busy}
                        value={policy}
                        onValueChange={(next) => setPolicy(next as Write["overlapPolicy"])}
                    >
                        {OVERLAP_POLICIES.map((value) => (
                            <SelectItem key={value} value={value}>
                                {tx(`Overlap: ${value}`)}
                            </SelectItem>
                        ))}
                    </Select>
                </Field>
            </div>
            <Field
                label={tx("整用例重试 / Case retries")}
                hint={tx("Enter 0 for no retry or 1 to allow one retry for an eligible case.")}
                htmlFor="plan-case-retries"
                required
            >
                <input
                    id="plan-case-retries"
                    type="number"
                    inputMode="numeric"
                    min={0}
                    max={1}
                    step={1}
                    required
                    readOnly={busy}
                    value={retries}
                    onChange={(event) => setRetries(event.target.value)}
                />
            </Field>
            <DialogActions>
                <Button size="regular" tone="secondary" disabled={busy} onClick={() => close()}>
                    {tx("Cancel")}
                </Button>
                <Button size="regular" type="submit" disabled={busy}>
                    {tx("保存计划 / Save plan")}
                </Button>
            </DialogActions>
        </form>
    );
}
