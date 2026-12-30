/**
 * The form origin belongs to the signal that initiated the request; it does not change with
 * window focus, global routing or parallel Agent messages.
 */
import type { PlatformComponents } from "@veriq/contracts";

type Capability = PlatformComponents["schemas"]["AgentWorkspaceCapability"];
// Use signal identity to distinguish forms opened from different turns in the same workspace.
// Discarding a form's last signal also releases its attribution record.
const formOrigins = new WeakMap<AbortSignal, { turnId: string; capability: Capability }>();
const id = "[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}";
const workspace = `/workspaces/${id}`;
const resourceRoot = `${workspace}/resources`;
const credentialRoot = `${workspace}/credentials`;
const runtime = `${workspace}/runtimes/${id}`;

/**
 * Anchor both the method and the complete route. A prefix match would allow a nested resource with a
 * different capability to inherit an unrelated form's attribution.
 */
function writes(...patterns: string[]): RegExp {
    return RegExp(`^(?:${patterns.join("|")})$`);
}

const resources = writes(
    `POST ${resourceRoot}(?:/dataset-copies|/${id}/(?:validate|publish))?`,
    `PUT ${resourceRoot}/${id}/draft`,
    `PATCH ${resourceRoot}/${id}`,
);
// An omitted capability produces no form header. This table attributes known write requests to a turn.
// Server-side authorization and payload validation remain mandatory for every route.
const allowedWrites: Partial<Record<Capability, RegExp>> = {
    ENVIRONMENT: resources,
    FIXTURE: resources,
    HTTP_DATASET: resources,
    AUTH_CREDENTIALS: writes(
        `POST ${credentialRoot}(?:/[A-Za-z_][A-Za-z0-9_-]{0,159}/versions(?:/${id}/revoke)?)?`,
        `POST ${workspace}/auth-adapters(?:/${id}/revoke)?`,
    ),
    DEVICE_ACCESS: writes(
        `POST /runtime/enrollments/${id}/approve`,
        `PUT ${runtime}/(?:grants|trust)`,
        `POST ${runtime}/revoke`,
    ),
    DEVICE_CREDENTIAL_DELIVERY: writes(`PUT ${runtime}/credential-delivery`),
    CI_PLAN_TOKENS: writes(`POST ${workspace}/service-accounts(?:/${id}/(?:disable|tokens(?:/${id}/revoke)?))?`),
    WORKSPACE_MEMBERS: writes(
        `(?:PUT|DELETE) ${workspace}/members/${id}`,
        `POST ${workspace}/invitations`,
        `DELETE ${workspace}/invitations/${id}`,
    ),
    AI_PROVIDERS: writes(`POST ${workspace}/ai/providers`, `(?:PUT|DELETE) ${workspace}/ai/providers/${id}`),
    NOTIFICATION_INBOX: writes(`POST /notifications/${id}/(?:read|accept)`),
    WORKSPACE_ARCHIVE: writes(`DELETE ${workspace}`),
};

/**
 * Create a separate signal for one form while following parent cancellation. Registering the parent
 * itself would let a sibling form overwrite the originating turn of an in-flight submission.
 */
export function scopeAgentFormSignal(parent: AbortSignal, turnId: string, capability: Capability): AbortSignal {
    const signal = AbortSignal.any([parent]);
    formOrigins.set(signal, { turnId, capability });
    return signal;
}

/**
 * Carry a known form origin onto a freshly composed signal. The caller must combine cancellation
 * sources separately because copying attribution does not propagate abort events.
 */
export function inheritAgentFormSignal(signal: AbortSignal, source?: AbortSignal): AbortSignal {
    const origin = source && formOrigins.get(source);
    if (origin) formOrigins.set(signal, origin);
    return signal;
}

/**
 * Attach a turn ID only when the initiating form permits this method and route shape. Match the path
 * without its query string so filter values cannot affect attribution.
 */
export function agentFormRequestHeader(path: string, method: string, signal?: AbortSignal): Record<string, string> {
    const origin = signal && formOrigins.get(signal);
    if (origin && allowedWrites[origin.capability]?.test(`${method} ${path.split("?")[0]}`)) {
        return { "X-VeriQ-Agent-Form": origin.turnId };
    }
    return {};
}
