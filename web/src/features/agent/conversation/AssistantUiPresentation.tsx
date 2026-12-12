import {
    AssistantRuntimeProvider,
    ComposerPrimitive,
    ThreadPrimitive,
    useExternalStoreRuntime,
    type ThreadMessageLike,
} from "@assistant-ui/react";
import { forwardRef, useMemo, type PropsWithChildren, type ReactElement } from "react";
import { Tooltip } from "../../../components/Tooltip";
import { tx } from "../../../i18n/locale";
import {
    AgentConversationPresentation,
    type AgentComposerInputProps,
    type AgentThreadFrameProps,
} from "./presentation";
import "./assistant-ui.css";

function Frame({ children, turns, running, canSend, send }: AgentThreadFrameProps) {
    // The runtime reads the visible transcript. The product's own transport, forms, and history remain authoritative.
    const messages = useMemo<ThreadMessageLike[]>(
        () =>
            turns.flatMap((turn) => [
                { id: `${turn.id}:user`, role: "user" as const, content: turn.attachmentOnly ? "" : turn.text },
                { id: `${turn.id}:assistant`, role: "assistant" as const, content: turn.reply ?? "" },
            ]),
        [turns],
    );
    const runtime = useExternalStoreRuntime<ThreadMessageLike>({
        messages,
        convertMessage: (message: ThreadMessageLike) => message,
        isRunning: running,
        isSendDisabled: !canSend,
        onNew: async () => send(),
    });
    return (
        <AssistantRuntimeProvider runtime={runtime}>
            <ThreadPrimitive.Root asChild>{children}</ThreadPrimitive.Root>
        </AssistantRuntimeProvider>
    );
}

function Viewport({ children, follow }: { children: ReactElement; follow: boolean }) {
    return (
        <div className="vq-agent-viewport">
            <ThreadPrimitive.Viewport
                asChild
                autoScroll={follow}
                scrollToBottomOnInitialize={false}
                scrollToBottomOnRunStart={false}
                scrollToBottomOnThreadSwitch={false}
            >
                {children}
            </ThreadPrimitive.Viewport>
            <Tooltip content={tx("Jump to latest message")}>
                <ThreadPrimitive.ScrollToBottom
                    className="vq-btn vq-btn-ghost vq-icon-button vq-agent-jump"
                    aria-label={tx("Jump to latest message")}
                    behavior="instant"
                    onClick={(event) => {
                        event.currentTarget.parentElement
                            ?.querySelector<HTMLElement>(".vq-agent-message-scroll")
                            ?.focus({ preventScroll: true });
                    }}
                >
                    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none">
                        <path d="M12 4v15m-6-6 6 6 6-6" stroke="currentColor" strokeWidth="1.5" />
                    </svg>
                </ThreadPrimitive.ScrollToBottom>
            </Tooltip>
        </div>
    );
}

function Composer({ children }: { children: ReactElement }) {
    return <ComposerPrimitive.Root asChild>{children}</ComposerPrimitive.Root>;
}

const Input = forwardRef<HTMLTextAreaElement, AgentComposerInputProps>(function AgentComposerInput(
    { rows, ...props },
    ref,
) {
    return (
        <ComposerPrimitive.Input
            {...props}
            ref={ref}
            minRows={rows ?? 3}
            maxRows={8}
            addAttachmentOnPaste={false}
            cancelOnEscape={false}
            submitMode="enter"
            unstable_insertNewlineOnTouchEnter
        />
    );
});

const presentation = { Frame, Viewport, Composer, Input };

export default function AssistantUiPresentation({ children }: PropsWithChildren) {
    return (
        <AgentConversationPresentation.Provider value={presentation}>{children}</AgentConversationPresentation.Provider>
    );
}
