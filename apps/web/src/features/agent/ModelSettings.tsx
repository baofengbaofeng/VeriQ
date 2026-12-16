/**
 * The workspace conversation's model settings are resolved by the server. AgentModelControls owns the top-bar button
 * and effective status, while read-only details and the edit form appear in a dialog to avoid occupying the
 * conversation's first screen; saving and reading still share one settings cache.
 */
import { hasWorkspacePermission } from "../workspaces/workspace-access";
import { useCallback, useId, useLayoutEffect, useMemo, useState, type FormEvent } from "react";
import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { FormDialog } from "../../components/FormDialog";
import { Spinner } from "../../components/Spinner";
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
 * The workspace conversation's model settings read is resolved by the server; model status and selection IDs are
 * shared between the session view and the top-bar entry, both reading the same cache.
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
     * The same settings query is deduplicated between the top bar and body, but each observer must still deliver a
     * confirmed read denial independently and cannot rely on the callback of the request that actually ran.
     * A new generation's restore waits for the read result after this mount; an old cached error cannot revoke the new
     * generation early.
     */
    useLayoutEffect(() => {
        if (!signal.aborted && settings.isFetchedAfterMount && agentWorkspaceReadDenied(settings.error))
            onWorkspaceReadDenied(settings.error);
    }, [settings.error, settings.isFetchedAfterMount, signal, onWorkspaceReadDenied]);
    return { key, settings };
}

/**
 * Model settings content inside the dialog: ordinary members see read-only details, while managing members can edit
 * the two independent default and dedicated selections; the server validates saves and writes them back to the cache.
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

    // Publish results only while the current workspace still has write access. On re-read, adopt the returned
    // authoritative state and clear the edit draft that was successfully submitted.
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
                // A write denial does not necessarily revoke reads. Host authentication failure also passes through the
                // same authorized read, preventing the dialog from holding a different invalidation boundary.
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
            {current && (
                <p>{tx(current.agentProviderId ? "Uses conversation provider" : "Inherits workspace default")}</p>
            )}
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
 * The top bar's model settings entry: the button and current effective status sit side by side, and clicking opens
 * ModelSettings in a dialog. When no workspace is selected, the host conditionally renders it.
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
    // When the shared read is explicitly denied, close the current settings editor and let the body revoke its own
    // private state; restore continues to use the original query and workspace retry boundary.
    useLayoutEffect(() => {
        if (readDenied) setOpen(false);
    }, [readDenied]);
    return (
        <>
            <ModelSettingsTrigger
                disabled={readDenied}
                status={current?.providerStatus}
                onClick={() => setOpen(true)}
            />
            <FormDialog
                open={open && !readDenied}
                onOpenChange={setOpen}
                title={tx("Model settings")}
                description={tx("Choose which model the Agent uses for this workspace.")}
            >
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
                            {settings.isPending && <Spinner label={tx("Loading VeriQ…")} />}
                        </div>
                    ))}
            </FormDialog>
        </>
    );
}

/**
 * When the read is denied, keep the same top-bar settings button and disable interaction; the caller simultaneously
 * unmounts the workspace's model status and settings form.
 */
function ModelSettingsTrigger({
    disabled,
    status,
    onClick,
}: {
    disabled: boolean;
    status?: SettingsDTO["providerStatus"];
    onClick?: () => void;
}) {
    return (
        <Button
            className="vq-agent-model-trigger"
            tone="ghost"
            aria-label={tx("Model settings")}
            tooltip={tx("Model settings")}
            disabled={disabled}
            onClick={onClick}
        >
            <svg aria-hidden="true" width="16" height="16">
                <use href={`${icons}#settings`} />
            </svg>
            {status && <span className="vq-agent-status">{tx(labels[status])}</span>}
        </Button>
    );
}
