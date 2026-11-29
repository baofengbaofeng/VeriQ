import { useCollectionPage, useSelectedOptions, CollectionControls } from "../../collection-page";
import { useContext, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { ApiError, request } from "../../api";
import { Auth } from "../../auth-context";
import { Field } from "../../components";
import { useOperationFeedback } from "../../operation-feedback";
import {
    readCollection,
    importFingerprint,
    importSample,
    loadSamplePackage,
    SampleImportError,
    targetOrigin,
} from "./importer";
import { exampleTranslationOptions } from "./i18n";
import { readProgress, writeProgress } from "./progress";
import type { ImportEvent, ImportOptions, ImportProgress, ImportSecrets, SamplePackage, Schemas } from "./types";

/**
 * 宿主传入当前员工已选择的Workspace，成功后仅收到真实空间和计划标识；新空间可先单独创建供用户授权Runtime，组件不替宿主
 * 修改全局选择或隐式授予任何设备信任和凭据权限。
 */
export interface SampleWorkspaceWizardProps {
    workspaceId?: string;
    onWorkspaceCreated?: (id: string) => void;
    onComplete?: (result: { workspaceId: string; planId: string }) => void;
    onClose?: () => void;
}

type PublicForm = Omit<ImportOptions, "workspaceId">;
type TextField = Exclude<keyof PublicForm, "validationTimeout">;
type FailureDetails = { key: string; code?: string; requestId?: string };
const initialForm: PublicForm = {
    baseURL: "http://127.0.0.1:8090",
    apiBaseURL: "http://127.0.0.1:8090",
    fixtureBaseURL: "http://127.0.0.1:8090",
    buildSha: "development",
    locale: "en-US",
    timezone: "UTC",
    roleKey: "editor",
    businessIdentity: "editor",
    fixtureIdentity: "fixture-service",
    businessRef: "demo_business",
    fixtureRef: "demo_fixture",
    runtimeId: "",
    validationTimeout: 300,
};
const noSecrets: ImportSecrets = {
    businessToken: "",
    fixtureToken: "",
    businessVersion: "",
    fixtureVersion: "",
    adapterVersion: "",
};

/**
 * 示例读取和用户提交共用安全诊断字段，错误只显示固定本地化文案、服务错误码和请求标识，避免带出凭据正文。
 */
function failureDetails(failure: unknown): FailureDetails {
    if (failure instanceof SampleImportError) return { key: failure.message };
    if (failure instanceof ApiError) return { key: "UNKNOWN", code: failure.code, requestId: failure.requestId };
    return { key: "UNKNOWN" };
}

/**
 * 真实示例向导从已安装包API读取DSL，通过当前员工Cookie/CSRF传输依次创建草稿、等待编译、读取回执并发布，所有取消和失败
 * 保留已接受的远端事实，绝不在前端合成成功作业或静态报告。token只存在短命表单和当前请求闭包，
 * 不进入Query缓存或恢复文件。账号或Workspace变化时终止旧请求并清空秘密，旧响应不能写入新空间。局部取消不等于远端Job取
 * 消，UI明确提示可按相同参数恢复。
 */
/**
 * 两种身份的凭据各自拥有独立的页码和选择范围，已选版本离开当前页时单独核对对应的授权摘要。
 */
function useCredentialOptions(
    workspaceId: string,
    identityId: string,
    selected: string,
    reload: number,
    enabled: boolean,
) {
    const path = "/workspaces/" + workspaceId + "/credentials";
    const query = useCollectionPage({
        queryKey: ["workspace", workspaceId, "sample-credentials", identityId, reload],
        queryFn: ({ pageParam, signal }) =>
            readCollection<Schemas["CredentialDTO"]>(path, { ...pageParam, identityId, revoked: false }, signal),
        enabled: enabled && !!identityId,
    });
    const rows = useSelectedOptions(
        ["workspace", workspaceId, "sample-credential", identityId],
        [selected],
        query.data?.items ?? [],
        (row) => row.versionId,
        async (versionId, signal) =>
            (
                await readCollection<Schemas["CredentialDTO"]>(
                    path,
                    { versionId, identityId, revoked: false, size: 1 },
                    signal,
                )
            ).items[0],
    );
    return { ...query, rows };
}

function SampleWorkspaceWizardSession({
    workspaceId,
    onWorkspaceCreated,
    onComplete,
    onClose,
}: SampleWorkspaceWizardProps) {
    const { user } = useContext(Auth);
    const { t } = useTranslation("examples", exampleTranslationOptions);
    const feedback = useOperationFeedback();
    const [sample, setSample] = useState<SamplePackage | null>(null);
    const [currentWorkspace, setCurrentWorkspace] = useState(workspaceId ?? "");
    const [workspaceKey, setWorkspaceKey] = useState("veriq-demo");
    const [workspaceName, setWorkspaceName] = useState("VeriQ employee example");
    const [form, setForm] = useState<PublicForm>(initialForm);
    const [secrets, setSecrets] = useState<ImportSecrets>(noSecrets);
    const [events, setEvents] = useState<ImportEvent[]>([]);
    const [error, setError] = useState<FailureDetails | null>(null);
    const [running, setRunning] = useState(false);
    const [stopped, setStopped] = useState(false);
    const [complete, setComplete] = useState(false);
    const [completedPlan, setCompletedPlan] = useState("");
    const [storageWarning, setStorageWarning] = useState(false);
    const [reload, setReload] = useState(0);
    const active = useRef<AbortController | null>(null);
    const memory = useRef<ImportProgress | null>(null);
    const storageKey = user && currentWorkspace ? `veriq:sample-import:${user.id}:${currentWorkspace}` : "";

    const failureContent = (result: FailureDetails) => (
        <>
            <p>{t("error")}</p>
            <p>{t(`errors.${result.key}`, { defaultValue: t("errors.UNKNOWN") })}</p>
            {result.code && <code>{result.code}</code>}
            {result.requestId && <code>{result.requestId}</code>}
        </>
    );
    useEffect(() => {
        active.current?.abort();
        setCurrentWorkspace(workspaceId ?? "");
        setSecrets({ ...noSecrets });
        setEvents([]);
        setRunning(false);
        setComplete(false);
        memory.current = null;
        return () => {
            active.current?.abort();
        };
    }, [workspaceId]);
    useEffect(() => {
        if (!user) return;
        const controller = new AbortController();
        void loadSamplePackage(controller.signal)
            .then((value) => {
                if (!controller.signal.aborted) setSample(value);
            })
            .catch((failure: unknown) => {
                if (!controller.signal.aborted) setError(failureDetails(failure));
            });
        return () => controller.abort();
    }, [user]);
    const base = "/workspaces/" + currentWorkspace;
    const enabled = !!user && !!currentWorkspace;
    const business = useCredentialOptions(
        currentWorkspace,
        form.businessIdentity,
        secrets.businessVersion ?? "",
        reload,
        enabled,
    );
    const fixture = useCredentialOptions(
        currentWorkspace,
        form.fixtureIdentity,
        secrets.fixtureVersion ?? "",
        reload,
        enabled,
    );
    const adapters = useCollectionPage({
        queryKey: ["workspace", currentWorkspace, "sample-adapters", reload],
        queryFn: ({ pageParam, signal }) =>
            readCollection<Schemas["AuthAdapterDTO"]>(
                base + "/auth-adapters",
                { ...pageParam, revoked: false, kind: "HTTP_BEARER" },
                signal,
            ),
        enabled,
    });
    const runtimes = useCollectionPage({
        queryKey: ["workspace", currentWorkspace, "sample-runtimes", reload],
        queryFn: ({ pageParam, signal }) =>
            readCollection<Schemas["RuntimeDTO"]>(base + "/runtimes", pageParam, signal),
        enabled,
    });
    const adapterChoices = useSelectedOptions(
        ["workspace", currentWorkspace, "sample-adapter"],
        [secrets.adapterVersion ?? ""],
        adapters.data?.items ?? [],
        (row) => row.versionId,
        async (versionId, signal) =>
            (
                await readCollection<Schemas["AuthAdapterDTO"]>(
                    base + "/auth-adapters",
                    { versionId, kind: "HTTP_BEARER", revoked: false, size: 1 },
                    signal,
                )
            ).items[0],
    );
    const runtimeChoices = useSelectedOptions(
        ["workspace", currentWorkspace, "sample-runtime"],
        [form.runtimeId],
        runtimes.data?.items ?? [],
        (row) => row.id,
        (id, signal) =>
            request<Schemas["RuntimeDTO"]>(base + "/runtimes/" + encodeURIComponent(id), "GET", undefined, signal),
    );
    const metadataError = adapters.error ?? runtimes.error ?? business.error ?? fixture.error;
    async function createWorkspace() {
        if (running) return;
        const controller = new AbortController();
        active.current = controller;
        setRunning(true);
        setError(null);
        try {
            const existing = (
                await readCollection<Schemas["WorkspaceDTO"]>("/workspaces", { key: workspaceKey }, controller.signal)
            ).items.find((item) => item.key === workspaceKey);
            const workspace =
                existing ??
                (await request<Schemas["WorkspaceDTO"]>(
                    "/workspaces",
                    "POST",
                    { key: workspaceKey, name: workspaceName },
                    controller.signal,
                ));
            controller.signal.throwIfAborted();
            setCurrentWorkspace(workspace.id);
            onWorkspaceCreated?.(workspace.id);
            feedback.showSuccess(t(existing ? "workspaceOpened" : "workspaceCreated"));
        } catch (failure) {
            if (!controller.signal.aborted) feedback.showFailure(failureContent(failureDetails(failure)));
        } finally {
            if (active.current === controller) {
                active.current = null;
                setRunning(false);
            }
        }
    }
    async function start() {
        if (!sample || !user || running) return;
        const controller = new AbortController();
        active.current = controller;
        setRunning(true);
        setStopped(false);
        setComplete(false);
        setError(null);
        setStorageWarning(false);
        // 提交时立即清空页面令牌字段，异步请求仅保留本次所需的短命副本；恢复状态保存精确UUID和公开选择，明文不会因页面
        // 刷新、列表重取或错误通知被序列化。
        // 对于响应丢失的创建请求，不自动猜测密钥版本；用户可重新读取元数据并显式选择。
        // 已接受作业在本地停止后仍可能继续，重新进入会读取真实资源版本和相同校验键。
        // 配置指纹覆盖来源清单与环境，不能把旧回执套用到被修改的目标或角色。
        const shortLived = { ...secrets };
        setSecrets((value) => ({ ...value, businessToken: "", fixtureToken: "" }));
        try {
            if (!currentWorkspace) throw new SampleImportError("WORKSPACE_REQUIRED");
            if (shortLived.businessToken && shortLived.businessToken === shortLived.fixtureToken)
                throw new SampleImportError("CREDENTIAL_INPUT_INVALID");
            const options: ImportOptions = {
                ...form,
                workspaceId: currentWorkspace,
                baseURL: targetOrigin(form.baseURL),
                apiBaseURL: targetOrigin(form.apiBaseURL),
                fixtureBaseURL: targetOrigin(form.fixtureBaseURL),
            };
            if (
                !/^[A-Za-z_][A-Za-z0-9_.-]{0,79}$/.test(options.roleKey) ||
                ![options.businessRef, options.fixtureRef].every((value) =>
                    /^[A-Za-z_][A-Za-z0-9_-]{0,159}$/.test(value),
                ) ||
                options.businessRef === options.fixtureRef ||
                !options.businessIdentity ||
                !options.fixtureIdentity ||
                !options.buildSha ||
                !options.locale ||
                !options.timezone ||
                !Number.isInteger(options.validationTimeout) ||
                options.validationTimeout < 1 ||
                options.validationTimeout > 3600
            )
                throw new SampleImportError("CONFIG_INVALID");
            try {
                new Intl.DateTimeFormat(options.locale, { timeZone: options.timezone });
            } catch {
                throw new SampleImportError("CONFIG_INVALID");
            }
            let progress = memory.current;
            if (!progress) {
                try {
                    progress = readProgress(storageKey, currentWorkspace);
                } catch {
                    setStorageWarning(true);
                }
            }
            progress ??= {
                fingerprint: importFingerprint(options, sample),
                workspaceId: currentWorkspace,
                versions: {},
            };
            memory.current = progress;
            const result = await importSample(
                sample,
                options,
                shortLived,
                progress,
                controller.signal,
                (next) => {
                    memory.current = next;
                    try {
                        writeProgress(storageKey, next);
                    } catch {
                        setStorageWarning(true);
                    }
                },
                (event) => {
                    controller.signal.throwIfAborted();
                    setEvents((previous) => [
                        ...previous.filter((item) => item.asset !== event.asset || item.phase !== event.phase),
                        event,
                    ]);
                },
            );
            controller.signal.throwIfAborted();
            setCompletedPlan(result.planId);
            setComplete(true);
            feedback.showSuccess(t("finished"));
            onComplete?.(result);
        } catch (failure) {
            if (controller.signal.aborted) {
                if (active.current === controller) setStopped(true);
            } else feedback.showFailure(failureContent(failureDetails(failure)));
        } finally {
            shortLived.businessToken = "";
            shortLived.fixtureToken = "";
            if (active.current === controller) {
                active.current = null;
                setRunning(false);
            }
        }
    }
    const field = (name: TextField, label: string) => (
        <Field label={t(label)} required>
            <input
                value={form[name]}
                onChange={(event) => setForm((value) => ({ ...value, [name]: event.target.value }))}
                required
            />
        </Field>
    );
    const credentialSelector = (kind: "business" | "fixture") => {
        const version = kind === "business" ? "businessVersion" : "fixtureVersion";
        const reference = kind === "business" ? "businessRef" : "fixtureRef";
        const query = kind === "business" ? business : fixture;
        const credentials = query.rows;
        return (
            <>
                <label>
                    {t(version)}
                    <select
                        value={secrets[version]}
                        onChange={(event) => {
                            const selected = credentials.find((item) => item.versionId === event.target.value);
                            setSecrets((value) => ({ ...value, [version]: event.target.value }));
                            if (selected) setForm((value) => ({ ...value, [reference]: selected.secretRef }));
                        }}
                    >
                        <option value="">{t("newCredential")}</option>
                        {credentials.map((item, index) => (
                            <option key={item.versionId} value={item.versionId}>
                                {item.secretRef} ({index + 1})
                            </option>
                        ))}
                    </select>
                </label>
                <CollectionControls label={t(version)} view={query.view} />
            </>
        );
    };
    if (!user) return null;
    return (
        <section aria-labelledby="sample-wizard-title">
            <h2 id="sample-wizard-title" tabIndex={-1}>
                {t("title")}
            </h2>
            <p>{t("summary")}</p>
            {!sample && <p role="status">{t("load")}</p>}
            {sample && (
                <p>
                    {t("source")}: {Object.keys(sample.sourceInventory).length}
                </p>
            )}
            {metadataError && <div role="alert">{failureContent(failureDetails(metadataError))}</div>}
            {error && <div role="alert">{failureContent(error)}</div>}
            {storageWarning && <p role="status">{t("errors.STORAGE_UNAVAILABLE")}</p>}
            <button
                type="button"
                disabled={running}
                onClick={() => {
                    setError(null);
                    setReload((value) => value + 1);
                }}
            >
                {t("reloadMetadata")}
            </button>
            <fieldset disabled={running}>
                <legend>{t("workspace")}</legend>
                {currentWorkspace ? (
                    <p>
                        <code>{currentWorkspace}</code>
                    </p>
                ) : (
                    <>
                        <label>
                            {t("workspaceKey")}
                            <input value={workspaceKey} onChange={(event) => setWorkspaceKey(event.target.value)} />
                        </label>
                        <label>
                            {t("workspaceName")}
                            <input value={workspaceName} onChange={(event) => setWorkspaceName(event.target.value)} />
                        </label>
                        <button type="button" onClick={() => void createWorkspace()}>
                            {t("createWorkspace")}
                        </button>
                    </>
                )}
            </fieldset>
            <form
                onSubmit={(event) => {
                    event.preventDefault();
                    void start();
                }}
                autoComplete="off"
            >
                <fieldset disabled={running}>
                    <legend>{t("target")}</legend>
                    {field("baseURL", "baseURL")}
                    {field("apiBaseURL", "apiURL")}
                    {field("fixtureBaseURL", "fixtureURL")}
                    {field("buildSha", "build")}
                    {field("locale", "locale")}
                    {field("timezone", "timezone")}
                    {field("roleKey", "role")}
                    {field("businessIdentity", "businessIdentity")}
                    {field("fixtureIdentity", "fixtureIdentity")}
                </fieldset>
                <fieldset disabled={running || !currentWorkspace}>
                    <legend>{t("credentials")}</legend>
                    <p>{t("tokenHelp")}</p>
                    <label>
                        {t("adapter")}
                        <select
                            value={secrets.adapterVersion}
                            onChange={(event) =>
                                setSecrets((value) => ({
                                    ...value,
                                    adapterVersion: event.target.value,
                                }))
                            }
                        >
                            <option value="">{t("newAdapter")}</option>
                            {adapterChoices.map((item, index) => (
                                <option key={item.versionId} value={item.versionId}>
                                    HTTP_BEARER ({index + 1})
                                </option>
                            ))}
                        </select>
                    </label>
                    <CollectionControls label={t("adapter")} view={adapters.view} />
                    {field("businessRef", "businessRef")}
                    {credentialSelector("business")}
                    <label>
                        {t("businessToken")}
                        <input
                            type="password"
                            value={secrets.businessToken}
                            autoComplete="new-password"
                            onChange={(event) =>
                                setSecrets((value) => ({
                                    ...value,
                                    businessToken: event.target.value,
                                }))
                            }
                        />
                    </label>
                    {field("fixtureRef", "fixtureRef")}
                    {credentialSelector("fixture")}
                    <label>
                        {t("fixtureToken")}
                        <input
                            type="password"
                            value={secrets.fixtureToken}
                            autoComplete="new-password"
                            onChange={(event) =>
                                setSecrets((value) => ({
                                    ...value,
                                    fixtureToken: event.target.value,
                                }))
                            }
                        />
                    </label>
                    <CollectionControls label={t("runtime")} view={runtimes.view} />
                    <Field label={t("runtime")} hint={t("runtimeHelp")} required>
                        <select
                            required
                            value={form.runtimeId}
                            onChange={(event) => setForm((value) => ({ ...value, runtimeId: event.target.value }))}
                        >
                            <option value="">{t("selectRuntime")}</option>
                            {runtimeChoices.map((item) => (
                                <option
                                    key={item.id}
                                    value={item.id}
                                    disabled={
                                        item.status !== "ONLINE" ||
                                        item.trustStatus !== "MANAGED" ||
                                        !item.allowCredentialDelivery
                                    }
                                >
                                    {item.name} / {item.status} / {item.trustStatus}
                                </option>
                            ))}
                        </select>
                    </Field>
                    <Field label={t("timeout")} required>
                        <input
                            type="number"
                            aria-required="true"
                            min={1}
                            max={3600}
                            value={form.validationTimeout}
                            onChange={(event) =>
                                setForm((value) => ({
                                    ...value,
                                    validationTimeout: Number(event.target.value),
                                }))
                            }
                        />
                    </Field>
                </fieldset>
                <button type="submit" disabled={running || !sample || !currentWorkspace}>
                    {t("start")}
                </button>
            </form>
            {running && (
                <button type="button" onClick={() => active.current?.abort()}>
                    {t("stop")}
                </button>
            )}
            {stopped && <p role="status">{t("stopped")}</p>}
            <ol aria-label={t("progress")} aria-live="polite">
                {events.map((event) => (
                    <li key={`${event.phase}:${event.asset ?? ""}`}>
                        {`${t(event.phase === "plan" ? "planPhase" : event.phase)} ${event.asset ?? ""}` +
                            ` ${event.state ?? ""} ${event.waitReason ?? ""}`}{" "}
                        {event.jobId && <code>{event.jobId}</code>}
                    </li>
                ))}
            </ol>
            {complete && (
                <p role="status">
                    {t("finished")}{" "}
                    <Link
                        to={
                            `/execution-plans?workspaceId=${encodeURIComponent(currentWorkspace)}&planId=` +
                            `${encodeURIComponent(completedPlan)}`
                        }
                    >
                        {t("plan")}
                    </Link>
                </p>
            )}
            <button
                type="button"
                disabled={running}
                onClick={() => {
                    memory.current = null;
                    try {
                        sessionStorage.removeItem(storageKey);
                    } catch {
                        setStorageWarning(true);
                    }
                    setEvents([]);
                    setComplete(false);
                }}
            >
                {t("clear")}
            </button>
            <p>{t("resetHelp")}</p>
            {onClose && (
                <button
                    type="button"
                    onClick={() => {
                        active.current?.abort();
                        setSecrets({ ...noSecrets });
                        onClose();
                    }}
                >
                    {t("close")}
                </button>
            )}
        </section>
    );
}

/**
 * 员工身份和当前Workspace共同作为向导实例键，宿主即使没有显式key也会在作用域变化时卸载所有秘密字段和请求控制器，旧异步
 * 完成不能污染新员工或新空间的进度与错误提示。
 */
export function SampleWorkspaceWizard(props: SampleWorkspaceWizardProps) {
    const { user } = useContext(Auth);
    if (!user) return null;
    return <SampleWorkspaceWizardSession key={`${user.id}:${props.workspaceId ?? ""}`} {...props} />;
}
