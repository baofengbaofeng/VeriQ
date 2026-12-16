import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";

// Only the serial browser harness can update its dedicated, disposable target file.
// The installed API enforces the same exact workspace, adapter and origin pins as in production.
export function trustLocalModel(workspaceId: string) {
    const file = process.env.VERIQ_TEST_AI_TARGETS_FILE;
    if (!file) return;
    const database = new URL(process.env.VERIQ_DATABASE_URL ?? "");
    if (
        file !== process.env.VERIQ_AI_TARGETS_FILE ||
        basename(file) !== "browser-ai-targets.json" ||
        !["localhost", "127.0.0.1", "[::1]"].includes(database.hostname) ||
        !/^\/veriq_[a-z0-9_]+_test$/.test(database.pathname)
    )
        throw new Error("Expected an isolated model fixture");
    const port = Number(process.env.VERIQ_TEST_MODEL_PORT ?? "18890");
    const baseURL = "http://127.0.0.1:" + port + "/v1";
    const entries = JSON.parse(readFileSync(file, "utf8")) as {
        workspaceId: string;
        baseURL: string;
        adapter: string;
    }[];
    if (entries.some((entry) => entry.baseURL !== baseURL || entry.adapter !== "OPENAI_COMPATIBLE"))
        throw new Error("Unexpected fixture target");
    if (entries.some((entry) => entry.workspaceId === workspaceId)) return;
    const temp = file + "." + randomUUID();
    writeFileSync(
        temp,
        JSON.stringify([...entries, { workspaceId, baseURL, adapter: "OPENAI_COMPATIBLE", address: "127.0.0.1" }]),
        { flag: "wx", mode: 0o600 },
    );
    renameSync(temp, file);
}
