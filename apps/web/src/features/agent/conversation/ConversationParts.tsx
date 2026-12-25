import { forwardRef, useContext, useState, useId, type ReactNode, type Ref } from "react";
import { MessageSquare, Network, Send, WandSparkles } from "lucide-react";
import { Avatar, Button, IconButton, Select, SelectItem } from "../../../components";
import { Spinner } from "../../../components/Spinner";
import icons from "../../../styles/admin-icons.svg?no-inline";
import { tx } from "../../../i18n/locale";
import type { AgentContextSummary } from "../domain-shortcut";
import type { AgentSchemas } from "../adapters";
import { AgentConversationPresentation, KeepElement, type AgentComposerInputProps } from "./presentation";
import { Markdown } from "./Markdown";

export function AgentUserMessage({ ownerName, children }: { ownerName: string; children: ReactNode }) {
    return (
        <div className="vq-agent-user">
            <div className="vq-agent-user-content">
                <span className="vq-agent-user-name">{ownerName}</span>
                <div className="vq-agent-user-text">{children}</div>
            </div>
            <Avatar name={ownerName} size={32} />
        </div>
    );
}

export function AgentReply({ children }: { children: ReactNode }) {
    return (
        <div className="vq-agent-reply">
            <span className="vq-agent-avatar" aria-hidden="true">
                <svg aria-hidden="true" width="16" height="16">
                    <use href={`${icons}#robot`} />
                </svg>
            </span>
            <div className="vq-agent-reply-content">
                <span className="vq-agent-reply-name">{tx("Agent")}</span>
                {children}
            </div>
        </div>
    );
}

export function AgentReplyBody({
    reply,
    partial,
    running,
    error,
    completedId,
    focusRef,
}: {
    reply?: string | null | undefined;
    partial?: string | undefined;
    running: boolean;
    error?: string | undefined;
    completedId?: string | undefined;
    focusRef?: Ref<HTMLDivElement> | undefined;
}) {
    return (
        <>
            {reply && (
                <div
                    className="vq-agent-reply-body vq-agent-assistant-text"
                    data-agent-reply={completedId}
                    ref={focusRef}
                    tabIndex={focusRef ? -1 : undefined}
                >
                    <Markdown>{reply}</Markdown>
                </div>
            )}
            {running && partial && (
                <p className="vq-agent-reply-body vq-agent-assistant-text" role="status">
                    {partial}
                    <span className="vq-agent-cursor" aria-hidden="true" />
                </p>
            )}
            {running && !partial && <Spinner label={tx("Thinking…")} size="compact" />}
            {error && (
                <p className="vq-agent-reply-body" role="alert">
                    {error}
                </p>
            )}
        </>
    );
}

export function AgentContextCard({ summary }: { summary: AgentContextSummary }) {
    const [contextOpen, setContextOpen] = useState(false);
    const contextDetailsId = useId();
    return (
        <div className="vq-agent-context-card">
            <div className="vq-agent-context-heading">
                <span className="vq-agent-context-icon">
                    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none">
                        <path
                            d="M8 5h11v15H5V5h3m0 0V3h8v4H8V5m0 6h8m-8 4h8"
                            stroke="currentColor"
                            strokeWidth="1.5"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                        />
                    </svg>
                </span>
                <div>
                    <strong>{summary.title}</strong>
                    {summary.subtitle && <small>{summary.subtitle}</small>}
                </div>
                <Button
                    tone="ghost"
                    aria-controls={contextDetailsId}
                    aria-expanded={contextOpen}
                    onClick={() => setContextOpen((open) => !open)}
                >
                    {tx(contextOpen ? "Hide context" : "View context")}
                </Button>
            </div>
            <dl id={contextDetailsId} hidden={!contextOpen}>
                {summary.details.map(([name, value]) => (
                    <div key={name}>
                        <dt>{name}</dt>
                        <dd>{value}</dd>
                    </div>
                ))}
            </dl>
        </div>
    );
}

export type FollowUpMode = AgentSchemas["AgentDelegationMode"];
export function AgentFollowUp({
    value,
    disabled,
    onChange,
}: {
    value: FollowUpMode;
    disabled: boolean;
    onChange: (mode: FollowUpMode) => void;
}) {
    const modes = {
        AUTO: { icon: WandSparkles, label: tx("Auto follow-up") },
        SUBAGENT: { icon: Network, label: tx("Delegate follow-up") },
        MAIN: { icon: MessageSquare, label: tx("Main conversation only") },
    };
    const { icon: ModeIcon, label } = modes[value];
    const name = tx("Run follow-up");
    return (
        <Select
            iconTrigger={
                <IconButton aria-label={name} aria-description={label} tooltip={`${name} · ${label}`}>
                    <ModeIcon size={16} aria-hidden="true" />
                </IconButton>
            }
            appearance="default-dropdown"
            contentClassName="vq-agent-followup-menu"
            escapeClosesSelectOnly
            value={value}
            disabled={disabled}
            onValueChange={(mode) => {
                if (mode === "AUTO" || mode === "MAIN" || mode === "SUBAGENT") onChange(mode);
            }}
        >
            <SelectItem value="AUTO">{modes.AUTO.label}</SelectItem>
            <SelectItem value="SUBAGENT">{modes.SUBAGENT.label}</SelectItem>
            <SelectItem value="MAIN">{modes.MAIN.label}</SelectItem>
        </Select>
    );
}

export function AgentSend({ disabled }: { disabled: boolean }) {
    const label = tx("Send");
    return (
        <IconButton
            type="submit"
            tone="primary"
            className="vq-agent-send"
            disabled={disabled}
            aria-label={label}
            tooltip={label}
        >
            <Send aria-hidden="true" size={16} />
        </IconButton>
    );
}

export const AgentMessageInput = forwardRef<HTMLTextAreaElement, AgentComposerInputProps>((props, ref) => {
    const presentation = useContext(AgentConversationPresentation);
    const Input = presentation?.Input ?? "textarea";
    return (
        <Input
            ref={ref}
            className="vq-agent-composer-input"
            rows={presentation ? 3 : 4}
            maxLength={8000}
            placeholder={tx("Type your message…")}
            aria-label={tx("Message")}
            {...props}
        />
    );
});
AgentMessageInput.displayName = "AgentMessageInput";

export function AgentComposer({
    onSend,
    children,
    tools,
    actions,
}: {
    onSend: () => void;
    children: ReactNode;
    tools?: ReactNode;
    actions: ReactNode;
}) {
    const Composer = useContext(AgentConversationPresentation)?.Composer ?? KeepElement;
    return (
        <Composer>
            <form
                className="vq-agent-composer"
                onSubmit={(event) => {
                    // Forms in portalled skill dialogs submit independently of the message.
                    if (event.target !== event.currentTarget) return;
                    event.preventDefault();
                    onSend();
                }}
            >
                <div className="vq-agent-composer-fields">{children}</div>
                <div className="vq-agent-composer-footer">
                    {tools}
                    <div className="vq-agent-composer-actions">{actions}</div>
                </div>
            </form>
        </Composer>
    );
}
