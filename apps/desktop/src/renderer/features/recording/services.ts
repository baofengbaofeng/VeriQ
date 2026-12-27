import type { PlatformComponents } from "@veriq/contracts";
import {
    canonicalBytes,
    CloudReportAdapter,
    CloudResourceAdapter,
    publicationCandidate,
    publishCandidate,
    verifyCandidate,
} from "@veriq/web/adapters";
import type { RequestOperation, DraftTrial } from "../../../shared/operations.generated";

type Schema = PlatformComponents["schemas"];

/**
 * An existing candidate requires a separate user choice before use.
 */
export class ExistingPublication extends Error {
    constructor(readonly version: Schema["ResourceVersionDTO"]) {
        super("VERSION_ALREADY_EXISTS");
    }
}

type DraftInput = {
    clientDraftId: string;
    key: string;
    name: string;
    content: Schema["ResourceDocumentV1"];
    existing?: { resourceId: string; revision: number };
};

async function documentHash(content: DraftInput["content"]): Promise<string> {
    const bytes = new Uint8Array(canonicalBytes(content));
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function waitForPoll(signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const timer = window.setTimeout(() => {
            signal.removeEventListener("abort", abort);
            resolve();
        }, 700);
        const abort = () => {
            window.clearTimeout(timer);
            reject(signal.reason);
        };
        signal.addEventListener("abort", abort, { once: true });
    });
}

/**
 * Recording authoring operations are uniformly bound to the currently selected workspace and sent through the desktop
 * typed cloud transport, and resource and report adapters share the same workspace scope.
 */
export function createRecordingServices(workspaceId: string) {
    const resources = new CloudResourceAdapter(workspaceId);
    const reports = new CloudReportAdapter(workspaceId);
    const params = { workspaceId };

    async function cloud<Result>(operation: RequestOperation, signal?: AbortSignal): Promise<Result> {
        signal?.throwIfAborted();
        const response = await window.veriq.cloud(operation);
        signal?.throwIfAborted();
        return response as Result;
    }

    async function saveDraft(input: DraftInput, signal?: AbortSignal): Promise<Schema["DraftDTO"]> {
        signal?.throwIfAborted();
        if (!input.existing) {
            const { id } = await resources.create(
                {
                    kind: input.content.kind,
                    key: input.key,
                    name: input.name,
                    content: input.content,
                    clientDraftId: input.clientDraftId,
                },
                signal,
            );
            signal?.throwIfAborted();
            const saved = await resources.draft(id, signal);
            const hash = await documentHash(input.content);
            signal?.throwIfAborted();
            if (saved.resourceId !== id || saved.revision !== 1 || saved.documentHash !== hash) {
                throw new Error("STALE_REVISION");
            }
            return saved;
        }
        const { resourceId, revision } = input.existing;
        const current = await resources.draft(resourceId, signal);
        signal?.throwIfAborted();
        if (current.resourceId !== resourceId || current.content.kind !== input.content.kind)
            throw new Error("STALE_REVISION");
        // Local references identify the cloud resource by ID only. Recover
        // its immutable case key before hashing or saving an existing draft.
        const content =
            input.content.kind === "CASE" && current.content.kind === "CASE"
                ? {
                      ...input.content,
                      document: { ...input.content.document, caseKey: current.content.document.caseKey },
                  }
                : input.content;
        const hash = await documentHash(content);
        signal?.throwIfAborted();
        if (current.documentHash === hash && (current.revision === revision || current.revision === revision + 1)) {
            return current;
        }
        if (current.revision !== revision) throw new Error("STALE_REVISION");
        try {
            const updated = await resources.save(resourceId, { revision, content }, signal);
            signal?.throwIfAborted();
            if (updated.resourceId !== resourceId || updated.revision !== revision + 1 || updated.documentHash !== hash)
                throw new Error("STALE_REVISION");
            return updated;
        } catch (error) {
            signal?.throwIfAborted();
            // After a save failure, re-read the draft; restore the committed result only when the revision number
            // increments exactly once and the document digest matches, avoiding applying the same edit twice.
            const saved = await resources.draft(resourceId, signal).catch(() => null);
            signal?.throwIfAborted();
            if (saved?.resourceId === resourceId && saved.revision === revision + 1 && saved.documentHash === hash) {
                return saved;
            }
            throw error;
        }
    }

    async function validateDraft(resourceId: string, revision: number, signal?: AbortSignal) {
        const preview = await resources.preview(resourceId, signal);
        if (preview.revision !== revision) throw new Error("STALE_REVISION");
        return resources.validate(resourceId, { revision, sourceHash: preview.sourceHash }, signal);
    }

    async function waitForValidation(jobId: string, signal?: AbortSignal, check?: () => void) {
        const timeout = AbortSignal.timeout(180_000);
        const polling = signal ? AbortSignal.any([signal, timeout]) : timeout;
        let job = await resources.job(jobId, polling);
        for (;;) {
            polling.throwIfAborted();
            check?.();
            if (job.id !== jobId) throw new Error("VALIDATION_RECEIPT_MISMATCH");
            if (job.state === "FINISHED") break;
            await waitForPoll(polling);
            check?.();
            job = await resources.job(jobId, polling);
        }
        if (job.outcome !== "PASSED") throw new Error(job.errorCode ?? "VALIDATION_FAILED");
    }

    async function publishDraft(saved: Schema["DraftDTO"], signal: AbortSignal, check: () => void, choice?: string) {
        const polling = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
        const { resourceId, revision } = saved;
        const { preview, exists } = await publicationCandidate(resources, workspaceId, saved, polling, check);
        polling.throwIfAborted();
        check();
        if (exists) {
            const version = await resources.version(resourceId, preview.candidateVersionId, polling);
            polling.throwIfAborted();
            check();
            verifyCandidate(workspaceId, preview, version);
            if (choice !== version.id) throw new ExistingPublication(version);
            return version;
        }
        if (choice) throw new Error("STALE_REVISION");
        const job = await resources.validate(resourceId, { revision, sourceHash: preview.sourceHash }, polling);
        polling.throwIfAborted();
        check();
        await waitForValidation(job.id, polling, check);
        polling.throwIfAborted();
        check();
        const receipt = await resources.receipt(job.id, polling);
        polling.throwIfAborted();
        check();
        if (
            receipt.workspaceId !== workspaceId ||
            receipt.resourceId !== resourceId ||
            receipt.jobId !== job.id ||
            receipt.revision !== revision ||
            receipt.sourceHash !== preview.sourceHash ||
            receipt.engineVersion !== preview.engineVersion
        )
            throw new Error("VALIDATION_RECEIPT_MISMATCH");
        const latest = await resources.preview(resourceId, polling);
        polling.throwIfAborted();
        check();
        if (
            latest.resourceId !== resourceId ||
            latest.revision !== revision ||
            latest.documentHash !== saved.documentHash ||
            latest.candidateVersionId !== preview.candidateVersionId ||
            latest.sourceHash !== preview.sourceHash ||
            latest.engineVersion !== preview.engineVersion
        )
            throw new Error("STALE_REVISION");
        const result = await publishCandidate(resources, workspaceId, preview, receipt.id, polling, check);
        polling.throwIfAborted();
        check();
        if (result.existing) throw new ExistingPublication(result.version);
        return result.version;
    }

    function runtimes(query: import("../../../shared/local-query").PageQuery, signal: AbortSignal) {
        return cloud<Schema["RuntimeDTOPageEnvelope"]["data"]>(
            { operation: "listRuntimes", params, query: { ...query, excludeStatus: "REVOKED" } },
            signal,
        );
    }
    function runtime(runtimeId: string, signal: AbortSignal) {
        return cloud<Schema["RuntimeDTO"]>({ operation: "getRuntime", params: { workspaceId, runtimeId } }, signal);
    }
    return {
        resources,
        reports,
        saveDraft,
        validateDraft,
        publishDraft,
        runtimes,
        runtime,
        async startTrial(data: DraftTrial, idempotencyKey: string, signal?: AbortSignal) {
            if (!data.draftValidationJobId) throw new Error("VALIDATION_REQUIRED");
            await waitForValidation(data.draftValidationJobId, signal);
            return cloud<Pick<Schema["RunDTO"], "id">>(
                { operation: "createDraftTrial", params, data, idempotencyKey },
                signal,
            );
        },
        cancelTrial: (runId: string, signal?: AbortSignal) =>
            cloud<Schema["RunDTO"]>(
                { operation: "cancelRun", params: { workspaceId, runId }, data: { reason: "Cancelled from recorder" } },
                signal,
            ),
        createPlan: (data: Schema["ExecutionPlanWrite"], signal?: AbortSignal) =>
            cloud<Schema["ExecutionPlanDTO"]>({ operation: "createExecutionPlan", params, data }, signal),
        launchPlan: (planId: string, data: Schema["TriggerRequest"], idempotencyKey: string, signal?: AbortSignal) =>
            cloud<Schema["TriggerReceipt"]>(
                { operation: "triggerExecutionPlan", params: { workspaceId, planId }, data, idempotencyKey },
                signal,
            ),
    };
}

export type RecordingServices = ReturnType<typeof createRecordingServices>;
