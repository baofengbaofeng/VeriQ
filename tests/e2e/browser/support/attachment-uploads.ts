import { createHash } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { workspace } from "./mock-console";

/**
 * Capture completed uploads in selection order. Browser journeys can then verify that each business write
 * references the exact file already received and contains no inline body, including on a manual retry.
 */
export async function captureUploads(
    page: Page,
    purpose: "REQUIREMENT" | "ASSISTANT" | "DEFECT" | "STEP_FILE",
    workspaceId: string = workspace.id,
) {
    const uploads: { uploadId: string; sha256: string }[] = [];
    const pending = new Map<string, Buffer>();
    await page.route(`**/api/v1/workspaces/${workspaceId}/attachment-uploads/*`, async (route) => {
        const request = route.request();
        const uploadId = new URL(request.url()).pathname.split("/").pop() ?? "";
        expect(uploadId).toMatch(/^[a-f0-9-]{36}$/);
        expect(request.method()).toBe("PUT");
        const chunk = request.postDataJSON();
        expect(chunk.purpose).toBe(purpose);
        const previous = pending.get(uploadId) ?? Buffer.alloc(0);
        expect(chunk.offset).toBe(previous.length);
        const bytes = Buffer.from(chunk.dataBase64, "base64");
        expect(bytes.length).toBe(Math.min(512 * 1024, chunk.sizeBytes - chunk.offset));
        const original = Buffer.concat([previous, bytes]);
        const complete = original.length === chunk.sizeBytes;
        if (complete) {
            uploads.push({ uploadId, sha256: createHash("sha256").update(original).digest("hex") });
            pending.delete(uploadId);
        } else pending.set(uploadId, original);
        await route.fulfill({ json: { uploadId, receivedBytes: original.length, complete } });
    });
    return uploads;
}
