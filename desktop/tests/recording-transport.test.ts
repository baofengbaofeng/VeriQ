import assert from "node:assert/strict";
import { test } from "node:test";
import { newRecordingDraft } from "../src/renderer/features/recording/draft-model";
import { draftTransport } from "../src/renderer/ipc/draft-transport";

test("write receipts fence queued edits, conflicts require restoration and scopes stay separate", async () => {
    const draft = newRecordingDraft();
    let stored = draft;
    let revision = 0;
    const writes: unknown[] = [];
    const send = draftTransport(async (raw) => {
        const command = raw as { action: string; expectedRevision: number; draft: typeof draft };
        if (command.action === "get") return { draft: stored, revision };
        writes.push(command.expectedRevision);
        await new Promise((resolve) => setTimeout(resolve, 1));
        if (command.expectedRevision !== revision) throw new Error("DRAFT_CONFLICT");
        stored = command.draft;
        return { revision: ++revision };
    });
    const scope = { workspaceId: "ws", owner: "a" };
    const put = (title: string, owner = "a") => send({ ...scope, owner, action: "put", draft: { ...draft, title } });
    await Promise.all([put("first"), put("second"), put("third")]);
    assert.equal(stored.title, "third");
    revision++;
    await assert.rejects(put("stale"), /DRAFT_CONFLICT/);
    await assert.rejects(put("still stale"), /DRAFT_CONFLICT/);
    await assert.rejects(put("someone else", "b"), /DRAFT_CONFLICT/);
    assert.deepEqual(await send({ ...scope, action: "get", id: draft.id }), stored);
    await put("restored");
    assert.deepEqual(writes, [0, 1, 2, 3, 3, 0, 4]);
    assert.equal(stored.title, "restored");
});

test("damaged or misaddressed restores do not advance the editor's revision", async () => {
    const draft = newRecordingDraft();
    const scope = { workspaceId: "ws", owner: "a" };
    const send = draftTransport(async (raw) => {
        if ("expectedRevision" in raw) {
            assert.equal(raw.expectedRevision, 0);
            return { revision: 1 };
        }
        return { draft: newRecordingDraft(), revision: 5 };
    });
    await assert.rejects(send({ ...scope, action: "get", id: draft.id }), /INVALID_RECORDING_DRAFT/);
    await send({ ...scope, action: "put", draft });
    await assert.rejects(
        send({ ...scope, action: "put", draft: { ...draft, title: 3 as never } }),
        /INVALID_RECORDING_DRAFT/,
    );
});
