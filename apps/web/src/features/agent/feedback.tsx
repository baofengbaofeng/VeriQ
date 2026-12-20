/**
 * Conversation states use a limited set of business codes with Chinese/English descriptions. Unknown errors keep
 * their standard codes, preventing the desktop from placing host paths or exception stacks into a private thread.
 */
import { ButtonLabel } from "../../components/Button";
import { tx } from "../../i18n/locale";
import { agentErrorCode } from "./adapters";

const messages: Record<string, string> = {
    PLAN_REVISION_CONFLICT: "The plan changed. Open the latest revision and request a new proposal.",
    AGENT_CONFIRM_RETRY_UNAVAILABLE: "The previous confirmation cannot be recovered. Use the proposal button.",
    AGENT_CONFIRM_TARGET_REQUIRED: "Review a matching proposal before confirming it.",
    AGENT_PROPOSAL_SUPERSEDED: "This proposal was superseded. Review the latest proposal.",
    AGENT_PROVIDER_UNCONFIGURED: "Configure a model to request a plan.",
    AGENT_TASK_ALREADY_FOLLOWING: "This conversation is already following the run.",
    AGENT_TASK_LIMIT: "Too many background tasks are active.",
    AGENT_TASK_NOT_FOUND: "Background task not found.",
    AGENT_TASK_UNAVAILABLE: "This task can no longer follow the run.",
    AGENT_TURN_BUSY: "The current turn is still processing.",
    AGENT_CALL_EXPIRED: "The model request expired.",
    AGENT_ATTACHMENT_NAME_LIMIT: "Use filenames of at most 255 characters.",
    AGENT_ATTACHMENT_INVALID: "Select a valid TXT, Markdown, CSV, PNG or JPEG file.",
    REQUIREMENT_DOCUMENT_NOT_FOUND: "The selected requirement revision is unavailable.",
    AGENT_ATTACHMENT_LIMIT: "Attachment size or count exceeds the limit.",
    AGENT_IMAGE_UNSUPPORTED: "The selected model does not accept images.",
    AI_PROVIDER_DISABLED: "This provider is disabled.",
    AI_PROVIDER_NOT_FOUND: "This provider no longer exists.",
    AI_ENDPOINT_FORBIDDEN: "This provider endpoint is no longer allowed.",
    AI_INCOMPLETE_OUTPUT: "The model did not finish its reply. Try asking for a shorter answer.",
};

/**
 * Submission, turns, and configuration share the same business code table; unknown server errors still keep their
 * code so users and maintainers can locate the current failure.
 */
export function agentProblem(code: string): string {
    if (code === "FORBIDDEN") return tx("You do not have permission to do this. Contact your administrator.");
    const label = messages[code];
    return label ? `${tx(label)} (${code})` : code;
}

/**
 * Session writes reuse business code descriptions; unknown errors show only a generic prompt, never placing internal
 * exception information into a result dialog the user can copy.
 */
export function agentOperationError(error: unknown): string {
    const code = agentErrorCode(error);
    return code ? agentProblem(code) : tx("Unable to complete the request. Try again.");
}

/**
 * Query failures always provide an explicit retry entry; the parent unmounts this component after an identity or
 * workspace switch, so old exceptions never appear in the new conversation.
 */
export function AgentError({
    error,
    retry,
    retrying = false,
}: {
    error: unknown;
    retry?: () => void;
    retrying?: boolean;
}) {
    if (!error) return null;
    const code = agentErrorCode(error);
    return (
        <div className="vq-agent-feedback">
            <p role="alert">{code ? agentProblem(code) : tx("Unable to load conversation data. Retry the request.")}</p>
            {retry && (
                <button type="button" disabled={retrying} aria-busy={retrying || undefined} onClick={retry}>
                    <ButtonLabel pending={retrying}>{tx("Retry")}</ButtonLabel>
                </button>
            )}
        </div>
    );
}
