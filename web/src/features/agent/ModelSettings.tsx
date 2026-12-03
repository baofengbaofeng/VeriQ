/**
 * 工作区对话的模型设置由服务端解析。顶栏按钮与生效状态由 AgentModelControls 持有，只读详情与编辑表单以弹窗呈现，
 * 避免占用对话首屏；保存与读取仍共用同一份设置缓存。
 */
import { hasWorkspacePermission } from "../workspaces/workspace-access";
import { useCallback, useId, useLayoutEffect, useMemo, useState, type FormEvent } from "react";
import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { FormDialog } from "../../components/FormDialog";
import { tx } from "../../i18n/locale";
import icons from "../../styles/admin-icons.svg?no-inline";
import type { Workspace } from "../workspaces/adapters";
import { Button, Field } from "../../components";
import { ProviderCombobox } from "./ProviderCombobox";
import type { AiAdapter } from "../ai/adapters";
import { agentErrorCode, agentWorkspaceReadDenied, type AgentSchemas, type CloudAgentAdapter } from "./adapters";
import { AgentError, agentOperationError, agentProblem } from "./feedback";
import { useOperationFeedback } from "../../components/operation-feedback";
import { useRequestLifetime } from "../../transport/request-lifetime";
import {
    useAgentWorkspaceReadAccess,
    type AgentWorkspaceRead,
    type AgentWorkspaceReadAccess,
} from "./sessions/workspace-read-access";

type Settings = AgentSchemas["AgentSettingsWrite"];
type SettingsDTO = AgentSchemas["AgentSettingsDTO"];
const labels = { READY: "Ready", UNAVAILABLE: "Unavailable", UNCONFIGURED: "Unconfigured" };

/**
 * 工作区对话的模型设置读取由服务端解析，模型状态与选择标识共享给会话视图与顶栏入口，二者读取同一份缓存。
 */
export function useAgentSettings(
    workspace: Workspace,
    owner: string,
    adapter: CloudAgentAdapter,
    signal: AbortSignal,
    onWorkspaceReadDenied: (error: unknown) => void,
) {
    const key = ["workspace", workspace.id, "agent", owner, "settings"];
    const settings = useQuery({
        queryKey: key,
        queryFn: async ({ signal: request }) => {
            const active = AbortSignal.any([signal, request]);
            const current = await adapter.settings(active);
            active.throwIfAborted();
            return current;
        },
    });
    /**
     * 同一设置查询会被顶栏与正文去重执行，每个观察者仍须独立交付已确认的读拒绝，不能依赖实际执行的请求回调。
     * 新代恢复等待本次挂载后的读取结果，旧缓存错误不能提前撤销新一代。
     */
    useLayoutEffect(() => {
        if (!signal.aborted && settings.isFetchedAfterMount && agentWorkspaceReadDenied(settings.error))
            onWorkspaceReadDenied(settings.error);
    }, [settings.error, settings.isFetchedAfterMount, signal, onWorkspaceReadDenied]);
    return { key, settings };
}

/**
 * 弹窗内的模型设置内容：普通成员看到只读详情，管理成员可编辑默认与专用两个独立选择；保存由服务端验证并写回缓存。
 */
function ModelSettings({ signal: parent, ...props }: ModelSettingsProps) {
    const signal = useRequestLifetime(parent)?.signal;
    return signal ? <ModelSettingsForm {...props} signal={signal} /> : null;
}

type ModelSettingsProps = {
    workspace: Workspace;
    owner: string;
    adapter: CloudAgentAdapter;
    providers: Pick<AiAdapter, "providers" | "provider">;
    signal: AbortSignal;
    onSaved?: () => void;
    settings: UseQueryResult<SettingsDTO>;
    settingsKey: string[];
};

function ModelSettingsForm({
    workspace,
    owner,
    adapter,
    providers,
    signal,
    onSaved = () => {},
    settings,
    settingsKey,
}: ModelSettingsProps) {
    const manage = !workspace.archived && hasWorkspacePermission(workspace, "manage_workspace");
    const defaultField = useId();
    const conversationField = useId();
    const { showPending } = useOperationFeedback();
    const [draft, setDraft] = useState<Settings>();
    const [saving, setSaving] = useState(false);
    const cache = useQueryClient();
    const providerScope = ["workspace", workspace.id, "agent", owner];
    const current = settings.data;
    const choice = draft ?? {
        defaultProviderId: current?.defaultProviderId ?? null,
        agentProviderId: current?.agentProviderId ?? null,
    };

    // 仅当前工作区仍拥有写入时发布结果。重新读取时采用回传的权威状态，并清理已成功提交的编辑草稿。
    async function save(event: FormEvent) {
        event.preventDefault();
        if (!manage || saving || !current || !draft) return;
        const trigger = (event.nativeEvent as SubmitEvent).submitter ?? document.activeElement;
        if (!(trigger instanceof HTMLElement)) return;
        const feedback = showPending(tx("Working…"), { trigger, onClose: () => {}, dismissible: false });
        const dismiss = () => feedback.dismiss();
        signal.addEventListener("abort", dismiss, { once: true });
        setSaving(true);
        try {
            const updated = await adapter.saveSettings(draft, signal);
            const canApply = () => {
                const state = cache.getQueryState<SettingsDTO>(settingsKey);
                return !signal.aborted && !!state?.data && !agentWorkspaceReadDenied(state.error);
            };
            if (!canApply()) {
                feedback.dismiss();
                return;
            }
            await cache.cancelQueries({ queryKey: settingsKey, exact: true });
            if (!canApply()) {
                feedback.dismiss();
                return;
            }
            cache.setQueryData(settingsKey, updated);
            setDraft(undefined);
            feedback.complete("success", tx("Model settings saved"), undefined, onSaved);
        } catch (failure) {
            if (!signal.aborted) {
                if (agentErrorCode(failure) !== "AUTHENTICATION_REQUIRED") {
                    feedback.complete("failure", agentOperationError(failure));
                }
                // 写入拒绝不必然撤销读取。宿主认证失败也经过同一授权读取，避免弹窗持有不同的失效边界。
                if (agentErrorCode(failure) === "AUTHENTICATION_REQUIRED") feedback.dismiss();
                if (agentWorkspaceReadDenied(failure)) {
                    void settings.refetch();
                }
            }
        } finally {
            signal.removeEventListener("abort", dismiss);
            if (!signal.aborted) setSaving(false);
        }
    }

    return (
        <div className="vq-agent-dialog-body">
            <AgentError error={settings.error} retry={() => void settings.refetch()} />
            {current?.errorCode && <p role="status">{agentProblem(current.errorCode)}</p>}
            {!manage && (
                <dl>
                    <dt>{tx("Workspace default provider")}</dt>
                    <dd>{current?.defaultProviderId ?? tx("No default provider")}</dd>
                    <dt>{tx("Conversation provider")}</dt>
                    <dd>{current?.agentProviderId ?? tx("Inherit workspace default")}</dd>
                </dl>
            )}
            {manage && (
                <form className="vq-agent-settings" onSubmit={(event) => void save(event)}>
                    <Field
                        label={tx("Workspace default provider")}
                        htmlFor={defaultField}
                        hint={tx("Workspace default provider guidance")}
                        required
                    >
                        <ProviderCombobox
                            id={defaultField}
                            scope={providerScope}
                            providers={providers}
                            signal={signal}
                            value={choice.defaultProviderId}
                            emptyLabel={tx("No default provider")}
                            disabled={!current || saving}
                            onChange={(defaultProviderId) => setDraft({ ...choice, defaultProviderId })}
                        />
                    </Field>
                    <Field
                        label={tx("Conversation provider")}
                        htmlFor={conversationField}
                        hint={tx("Conversation provider guidance")}
                        required
                    >
                        <ProviderCombobox
                            id={conversationField}
                            scope={providerScope}
                            providers={providers}
                            signal={signal}
                            value={choice.agentProviderId}
                            emptyLabel={tx("Inherit workspace default")}
                            disabled={!current || saving}
                            onChange={(agentProviderId) => setDraft({ ...choice, agentProviderId })}
                        />
                    </Field>
                    <div className="vq-agent-toolbar">
                        <Button
                            type="submit"
                            tone="primary"
                            className="vq-agent-save"
                            disabled={!current || !draft || saving}
                        >
                            {tx("Save model settings")}
                        </Button>
                    </div>
                </form>
            )}
        </div>
    );
}

/**
 * 顶栏的模型设置入口：按钮与当前生效状态并排，点击后以弹窗展示 ModelSettings。未选工作区时由宿主条件渲染。
 */
export function AgentModelControls({
    workspace,
    owner,
    adapter,
    providers,
    signal: parentSignal,
}: {
    workspace: Workspace;
    owner: string;
    adapter: CloudAgentAdapter;
    providers: Pick<AiAdapter, "providers" | "provider">;
    signal?: AbortSignal;
}) {
    const signal = useRequestLifetime(parentSignal)?.signal;
    const { access, read } = useAgentWorkspaceReadAccess(workspace.id, owner, parentSignal);
    if (!signal) return null;
    if (read.status === "denied") return <ModelSettingsTrigger disabled />;
    return (
        <AgentModelControlsView
            key={JSON.stringify([owner, workspace.id])}
            workspace={workspace}
            owner={owner}
            adapter={adapter}
            providers={providers}
            parentSignal={signal}
            access={access}
            read={read}
        />
    );
}

function AgentModelControlsView({
    workspace,
    owner,
    adapter,
    providers,
    parentSignal,
    access,
    read,
}: {
    workspace: Workspace;
    owner: string;
    adapter: CloudAgentAdapter;
    providers: Pick<AiAdapter, "providers" | "provider">;
    parentSignal: AbortSignal;
    access: AgentWorkspaceReadAccess;
    read: Extract<AgentWorkspaceRead, { status: "allowed" }>;
}) {
    const signal = useMemo(() => AbortSignal.any([parentSignal, read.controller.signal]), [parentSignal, read]);
    const onWorkspaceReadDenied = useCallback(
        (failure: unknown) => {
            if (!signal.aborted) access.deny(read, failure);
        },
        [access, read, signal],
    );
    const { key: settingsKey, settings } = useAgentSettings(workspace, owner, adapter, signal, onWorkspaceReadDenied);
    const [open, setOpen] = useState(false);
    const readDenied = agentWorkspaceReadDenied(settings.error);
    const current = readDenied ? undefined : settings.data;
    // 共享读取已明确拒绝时关闭当前设置编辑器，正文各自撤销私有状态；恢复继续使用原查询和工作区重试边界。
    useLayoutEffect(() => {
        if (readDenied) setOpen(false);
    }, [readDenied]);
    return (
        <>
            <ModelSettingsTrigger disabled={readDenied} onClick={() => setOpen(true)} />
            {current && (
                <span className="vq-agent-model-state">
                    <strong className="vq-agent-status" data-status={current.providerStatus}>
                        {tx(labels[current.providerStatus])}
                    </strong>
                    {current.agentProviderId ? tx("Uses conversation provider") : tx("Inherits workspace default")}
                </span>
            )}
            <FormDialog open={open && !readDenied} onOpenChange={setOpen} title={tx("Model settings")}>
                {open &&
                    !readDenied &&
                    (current ? (
                        <ModelSettings
                            workspace={workspace}
                            owner={owner}
                            adapter={adapter}
                            providers={providers}
                            signal={signal}
                            onSaved={() => setOpen(false)}
                            settings={settings}
                            settingsKey={settingsKey}
                        />
                    ) : (
                        <div className="vq-agent-dialog-body">
                            <AgentError error={settings.error} retry={() => void settings.refetch()} />
                            {settings.isPending && <p role="status">{tx("Loading VeriQ…")}</p>}
                        </div>
                    ))}
            </FormDialog>
        </>
    );
}

/**
 * 读取被拒绝时保留同一个顶栏设置按钮并禁用交互，调用方同时卸载工作区的模型状态与设置表单。
 */
function ModelSettingsTrigger({ disabled, onClick }: { disabled: boolean; onClick?: () => void }) {
    return (
        <button
            type="button"
            className="vq-sheet-size-toggle"
            aria-label={tx("Model settings")}
            title={tx("Model settings")}
            disabled={disabled}
            onClick={onClick}
        >
            <svg aria-hidden="true" width="16" height="16">
                <use href={`${icons}#settings`} />
            </svg>
        </button>
    );
}
