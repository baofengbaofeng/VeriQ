/**
 * When a conversation response is lost, only the request identity and reviewed identifiers are restored across
 * reloads. Storage holds no message body, model configuration, or employee credentials.
 */
import type { AttachmentReference } from "../../../transport/attachment-upload";
import type { AgentSchemas } from "../adapters";
import type { AgentContext } from "../domain-shortcut";

type Submission = AgentSchemas["AgentTurnSubmit"];

// The in-page record remembers the latest write or settlement. When a persistent operation fails, the in-page result
// masks the still-readable old storage value.
interface PageRetry {
    value?: string;
    overridesStorage: boolean;
}

const fallback = new Map<string, PageRetry>();
const retryDigest = /^[0-9a-f]{64}(?::(?:SUBAGENT|MAIN))?$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// The three-segment record stores the body digest, request, and original target respectively; the old two-segment
// record does not have enough information to infer a unique confirmation target.
function retryRecord(raw?: string) {
    const parts = raw?.split("/");
    const [digest, requestId, target] = parts ?? [];
    if (parts?.length !== 3 || !digest || !retryDigest.test(digest) || !requestId || !uuid.test(requestId))
        return undefined;
    if (target && !uuid.test(target)) return undefined;
    return { digest, requestId, target: target || undefined };
}

// After a persistent operation fails, the page record takes precedence, including a valueless settlement record;
// normal storage continues to provide identity on tab reload.
function read(key: string): string | undefined {
    const page = fallback.get(key);
    if (page?.overridesStorage) {
        return page.value;
    }
    try {
        return sessionStorage.getItem(key) ?? page?.value;
    } catch {
        return page?.value;
    }
}

// Keep the current page's latest write for use when reading fails. After a successful persistent delete, release the
// corresponding page record; on failure, remember the settlement result.
function write(key: string, value?: string) {
    try {
        if (value) {
            sessionStorage.setItem(key, value);
        } else {
            sessionStorage.removeItem(key);
        }
    } catch {
        fallback.set(key, { value, overridesStorage: true });
        return;
    }
    if (value) {
        fallback.set(key, { value, overridesStorage: false });
    } else {
        fallback.delete(key);
    }
}

/**
 * Even if the thread has since seen a different action, the saved original confirmation can still be replayed; the
 * send logic rechecks the exact body digest and scope.
 */
export function hasPendingAgentConfirmation(key: string): boolean {
    return !!pendingAgentConfirmationTarget(key);
}

export function pendingAgentConfirmationTarget(key: string): string | undefined {
    return retryRecord(read(key))?.target;
}

/**
 * The same unsettled body reuses the registered target and request ID; a newly refreshed proposal applies only to the
 * new intent and cannot replace the original confirmation target.
 */
export async function agentSubmission(
    key: string,
    text: string,
    intent: {
        confirmation: boolean;
        expectedProposalId?: string;
        attachments?: AttachmentReference<AgentSchemas["AgentAttachmentUpload"]>[];
        context?: AgentContext | null;
        skillVersionIds?: string[];
        requirementAttachmentIds?: string[];
        delegationMode?: Exclude<AgentSchemas["AgentDelegationMode"], "AUTO">;
    },
    signal: AbortSignal,
): Promise<Submission> {
    // A retry uploads the same originals under fresh temporary IDs. Hash their stable content and metadata in
    // submission order, keeping file names and upload IDs out of browser storage.
    const attachments = intent.attachments?.length ? intent.attachments : undefined;
    const materials = attachments?.map(({ name, mediaType, sha256 }) => [name, mediaType, sha256]);
    const { domain, requirementDocumentId, runId, defectId } = intent.context ?? {};
    const body =
        domain || runId || defectId
            ? JSON.stringify([text, materials ?? [], domain, requirementDocumentId, runId, defectId])
            : requirementDocumentId
              ? JSON.stringify([text, materials ?? [], requirementDocumentId])
              : materials
                ? JSON.stringify([text, materials])
                : text;
    const references = intent.requirementAttachmentIds;
    const encoded = new TextEncoder().encode(
        intent.skillVersionIds
            ? JSON.stringify([body, references, intent.skillVersionIds])
            : references
              ? JSON.stringify([body, references])
              : body,
    );
    const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", encoded));
    const hash = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    const digest = intent.delegationMode ? `${hash}:${intent.delegationMode}` : hash;
    signal.throwIfAborted();
    const raw = read(key);
    const stored = retryRecord(raw);
    if (raw && !stored && intent.confirmation) throw new Error("AGENT_CONFIRM_RETRY_UNAVAILABLE");
    const previous = stored?.digest === digest ? stored : undefined;
    const target = previous ? previous.target : intent.expectedProposalId;
    if (intent.confirmation && !target) throw new Error("AGENT_CONFIRM_TARGET_REQUIRED");
    const requestId = previous?.requestId ?? crypto.randomUUID();
    write(key, `${digest}/${requestId}/${target ?? ""}`);
    return {
        requestId,
        text,
        ...(intent.delegationMode ? { delegationMode: intent.delegationMode } : {}),
        ...(target ? { expectedProposalId: target } : {}),
        ...(attachments ? { attachments } : {}),
        ...(domain ? { domain } : {}),
        ...(intent.skillVersionIds ? { skillVersionIds: intent.skillVersionIds } : {}),
        ...(references ? { requirementAttachmentIds: references } : {}),
        ...(requirementDocumentId ? { requirementDocumentId } : {}),
        ...(runId ? { runId } : {}),
        ...(defectId ? { defectId } : {}),
    };
}

/**
 * Clear a request known to be settled; a late result must match the existing ID, and manually retrying a failed turn
 * explicitly requires generating a fresh ID next time.
 */
export function clearAgentSubmission(key: string, requestId?: string) {
    if (!requestId || retryRecord(read(key))?.requestId === requestId) write(key);
}
