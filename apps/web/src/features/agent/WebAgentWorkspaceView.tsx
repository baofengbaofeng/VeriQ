import { lazy, Suspense, type ComponentProps } from "react";
import { Spinner } from "../../components/Spinner";
import { tx } from "../../i18n/locale";
import { AgentWorkspaceView } from "./AgentWorkspaceView";

const AssistantUiPresentation = lazy(() => import("./conversation/AssistantUiPresentation"));

export function WebAgentWorkspaceView(props: ComponentProps<typeof AgentWorkspaceView>) {
    return (
        <Suspense fallback={<Spinner label={tx("Loading VeriQ…")} />}>
            <AssistantUiPresentation>
                <AgentWorkspaceView {...props} />
            </AssistantUiPresentation>
        </Suspense>
    );
}
