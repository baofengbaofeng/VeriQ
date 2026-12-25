import { createContext, type ComponentType, type ReactNode, type MutableRefObject } from "react";
import type { AgentPanelResume } from "../features/agent/AgentWorkspaceView";
import type { CloudAgentAdapter } from "../features/agent/adapters";
import type { ReportAdapter } from "../features/reports/adapters";

export type DesktopBindings = {
    guide: ComponentType<{ article: string; iconOnly?: boolean }>;
    changeAgentMode: (enabled: boolean) => void;
    tools: () => void;
    settings: () => void;
    conversation?: CloudAgentAdapter;
    reports?: ReportAdapter;
    resume: MutableRefObject<AgentPanelResume | undefined>;
    retention: ReactNode;
    docked: boolean;
};
export const DesktopHost = createContext<DesktopBindings | null>(null);
