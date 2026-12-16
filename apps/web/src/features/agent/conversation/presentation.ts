import {
    createContext,
    type ComponentPropsWithoutRef,
    type ComponentType,
    type ForwardRefExoticComponent,
    type ReactElement,
    type RefAttributes,
} from "react";
import type { AgentSchemas } from "../adapters";

export type AgentThreadFrameProps = {
    children: ReactElement;
    turns: readonly AgentSchemas["AgentTurnDTO"][];
    running: boolean;
    canSend: boolean;
    send: () => void;
};

export type AgentComposerInputProps = Omit<ComponentPropsWithoutRef<"textarea">, "style">;

export const AgentConversationPresentation = createContext<{
    Frame: ComponentType<AgentThreadFrameProps>;
    Viewport: ComponentType<{ children: ReactElement; follow: boolean }>;
    Composer: ComponentType<{ children: ReactElement }>;
    Input: ForwardRefExoticComponent<AgentComposerInputProps & RefAttributes<HTMLTextAreaElement>>;
} | null>(null);

export function KeepElement({ children }: { children: ReactElement }) {
    return children;
}
