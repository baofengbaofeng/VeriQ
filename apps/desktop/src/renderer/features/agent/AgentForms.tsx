/**
 * Desktop test conversations stay at the same mount position, and the form already re-checked by the server reuses the
 * ordinary domain view beside it, refreshing the original turn receipt on close.
 */
import { useCallback, useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import {
    AgentWorkspaceView,
    IconButton,
    NavigationIcon,
    DesktopManagementForm,
    canExportWorkspaceTable,
    canReadCloudEvidence,
    formLabel,
    ReportWorkspaceView,
    reportDatabaseAccess,
    ResourceWorkspaceView,
    scopeAgentFormSignal,
    type Workspace,
    type WorkspaceFormReference,
    type WorkspaceFormDestination,
} from "@veriq/web/desktop";
import type { cloudAdapters } from "../../ipc/adapters";
import { RetentionPanel } from "../settings/RetentionPanel";

type Destination = Extract<WorkspaceFormDestination, { platform: "desktop" }>;
type Form = {
    destination: Destination;
    reference: WorkspaceFormReference;
    mountId: number;
    signal: AbortSignal;
    controller: AbortController;
    onClose: () => void;
    opener: HTMLElement | null;
};
type AgentProps = ComponentProps<typeof AgentWorkspaceView>;
type Props = Pick<AgentProps, "owner" | "ownerName" | "navigate"> & {
    employeeId: string;
    parentSignal: AbortSignal;
    workspace: Workspace;
    adapters: ReturnType<typeof cloudAdapters>;
    language: "zh" | "en";
    localWorkspaceId: string | undefined;
    retentionUnavailable: boolean;
    onRetentionComplete: () => Promise<void>;
};

export function DesktopAgentForms({
    workspace,
    owner,
    ownerName = "",
    employeeId,
    navigate,
    parentSignal,
    adapters,
    language,
    localWorkspaceId,
    retentionUnavailable,
    onRetentionComplete,
}: Props) {
    const current = useRef<Form>();
    const mounts = useRef(0);
    const [form, setForm] = useState<Form>();
    const closeButton = useRef<HTMLButtonElement>(null);
    const close = useCallback((target: Form, refresh: boolean) => {
        if (current.current !== target) return;
        current.current = undefined;
        target.controller.abort();
        setForm(undefined);
        if (refresh) {
            target.onClose();
            if (target.opener?.isConnected) target.opener.focus();
        }
    }, []);
    useLayoutEffect(() => {
        if (!form) return;
        const leave = () => close(form, false);
        if (form.signal.aborted) return leave();
        form.signal.addEventListener("abort", leave, { once: true });
        const trigger = closeButton.current;
        const panel = trigger?.closest("aside");
        trigger?.focus({ preventScroll: true });
        // A narrow window places the form below the conversation. Its first render can be only
        // the header while access is checked, so reveal the fields when they arrive as well.
        const reveal = new ResizeObserver(() => {
            if (trigger && document.activeElement === trigger && trigger.getBoundingClientRect().top > innerHeight / 2)
                trigger.scrollIntoView({ block: "center" });
        });
        if (panel) reveal.observe(panel);
        return () => {
            reveal.disconnect();
            form.signal.removeEventListener("abort", leave);
        };
    }, [form, close]);
    useLayoutEffect(() => () => current.current?.controller.abort(), []);
    const launcher: NonNullable<AgentProps["formLauncher"]> = {
        platform: "desktop",
        open: (destination, ref, signal, onClose, trigger) => {
            if (
                parentSignal.aborted ||
                signal.aborted ||
                destination.platform !== "desktop" ||
                destination.workspaceId !== workspace.id ||
                ref.workspaceId !== workspace.id
            )
                return;
            // Authorizing the card temporarily disables its button, which can move focus to the document.
            const opener = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
            if (current.current) close(current.current, true);
            const controller = new AbortController();
            const active = scopeAgentFormSignal(
                AbortSignal.any([parentSignal, signal, controller.signal]),
                ref.turnId,
                ref.capability,
            );
            const next = {
                destination,
                reference: ref,
                mountId: ++mounts.current,
                signal: active,
                controller,
                opener,
                onClose,
            };
            current.current = next;
            setForm(next);
        },
    };
    const localMatches = localWorkspaceId === workspace.id;
    return (
        <div className={form ? "agent-native-layout agent-native-open" : "agent-native-layout"}>
            <AgentWorkspaceView
                workspace={workspace}
                owner={owner}
                ownerName={ownerName}
                adapter={adapters.conversation}
                providers={adapters.ai}
                reports={adapters.reports}
                parentSignal={parentSignal}
                formLauncher={launcher}
                navigate={navigate}
            />
            {form && !form.signal.aborted && (
                <aside className="agent-native-form" aria-labelledby="desktop-agent-form-title" key={form.mountId}>
                    <header className="agent-native-form-header">
                        <h3 id="desktop-agent-form-title">{formLabel(form.reference.capability, language)}</h3>
                        <IconButton
                            ref={closeButton}
                            aria-label={language === "zh" ? "关闭表单" : "Close form"}
                            onClick={() => close(form, true)}
                        >
                            <NavigationIcon name="close" />
                        </IconButton>
                    </header>
                    {form.destination.tab === "management" && (
                        <DesktopManagementForm
                            employeeId={employeeId}
                            href={form.destination.href}
                            reference={form.reference}
                            signal={form.signal}
                            reports={adapters.reports}
                        />
                    )}
                    {form.destination.tab === "resources" && (
                        <ResourceWorkspaceView
                            workspace={workspace}
                            adapter={adapters.resources}
                            fixedKind={form.destination.resourceKind}
                            signal={form.signal}
                        />
                    )}
                    {form.destination.tab === "reports" && (
                        <ReportWorkspaceView
                            adapter={adapters.reports}
                            signal={form.signal}
                            initialAuditOpen={form.reference.capability === "WORKSPACE_AUDIT"}
                            rawEvidenceAllowed={canReadCloudEvidence(workspace)}
                            databaseAccess={reportDatabaseAccess(workspace)}
                            allowTableExport={canExportWorkspaceTable(workspace)}
                        />
                    )}
                    {form.destination.tab === "settings" &&
                        (localMatches ? (
                            <RetentionPanel
                                workspaceId={workspace.id}
                                unavailable={retentionUnavailable}
                                onCompleted={onRetentionComplete}
                            />
                        ) : (
                            <p role="status">
                                {language === "zh"
                                    ? "请先将本机 Agent 切换到此工作区。"
                                    : "Select this workspace in the local Agent to manage its retention."}
                            </p>
                        ))}
                </aside>
            )}
        </div>
    );
}
