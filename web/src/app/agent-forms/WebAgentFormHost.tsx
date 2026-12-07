/**
 * Card forms stay in the current conversation route. Only an open form covered by the same turn and workspace
 * authorization can obtain a request signal carrying the operation source.
 */
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { scopeAgentFormSignal } from "../../transport/api";
import { useAppLocale } from "../../i18n/locale";
import { PinnedFormWorkspace } from "../../features/workspaces/WorkspaceContext";
import { PinnedFormDirectory } from "../../features/workspaces/WorkspaceDirectory";
import { Sheet } from "../../components";
import { InlineFormRouter } from "./InlineFormRouter";
import { formLabel, type FormLauncher, type WorkspaceFormReference } from "../../features/agent/forms/workspace-forms";
import { formDestination } from "./form-destination";
import "./inline-form.css";

type OpenPanel = {
    mountId: number;
    href: string;
    reference: WorkspaceFormReference;
    signal: AbortSignal;
    controller: AbortController;
    onClose: () => void;
    trigger: HTMLElement | null;
};

export function WebAgentFormHost({
    workspaceId,
    signal,
    children,
}: {
    workspaceId: string;
    signal?: AbortSignal;
    children: (launcher: FormLauncher) => ReactNode;
}) {
    const { language } = useAppLocale();
    const [panel, setPanel] = useState<OpenPanel>();
    const active = useRef<OpenPanel>();
    const mountId = useRef(0);
    const inlineForm = useRef<HTMLElement>(null);
    const launcher = useMemo<FormLauncher>(
        () => ({
            supports: (card) => !!formDestination(card, "web"),
            open(reference, source, onClose, trigger) {
                if (reference.workspaceId !== workspaceId || signal?.aborted || source.aborted) return;
                const expected = formDestination({ type: "OPEN_WORKSPACE_FORM", ...reference }, "web");
                if (expected?.platform !== "web") return;
                const previous = active.current;
                previous?.controller.abort();
                previous?.onClose();
                const controller = new AbortController();
                const lifetime = AbortSignal.any(
                    signal ? [controller.signal, signal, source] : [controller.signal, source],
                );
                const next = {
                    mountId: ++mountId.current,
                    href: expected.href,
                    reference,
                    controller,
                    onClose,
                    signal: scopeAgentFormSignal(lifetime, reference.turnId, reference.capability),
                    trigger: trigger ?? null,
                };
                active.current = next;
                setPanel(next);
            },
        }),
        [workspaceId, signal],
    );
    useLayoutEffect(
        () => () => {
            const current = active.current;
            active.current = undefined;
            current?.controller.abort();
        },
        [],
    );
    useLayoutEffect(() => {
        if (!panel) return;
        const retire = () => {
            if (active.current !== panel) return;
            active.current = undefined;
            setPanel(undefined);
        };
        if (panel.signal.aborted) retire();
        else {
            panel.signal.addEventListener("abort", retire, { once: true });
            inlineForm.current?.focus({ preventScroll: true });
        }
        return () => panel.signal.removeEventListener("abort", retire);
    }, [panel]);
    function close() {
        if (!panel || panel.signal.aborted) return;
        panel.controller.abort();
        panel.onClose();
        if (panel.reference.capability === "CI_PLAN_TOKENS") {
            requestAnimationFrame(() => {
                if (!active.current && panel.trigger?.isConnected) panel.trigger.focus({ preventScroll: true });
            });
        } else if (panel.trigger?.isConnected) panel.trigger.focus();
    }
    const label = panel && formLabel(panel.reference.capability, language);
    const form = panel && !panel.signal.aborted && (
        <PinnedFormWorkspace key={panel.mountId} selected={workspaceId} signal={panel.signal}>
            <PinnedFormDirectory id={workspaceId} signal={panel.signal}>
                <InlineFormRouter href={panel.href} reference={panel.reference} signal={panel.signal} />
            </PinnedFormDirectory>
        </PinnedFormWorkspace>
    );
    return (
        <>
            {form &&
                label &&
                (panel.reference.capability === "CI_PLAN_TOKENS" ? (
                    <Sheet
                        open
                        onOpenChange={(open) => {
                            if (!open) close();
                        }}
                        title={label}
                        size="wide"
                    >
                        {form}
                    </Sheet>
                ) : (
                    <section ref={inlineForm} className="vq-agent-inline-form" aria-label={label} tabIndex={-1}>
                        <header>
                            <h2>{label}</h2>
                            <button type="button" onClick={close}>
                                {language === "zh" ? "关闭表单" : "Close form"}
                            </button>
                        </header>
                        {form}
                    </section>
                ))}
            {children(launcher)}
        </>
    );
}
