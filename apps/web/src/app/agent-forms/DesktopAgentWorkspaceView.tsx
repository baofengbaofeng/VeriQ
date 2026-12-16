import { useMemo, type ComponentProps } from "react";
import { AgentWorkspaceView } from "../../features/agent/AgentWorkspaceView";
import { adaptFormLauncher, type DesktopFormLauncher } from "./form-destination";

type Props = Omit<ComponentProps<typeof AgentWorkspaceView>, "formLauncher"> & {
    formLauncher?: DesktopFormLauncher;
};

export function DesktopAgentWorkspaceView({ formLauncher, ...props }: Props) {
    const launcher = useMemo(() => formLauncher && adaptFormLauncher(formLauncher), [formLauncher]);
    return <AgentWorkspaceView {...props} formLauncher={launcher} />;
}
