/**
 * Each click re-obtains the form card from the turn saved for that employee; the host receives only the verified
 * internal target, and switching sessions or leaving the page cancels the wait.
 */
import { AgentRail } from "../sessions/AgentRail";
import { useContext, useLayoutEffect, useRef, useState } from "react";
import { useAppLocale } from "../../../i18n/locale";
import { Button } from "../../../components/Button";
import {
    authorizeWorkspaceForm,
    formLabel,
    isWorkspaceFormCard,
    type FormLauncher,
    type WorkspaceFormCard,
} from "../forms/workspace-forms";

export type { WorkspaceFormCard } from "../forms/workspace-forms";

export function CapabilityCard({
    card,
    workspaceId,
    sessionId,
    turnId,
    signal,
    launcher,
    authorize,
    onClose,
}: {
    card: WorkspaceFormCard;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    signal: AbortSignal;
    launcher: FormLauncher;
    authorize: (signal: AbortSignal) => Promise<WorkspaceFormCard>;
    onClose?: () => void;
}) {
    const rail = useContext(AgentRail);
    const { language } = useAppLocale();
    const pending = useRef<AbortController>();
    const [busy, setBusy] = useState(false);
    const [failed, setFailed] = useState(false);
    useLayoutEffect(() => () => pending.current?.abort(), []);
    if (!isWorkspaceFormCard(card) || card.workspaceId !== workspaceId || signal.aborted) return null;
    const label = formLabel(card.capability, language);
    if (!launcher.supports(card)) {
        const hint = language === "zh" ? "请在桌面端的 Agent 中打开。" : "Open this form in the desktop Agent.";
        return (
            <p>
                <strong>{label}</strong> {hint}
            </p>
        );
    }
    const href = rail && launcher.href?.({ workspaceId, sessionId, turnId, capability: card.capability });
    async function open(trigger: HTMLElement) {
        if (pending.current || signal.aborted) return;
        const controller = new AbortController();
        pending.current = controller;
        const active = AbortSignal.any([signal, controller.signal]);
        setBusy(true);
        setFailed(false);
        try {
            const current = await authorizeWorkspaceForm(card, workspaceId, active, () => authorize(active));
            if (!current || active.aborted || !launcher.supports(current)) return;
            const ref = { workspaceId, sessionId, turnId, capability: card.capability };
            launcher.open(
                ref,
                signal,
                () => {
                    if (!signal.aborted) onClose?.();
                },
                trigger,
            );
        } catch {
            if (!active.aborted) setFailed(true);
        } finally {
            pending.current = undefined;
            if (!active.aborted) setBusy(false);
        }
    }
    return (
        <>
            <div className="vq-agent-message-actions">
                {href ? (
                    <a
                        href={href}
                        className="vq-btn vq-btn-ghost"
                        aria-disabled={busy}
                        onClick={(event) => {
                            event.preventDefault();
                            void open(event.currentTarget);
                        }}
                    >
                        {label}
                    </a>
                ) : (
                    <Button tone="ghost" disabled={busy} onClick={(event) => void open(event.currentTarget)}>
                        {label}
                    </Button>
                )}
            </div>
            {failed && (
                <p role="alert">
                    {language === "zh"
                        ? "暂时无法打开此表单，请检查当前访问权限后重试。"
                        : "Unable to open the form. Check your access and try again."}
                </p>
            )}
        </>
    );
}
