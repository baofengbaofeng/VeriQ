import type { DesktopBridge } from "../../shared/bridge";
import { recordingDraft } from "../../shared/recording-draft";

// Each WebView owns its observed revisions. Neither directory refresh nor migration
// grants permission to overwrite a snapshot that this editor never opened.
export function draftTransport(send: (command: object) => Promise<unknown>): DesktopBridge["recordingDraft"] {
    const revisions = new Map<string, number>();
    const pending = new Map<string, Promise<unknown>>();
    return async (command) => {
        if (command.action === "import") return send({ ...command, draft: recordingDraft(command.draft) });
        if (command.action !== "get" && command.action !== "put") return send(command);
        const id = command.action === "put" ? recordingDraft(command.draft).id : command.id;
        const key = JSON.stringify([command.owner, command.workspaceId, id]);
        const run = async () => {
            const expectedRevision = revisions.get(key) ?? 0;
            const reply = (await send(command.action === "put" ? { ...command, expectedRevision } : command)) as {
                draft?: unknown;
                revision: number;
            };
            if (!Number.isSafeInteger(reply.revision) || reply.revision < 1) throw new Error("INVALID_REVISION");
            if (command.action === "put" && reply.revision !== expectedRevision + 1)
                throw new Error("INVALID_REVISION");
            const draft = command.action === "get" ? recordingDraft(reply.draft, id) : undefined;
            revisions.set(key, reply.revision);
            return draft;
        };
        const previous = pending.get(key);
        const operation = previous ? previous.then(run, run) : run();
        pending.set(key, operation);
        try {
            return await operation;
        } finally {
            if (pending.get(key) === operation) pending.delete(key);
        }
    };
}
