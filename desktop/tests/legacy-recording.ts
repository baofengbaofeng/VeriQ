import type { RecordingDraft } from "../src/renderer/features/recording/draft-model";

/**
 * 测试构造过去版本真实使用的浏览器存储正文键，使迁移路径可以在不写入生产浏览器的新目录代码下复核。
 */
export function storeRecordingDraft(storage: Storage, scope: string, draft: RecordingDraft) {
    storage.setItem(`veriq:recording:1:${scope}:${draft.id}`, JSON.stringify(draft));
}
