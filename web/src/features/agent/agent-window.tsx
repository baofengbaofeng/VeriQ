import { createContext, useContext, useRef, useState, type ReactNode } from "react";
import type { AgentNotificationTarget } from "../notifications/model";
import type { AgentContext, AgentContextSummary } from "./domain-shortcut";
import type { AgentDraftAttachment } from "./draft-attachment";

export type AgentWindowTarget =
    | ({ kind: "notification" } & AgentNotificationTarget)
    | {
          kind: "draft";
          workspaceId: string;
          title: string;
          context: AgentContext;
          summary?: AgentContextSummary;
          prompt: string;
          attachments: AgentDraftAttachment[];
      };

type AgentWindowRequest = { sequence: number; target: AgentWindowTarget };
type AgentWindowState = {
    request?: AgentWindowRequest;
    open: (target: AgentWindowTarget) => void;
    clear: () => void;
};

const AgentWindow = createContext<AgentWindowState | null>(null);

export function AgentWindowProvider({ children }: { children: ReactNode }) {
    const sequence = useRef(0);
    const [request, setRequest] = useState<AgentWindowRequest>();
    return (
        <AgentWindow.Provider
            value={{
                request,
                open: (target) => setRequest({ sequence: ++sequence.current, target }),
                clear: () => setRequest(undefined),
            }}
        >
            {children}
        </AgentWindow.Provider>
    );
}

export const useAgentWindow = () => useContext(AgentWindow);
