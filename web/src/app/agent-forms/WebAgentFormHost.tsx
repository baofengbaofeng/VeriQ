import { useContext, useMemo, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Auth } from "../../features/accounts/auth-context";
import {
    isWorkspaceFormCard,
    type FormLauncher,
    type WorkspaceFormReference,
} from "../../features/agent/forms/workspace-forms";
import { useWorkspace, PinnedFormWorkspace } from "../../features/workspaces/WorkspaceContext";
import { scopeAgentFormSignal } from "../../transport/api";
import { formDestination } from "./form-destination";

export function webFormHref(reference: WorkspaceFormReference) {
    const target = formDestination({ type: "OPEN_WORKSPACE_FORM", ...reference }, "web");
    if (target?.platform !== "web") return;
    if (reference.capability === "WORKSPACE_AUDIT") return `/reports/audit?workspaceId=${reference.workspaceId}`;
    if (reference.capability === "CI_PLAN_TOKENS") return target.href + "&tab=accounts";
    return target.href;
}

/** Navigate only after the card has re-read its private turn. Navigating itself submits no business operation. */
export function useWebFormLauncher(workspaceId: string): FormLauncher {
    const navigate = useNavigate();
    const { user } = useContext(Auth);
    return {
        supports: (card) => !!formDestination(card, "web"),
        open(reference, source) {
            if (!user || source.aborted || reference.workspaceId !== workspaceId) return;
            const href = webFormHref(reference);
            if (!href) return;
            navigate(href, { state: { agentForm: { owner: user.id, reference } } });
        },
    };
}

/** Only writes from the authorized destination carry the turn attribution; the shell and other pages stay independent. */
export function AgentFormPageScope({ children }: { children: ReactNode }) {
    const { user } = useContext(Auth);
    const { selected, signal } = useWorkspace();
    const location = useLocation();
    const origin = location.state?.agentForm;
    const reference = origin?.reference as WorkspaceFormReference | undefined;
    const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
    const valid =
        !!reference &&
        !!user &&
        origin.owner === user.id &&
        reference.workspaceId === selected &&
        uuid.test(reference.turnId) &&
        isWorkspaceFormCard({ ...reference, type: "OPEN_WORKSPACE_FORM" }) &&
        webFormHref(reference) === location.pathname + location.search;
    const scoped = useMemo(
        () =>
            valid && signal && reference
                ? scopeAgentFormSignal(signal, reference.turnId, reference.capability)
                : undefined,
        [valid, signal, reference],
    );
    return scoped ? (
        <PinnedFormWorkspace selected={selected} signal={scoped}>
            {children}
        </PinnedFormWorkspace>
    ) : (
        children
    );
}
