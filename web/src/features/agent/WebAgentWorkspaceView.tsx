import { lazy, Suspense, type ComponentProps } from "react";
import { tx } from "../../i18n/locale";
import { AgentWorkspaceView } from "./AgentWorkspaceView";

const AssistantUiPresentation = lazy(() => import("./conversation/AssistantUiPresentation"));

export function WebAgentWorkspaceView(props: ComponentProps<typeof AgentWorkspaceView>) {
    return (
        <Suspense fallback={<p role="status">{tx("Loading VeriQ…")}</p>}>
            <AssistantUiPresentation>
                <AgentWorkspaceView {...props} archivedFilter />
            </AssistantUiPresentation>
        </Suspense>
    );
}
