import type { RecordingDraft } from "../src/renderer/features/recording/draft-model";

/**
 * The test constructs the browser storage body key really used by past versions, so the migration path can be
 * verified without the new directory code writing into the production browser.
 */
export function storeRecordingDraft(storage: Storage, scope: string, draft: RecordingDraft) {
    storage.setItem(`veriq:recording:1:${scope}:${draft.id}`, JSON.stringify(draft));
}
