import { pageQueryString, type PageQuery } from "../../lib/page-query";
/**
 * The conversation adapter hands workspace, session, turn IDs, and query conditions to the existing employee
 * transport; Web Cookie and desktop allowlist use the same response contract.
 * Plan confirmation accepts no model parameters, and all real side effects must pass server-side validation of the
 * persisted proposal.
 */
import type { PlatformComponents } from "@veriq/contracts";
import { ApiError, request, streamRequest } from "../../transport/api";

/**
 * Uses platform-generated types to preserve each business operation's discriminated union and nullable references;
 * settings, turns, and reports can share the same version definitions.
 */
export type AgentSchemas = PlatformComponents["schemas"];

/**
 * The adapter binds the authorized workspace at construction. On page switches, the caller cancels the old signal and
 * rebuilds the view with the new identity and workspace.
 */
export class CloudAgentAdapter {
    private readonly base: string;
    constructor(
        workspaceId: string,
        readonly saveOriginal?: (sessionId: string, turnId: string, attachmentId: string) => Promise<void>,
    ) {
        this.base = `/workspaces/${encodeURIComponent(workspaceId)}/agent`;
    }

    // Encode the session ID separately in the path, preserving the parent relationship between the current workspace
    // and that session for details, archiving, and history.
    private sessionPath = (id: string) => `${this.base}/sessions/${encodeURIComponent(id)}`;

    // Model settings writes are full replacements, and both entries are explicitly nullable; omitting a field cannot
    // express retaining the current setting.
    settings = (signal?: AbortSignal) =>
        request<AgentSchemas["AgentSettingsDTO"]>(`${this.base}/settings`, "GET", undefined, signal);

    // The caller updates the form with the parsed state returned by the server; after saving, it must not infer from
    // local options that the Provider is already usable.
    saveSettings = (data: AgentSchemas["AgentSettingsWrite"], signal?: AbortSignal) =>
        request<AgentSchemas["AgentSettingsDTO"]>(`${this.base}/settings`, "PUT", data, signal);

    // Session page numbers are recalculated with the search conditions, and archived status is always submitted as an
    // explicit backend condition; archived lists do not share pagination state with active lists.
    sessions = (archived: boolean, options?: PageQuery, signal?: AbortSignal) => {
        const query = pageQueryString({ ...options, archived });
        return request<AgentSchemas["AgentSessionDTOPageEnvelope"]["data"]>(
            `${this.base}/sessions${query}`,
            "GET",
            undefined,
            signal,
        );
    };

    // When the title is omitted, the server generates a uniform name and assigns the private session's official ID,
    // which the client can use to continue reading its own sessions.
    createSession = (data: AgentSchemas["AgentSessionCreate"], signal?: AbortSignal) =>
        request<AgentSchemas["AgentSessionDTO"]>(`${this.base}/sessions`, "POST", data, signal);

    // Session details preserve the archived marker; after the other side changes the state, re-read the details to
    // update whether the current chat has write capability.
    session = (id: string, signal?: AbortSignal) =>
        request<AgentSchemas["AgentSessionDTO"]>(this.sessionPath(id), "GET", undefined, signal);

    // Rename submits the new title field to the specified session; the caller updates the corresponding session name
    // in the list with the session object returned by the server.
    renameSession = (id: string, data: AgentSchemas["AgentSessionRename"], signal?: AbortSignal) =>
        request<AgentSchemas["AgentSessionDTO"]>(this.sessionPath(id), "PATCH", data, signal);

    // Archiving only changes the history filter state; the current session and turns still exist, so no body or extra
    // business revision needs to be submitted.
    archive = (id: string, signal?: AbortSignal) =>
        request<AgentSchemas["Empty"]>(this.sessionPath(id), "DELETE", undefined, signal);

    // Turn pagination queries and exact details are always bound to the owning session; notifications read the body
    // directly via the target turn ID without traversing earlier history pages.
    turns = (id: string, options?: PageQuery, signal?: AbortSignal) =>
        request<AgentSchemas["AgentTurnDTOPageEnvelope"]["data"]>(
            `${this.sessionPath(id)}/turns${pageQueryString(options)}`,
            "GET",
            undefined,
            signal,
        );

    turn = (id: string, turnId: string, signal?: AbortSignal) =>
        request<AgentSchemas["AgentTurnDTO"]>(
            this.sessionPath(id) + "/turns/" + encodeURIComponent(turnId),
            "GET",
            undefined,
            signal,
        );

    // Background follow-up state comes from the current employee's private session; on session switch, the old
    // list's cancellation signal ends along with its reads.
    tasks = (id: string, options: PageQuery & { runId?: string }, signal: AbortSignal) =>
        request<AgentSchemas["AgentTaskCollection"]>(
            `${this.sessionPath(id)}/tasks` + pageQueryString(options),
            "GET",
            undefined,
            signal,
        );

    // A manual delegation accepts only an existing run ID and an idempotency number; a successful request returns the
    // server-recorded task without waiting for the run to finish.
    follow = (id: string, data: AgentSchemas["AgentTaskCreate"], signal: AbortSignal) =>
        request<AgentSchemas["AgentTask"]>(`${this.sessionPath(id)}/tasks`, "POST", data, signal);

    // The stop operation uses the task ID to locate the follow-up record within the session; the underlying run
    // continues to be managed by the existing test-run service.
    stopFollowing = (id: string, taskId: string, signal: AbortSignal) =>
        request<AgentSchemas["AgentTask"]>(
            `${this.sessionPath(id)}/tasks/${encodeURIComponent(taskId)}/stop`,
            "POST",
            undefined,
            signal,
        );

    // Clicking the entry sends only the saved session and turn IDs; the server re-obtains the target capability from
    // the persisted card according to current member permissions.
    getAgentWorkspaceForm = (sessionId: string, turnId: string, signal: AbortSignal) =>
        request<AgentSchemas["AgentWorkspaceForm"]>(
            `${this.sessionPath(sessionId)}/turns/${encodeURIComponent(turnId)}/workspace-form`,
            "GET",
            undefined,
            signal,
        );

    // The request UUID belongs to a single text submission; retries reuse the original turn on the server, and later
    // new messages use different UUIDs.
    submit = (id: string, data: AgentSchemas["AgentTurnSubmit"], signal?: AbortSignal) =>
        request<AgentSchemas["AgentTurnDTO"]>(`${this.sessionPath(id)}/turns`, "POST", data, signal);

    // Streaming submission reuses the same submission body and returns the raw Response for SSE parsing; immediate
    // paths such as confirmation still go through submit.
    submitStream = (id: string, data: AgentSchemas["AgentTurnSubmit"], signal: AbortSignal) =>
        streamRequest(`${this.sessionPath(id)}/turns/stream`, data, signal);

    // Confirmation selects only a turn already saved by the server; adding override parameters to the request body is
    // forbidden, and on success it reads that turn's real receipt.
    confirm = (id: string, turnId: string, signal?: AbortSignal) =>
        request<AgentSchemas["AgentTurnDTO"]>(
            `${this.sessionPath(id)}/turns/${encodeURIComponent(turnId)}/confirm`,
            "POST",
            undefined,
            signal,
        );
}

/**
 * Web provides the Problem code directly. For IPC errors, extract only the constrained identifier at the end
 * of the message so both views can display the same localized explanation.
 */
export function agentErrorCode(error: unknown): string | undefined {
    if (error instanceof ApiError) return error.code;
    const message = error instanceof Error ? error.message : "";
    return /(?:^|: )([A-Z][A-Z0-9_]{2,100})$/.exec(message)?.[1];
}

/**
 * Only these explicit codes from the current read API prove that the workspace conversation is unreadable; report-
 * specific errors and ordinary transport exceptions remain each caller's responsibility.
 */
export function agentWorkspaceReadDenied(error: unknown): boolean {
    const code = agentErrorCode(error);
    return (
        code === "FORBIDDEN" ||
        code === "AUTHENTICATION_REQUIRED" ||
        code === "WORKSPACE_FORBIDDEN" ||
        code === "WORKSPACE_NOT_FOUND"
    );
}

/**
 * Delivery failure occurs while the read's owning cancellation boundary is still valid; hand the explicit denial to
 * the view first, then let each query keep the original error for feedback.
 */
export async function observeAgentRead<T>(
    read: Promise<T>,
    signal: AbortSignal,
    onFailure: (error: unknown) => void,
): Promise<T> {
    try {
        const data = await read;
        signal.throwIfAborted();
        return data;
    } catch (error) {
        if (!signal.aborted) {
            onFailure(error);
        }
        throw error;
    }
}
