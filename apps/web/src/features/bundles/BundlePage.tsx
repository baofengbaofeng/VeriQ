import { UuidText } from "@veriq/ui";
import { FilterMultiSelect } from "../../components/CollectionFilterFields";
import { ResourceSelect, ResourceSelectItem } from "../resources/ResourceSelect";
import { hasWorkspacePermission } from "../workspaces/workspace-access";
import {
    useCollectionPage,
    useSelectedOptions,
    CollectionControls,
    type CollectionView,
} from "../../components/collection-page";
import { ErrorState } from "../../components/ErrorState";
/**
 * Offline bundle page: selects resource versions per Workspace to export a Bundle and downloads signed bundles
 * (size-limit checks live in the adapter). Export selections cannot mix versions across spaces.
 * Uses CloudBundleAdapter(selected); unauthenticated users are Navigate'd to /login.
 */

import { tx, useAppLocale } from "../../i18n/locale";
import { useTableTimestamp } from "../../i18n/display-time-zone";
import { useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { Navigate } from "react-router-dom";

import { Auth } from "../accounts/auth-context";
import { useOperationFeedback } from "../../components/operation-feedback";
import { Button } from "../../components/Button";
import { Panel } from "../../components/ui";
import { useWorkspaceDirectory, WorkspaceStatus } from "../workspaces/WorkspaceDirectory";
import { useWorkspace } from "../workspaces/WorkspaceContext";
import { CloudResourceAdapter, type Resource, type Version } from "../resources/adapters";
import { CloudBundleAdapter, type BundleAdapter } from "./adapters";
/**
 * Binds the export adapter and cancellation signal to the currently authorized space; switching spaces remounts
 * the form so stale export results cannot overwrite the new space.
 */
export function BundlePage() {
    useAppLocale();
    const { user } = useContext(Auth);
    const { workspace } = useWorkspaceDirectory();
    const { selected, signal } = useWorkspace();
    const adapter = useMemo(() => new CloudBundleAdapter(selected), [selected]);
    if (!user) return <Navigate to="/login" />;
    return (
        <Panel title={tx("离线包 / Offline bundles")}>
            <WorkspaceStatus />
            {workspace && (
                <BundleWorkspaceView
                    key={user.id + selected}
                    workspaceId={selected}
                    adapter={adapter}
                    signal={signal}
                    canDownload={hasWorkspacePermission(workspace, "download")}
                    canEdit={hasWorkspacePermission(workspace, "edit")}
                />
            )}
        </Panel>
    );
}
/**
 * Owns the resource/version multi-select and export-progress UI; export carries an Idempotency-Key and download
 * triggers the browser save. Read paths rely on CloudResourceAdapter to list versions; write paths go only through
 * BundleAdapter.export/download.
 */
export function BundleWorkspaceView({
    workspaceId,
    adapter,
    signal,
    canDownload,
    canEdit,
}: {
    workspaceId: string;
    adapter: BundleAdapter;
    signal: AbortSignal | undefined;
    canDownload: boolean;
    canEdit: boolean;
}) {
    const controlId = useId();
    const timestamp = useTableTimestamp();
    const feedback = useOperationFeedback();
    const resources = useMemo(() => new CloudResourceAdapter(workspaceId), [workspaceId]);
    const [kind, setKind] = useState<"CASE" | "SUITE" | "DRAFT">("CASE"),
        [resource, setResource] = useState(""),
        [version, setVersion] = useState(""),
        [basket, setBasket] = useState<{ resource: Resource; version: Version }[]>([]),
        [environment, setEnvironment] = useState(""),
        [environmentVersion, setEnvironmentVersion] = useState(""),
        [pending, setPending] = useState<"export" | { download: string }>();
    const busy = pending !== undefined;
    if (kind === "DRAFT" && !canEdit) {
        setKind("CASE");
        setResource("");
        setVersion("");
    }
    const retry = useRef<{ body: string; key: string }>();
    const activeOperation = useRef<AbortController>();
    useEffect(() => () => activeOperation.current?.abort(), []);
    // A query owns its own lifetime. StrictMode cancels and restarts subscriptions on mount.
    const scoped = (request: AbortSignal) => (signal ? AbortSignal.any([signal, request]) : request);
    const list = useCollectionPage({
        queryKey: ["workspace", "bundle-resources", workspaceId, kind],
        enabled: canDownload,
        queryFn: ({ pageParam, signal: querySignal }) =>
            resources.list(
                {
                    ...pageParam,
                    ...(kind === "DRAFT"
                        ? { excludeKind: "ELEMENT_CATALOG,ASSERTION,DATASET,FLOW,FIXTURE,ENVIRONMENT" }
                        : { kind }),
                },
                scoped(querySignal),
            ),
    });
    const environmentResources = useCollectionPage({
        queryKey: ["workspace", "bundle-environments", workspaceId],
        enabled: canDownload,
        queryFn: ({ pageParam, signal }) => resources.list({ ...pageParam, kind: "ENVIRONMENT" }, scoped(signal)),
    });
    const versions = useCollectionPage({
        queryKey: ["workspace", "bundle-versions", workspaceId, resource],
        queryFn: ({ pageParam, signal: q }) => resources.versions(resource, pageParam, scoped(q)),
        enabled: canDownload && !!resource && kind !== "DRAFT",
    });
    const environments = useCollectionPage({
        queryKey: ["workspace", "bundle-environment", workspaceId, environment],
        queryFn: ({ pageParam, signal: q }) => resources.versions(environment, pageParam, scoped(q)),
        enabled: canDownload && !!environment,
    });
    const bundles = useCollectionPage({
        queryKey: ["workspace", "bundles", workspaceId, adapter],
        queryFn: ({ pageParam, signal: q }) => adapter.list(pageParam, scoped(q)),
        enabled: canDownload,
    });
    const exported = bundles.isSuccess ? bundles.data.items : undefined;
    const mayUseResource = canDownload && !list.isError;
    const mayUseEnvironment = canDownload && !environmentResources.isError;
    const mayUseVersion = mayUseResource && !versions.isError;
    const mayUseEnvironmentVersion = mayUseEnvironment && !environments.isError;
    const items = useSelectedOptions(
        ["workspace", workspaceId, "bundle-resource"],
        mayUseResource ? [resource] : [],
        mayUseResource ? (list.data?.items ?? []) : [],
        (row) => row.id,
        (id, qs) => resources.resource(id, scoped(qs)),
    );
    const environmentOptions = useSelectedOptions(
        ["workspace", workspaceId, "bundle-resource"],
        mayUseEnvironment ? [environment] : [],
        mayUseEnvironment ? (environmentResources.data?.items ?? []) : [],
        (row) => row.id,
        (id, qs) => resources.resource(id, scoped(qs)),
    );
    const versionChoices = useSelectedOptions(
        ["workspace", workspaceId, "bundle-version", resource],
        mayUseVersion ? version.split(",") : [],
        mayUseVersion ? (versions.data?.items ?? []) : [],
        (row) => row.id,
        (id, qs) => resources.version(resource, id, scoped(qs)),
    );
    const environmentChoices = useSelectedOptions(
        ["workspace", workspaceId, "bundle-version", environment],
        mayUseEnvironmentVersion ? [environmentVersion] : [],
        mayUseEnvironmentVersion ? (environments.data?.items ?? []) : [],
        (row) => row.id,
        (id, qs) => resources.version(environment, id, scoped(qs)),
    );
    const operation = async (action: NonNullable<typeof pending>, run: (request: AbortSignal) => Promise<void>) => {
        const controller = new AbortController();
        const combined = scoped(controller.signal);
        if (combined.aborted || activeOperation.current) return;
        activeOperation.current = controller;
        setPending(action);
        try {
            await run(combined);
        } catch (e) {
            if (!combined.aborted) feedback.showFailure(e instanceof Error ? e.message : tx("Export failed"));
        } finally {
            activeOperation.current = undefined;
            if (!controller.signal.aborted) setPending(undefined);
        }
    };
    const exportBundle = () =>
        operation("export", async (combined) => {
            let selection: Parameters<BundleAdapter["export"]>[0];
            if (kind === "DRAFT") {
                const preview = await resources.preview(resource, combined);
                const job = await resources.validate(
                    resource,
                    { revision: preview.revision, sourceHash: preview.sourceHash },
                    combined,
                );
                selection = {
                    draftValidationJobId: job.id,
                    environmentVersionId: environmentVersion,
                    validationStatus: "UNVALIDATED_DEBUG",
                };
            } else
                selection = {
                    ...(kind === "CASE"
                        ? { caseVersionIds: basket.map((item) => item.version.id) }
                        : { suiteVersionId: version }),
                    environmentVersionId: environmentVersion,
                    validationStatus: "VALIDATED",
                };
            const body = JSON.stringify(selection);
            if (retry.current?.body !== body) retry.current = { body, key: crypto.randomUUID() };
            await adapter.export(selection, retry.current.key, combined);
            if (!combined.aborted) {
                feedback.showSuccess(tx("Bundle exported"));
                await bundles.refetch();
            }
        });
    const download = (id: string) =>
        operation({ download: id }, async (combined) => {
            if (adapter.install) {
                await adapter.install(id, combined);
                if (!combined.aborted) feedback.showSuccess(tx("Bundle downloaded and verified"));
                return;
            }
            const blob = await adapter.download(id, combined);
            combined.throwIfAborted();
            const url = URL.createObjectURL(blob),
                a = document.createElement("a");
            try {
                a.href = url;
                a.download = `veriq-${id}.zip`;
                a.click();
                feedback.showSuccess(tx("Bundle download started"));
            } finally {
                URL.revokeObjectURL(url);
            }
        });
    const resourceOptions = (rows: Resource[]) =>
        rows.map((r) => (
            <option key={r.id} value={r.id}>
                {r.name}
            </option>
        ));
    const versionOptions = (rows: Version[]) =>
        rows.map((v) => (
            <ResourceSelectItem key={v.id} value={v.id}>
                v{v.versionNo} · {v.id}
            </ResourceSelectItem>
        ));
    return (
        <section>
            <p>
                {tx(
                    "签名用于来源与完整性校验。本地运行使用本机凭证，离线撤销状态未知。 / Signatu" +
                        "res verify source and integrity. Local runs use loca" +
                        "l credentials; offline revocation status is unknown.",
                )}
            </p>
            {!canDownload ? (
                <p role="status">{tx("需要下载权限 / Download permission required")}</p>
            ) : (
                <>
                    <label>
                        {tx("选择类型 / Selection")}
                        <select
                            value={kind}
                            onChange={(e) => {
                                setKind(e.target.value as typeof kind);
                                setResource("");
                                setVersion("");
                            }}
                        >
                            <option value="CASE">{tx("用例 / Case")}</option>
                            <option value="SUITE">{tx("套件 / Suite")}</option>
                            {canEdit && <option value="DRAFT">{tx("草稿调试 / Draft DEBUG")}</option>}
                        </select>
                    </label>
                    <label>
                        {tx("资源 / Resource")}
                        <select
                            value={resource}
                            onChange={(e) => {
                                setResource(e.target.value);
                                setVersion("");
                            }}
                        >
                            <option value="">{tx("请选择 / Select")}</option>
                            {resourceOptions(items)}
                        </select>
                    </label>
                    {kind !== "DRAFT" && (
                        <label htmlFor={controlId + "-version"}>
                            {tx("不可变版本 / Published version")}
                            {kind === "CASE" ? (
                                <FilterMultiSelect
                                    id={controlId + "-version"}
                                    label={tx("不可变版本 / Published version")}
                                    placeholder={tx("请选择 / Select")}
                                    choices={versionChoices.map((v) => [v.id, `v${v.versionNo} · ${v.id}`] as const)}
                                    value={version ? version.split(",") : []}
                                    onChange={(ids) => setVersion(ids.join(","))}
                                />
                            ) : (
                                <ResourceSelect
                                    id={controlId + "-version"}
                                    value={version}
                                    placeholder={tx("请选择 / Select")}
                                    onValueChange={setVersion}
                                >
                                    <ResourceSelectItem value="">{tx("请选择 / Select")}</ResourceSelectItem>
                                    {versionOptions(versionChoices)}
                                </ResourceSelect>
                            )}
                        </label>
                    )}
                    {kind !== "DRAFT" && <BundleControls label={tx("更多版本 / More versions")} query={versions} />}
                    {kind === "CASE" && (
                        <>
                            <Button
                                tone="secondary"
                                type="button"
                                disabled={!version || !mayUseVersion || basket.length >= 100}
                                onClick={() => {
                                    const selectedResource = items.find((r) => r.id === resource);
                                    if (!selectedResource) return;
                                    const selectedVersions = versionChoices.filter((v) =>
                                        version.split(",").includes(v.id),
                                    );
                                    const additions = selectedVersions.filter(
                                        (v) => !basket.some((item) => item.version.id === v.id),
                                    );
                                    if (basket.length + additions.length > 100) {
                                        feedback.showFailure(tx("Select at most 100 case versions"));
                                        return;
                                    }
                                    setBasket((current) => [
                                        ...current,
                                        ...additions.map((v) => ({
                                            resource: selectedResource,
                                            version: v,
                                        })),
                                    ]);
                                    setVersion("");
                                    document.getElementById(controlId + "-version")?.focus();
                                }}
                            >
                                {tx("添加用例 / Add case versions")}
                            </Button>
                            <ul aria-label={tx("Selected case versions")}>
                                {basket.map((item) => (
                                    <li key={item.version.id}>
                                        {item.resource.name} · v{item.version.versionNo} ·{" "}
                                        <UuidText>{item.version.id}</UuidText>
                                        <Button
                                            type="button"
                                            tone="ghost"
                                            aria-label={tx("Remove {{value0}} v{{value1}}", {
                                                value0: item.resource.name,
                                                value1: item.version.versionNo,
                                            })}
                                            onClick={(event) => {
                                                const row = event.currentTarget.closest("li");
                                                const adjacent = row?.nextElementSibling ?? row?.previousElementSibling;
                                                const target =
                                                    adjacent?.querySelector("button") ??
                                                    document.getElementById(controlId + "-version");
                                                target?.focus();
                                                setBasket((current) =>
                                                    current.filter((v) => v.version.id !== item.version.id),
                                                );
                                            }}
                                        >
                                            {tx("移除 / Remove")}
                                        </Button>
                                    </li>
                                ))}
                            </ul>
                        </>
                    )}
                    <label>
                        {tx("环境 / Environment")}
                        <select
                            value={environment}
                            onChange={(e) => {
                                setEnvironment(e.target.value);
                                setEnvironmentVersion("");
                            }}
                        >
                            <option value="">{tx("请选择 / Select")}</option>
                            {resourceOptions(environmentOptions)}
                        </select>
                    </label>
                    <BundleControls label={tx("环境 / Environment")} query={environmentResources} />
                    <label htmlFor={controlId + "-environment-version"}>
                        {tx("环境版本 / Environment version")}
                        <ResourceSelect
                            id={controlId + "-environment-version"}
                            value={environmentVersion}
                            placeholder={tx("请选择 / Select")}
                            onValueChange={setEnvironmentVersion}
                        >
                            <ResourceSelectItem value="">{tx("请选择 / Select")}</ResourceSelectItem>
                            {versionOptions(environmentChoices)}
                        </ResourceSelect>
                    </label>
                    <BundleControls label={tx("更多环境版本 / More environment versions")} query={environments} />
                    {kind === "DRAFT" && (
                        <p>
                            {tx(
                                "未验证 DSL 快照；本地必须先编译，不用于正式门禁。 / Unvalidated DSL snapsh" +
                                    "ot; local compilation required," +
                                    " excluded from formal gates.",
                            )}
                        </p>
                    )}
                    <Button
                        pendingLabel={pending === "export" ? tx("Operation in progress") : undefined}
                        disabled={
                            busy ||
                            !mayUseVersion ||
                            !mayUseEnvironmentVersion ||
                            !environmentOptions.some((row) => row.id === environment) ||
                            !environmentChoices.some((row) => row.id === environmentVersion) ||
                            (kind === "CASE"
                                ? !basket.length
                                : !items.some((row) => row.id === resource) ||
                                  (kind === "SUITE" && !versionChoices.some((row) => row.id === version)))
                        }
                        onClick={() => void exportBundle()}
                    >
                        {tx("导出签名包 / Export signed bundle")}
                    </Button>
                    <BundleControls label={tx("更多资源 / More resources")} query={list} />
                    <h2>{tx("已导出 / Exports")}</h2>
                    {exported?.map((b) => (
                        <article key={b.id}>
                            <p>
                                <UuidText>{b.id}</UuidText> · {b.validationStatus} ·{" "}
                                <time dateTime={b.createdAt}>{timestamp(b.createdAt)}</time>
                            </p>
                            <Button
                                tone="secondary"
                                disabled={busy}
                                pendingLabel={
                                    typeof pending === "object" && pending.download === b.id
                                        ? tx("Operation in progress")
                                        : undefined
                                }
                                onClick={() => void download(b.id)}
                            >
                                {tx("下载 / Download")}
                            </Button>
                        </article>
                    ))}
                    {exported?.length === 0 && <p>{tx("暂无离线包 / No bundles")}</p>}
                    <BundleControls label={tx("更多离线包 / More bundles")} query={bundles} />
                </>
            )}
        </section>
    );
}

/**
 * Keep the submitted page for a retry, but never display a failed query's previous page count.
 */
function BundleControls({
    label,
    query,
}: {
    label: string;
    query: { view: CollectionView; error: Error | null; isFetching: boolean; refetch: () => Promise<unknown> };
}) {
    const controls = useRef<HTMLDivElement>(null);
    const { error, isFetching, view } = query;
    return (
        <div ref={controls}>
            {error && (
                <ErrorState
                    error={error}
                    retry={() => {
                        controls.current?.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
                        if (!isFetching) void query.refetch();
                    }}
                />
            )}
            <CollectionControls
                label={label}
                view={error ? { ...view, page: 1, pageCount: 1 } : view}
                busy={isFetching || !!error}
            />
        </div>
    );
}
