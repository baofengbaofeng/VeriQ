import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { validateSchema, type OfflineResultV1 } from "../../../packages/contracts/src/index";
import { LocalStore } from "../../../runtime/src/offline/store";

/**
 * The historical-compatibility fixture writes clearly marked old-format records only into its own test profile.
 *
 * They support offline authorization read verification and invoke no retired execution or upload; two synthetic records
 * belong to the current and another workspace, and readers must isolate them. Historical pass results keep the
 * offline source and blocking gate and do not impersonate online receipts.
 */
export async function seedHistoricalReports(profile: string, workspaceId: string) {
    const root = join(profile, "offline");
    const store = await LocalStore.open(root);
    store.close();
    const runId = randomUUID();
    const foreignRunId = randomUUID();
    const foreignWorkspaceId = randomUUID();
    const result: OfflineResultV1 = {
        schemaVersion: "1.0",
        workspaceId,
        bundleId: randomUUID(),
        localRunId: runId,
        deviceId: randomUUID(),
        source: "OFFLINE_IMPORT",
        trustStatus: "USER_REGISTERED",
        dirty: false,
        revocationStatus: "UNKNOWN",
        manifestSha256: "1".repeat(64),
        startedAt: "2020-01-01T00:00:00Z",
        finishedAt: "2020-01-01T00:00:01Z",
        outcome: "PASSED",
        actualEnvironment: {
            schemaVersion: "1.0",
            baseURL: "https://historical-fixture.invalid",
            apiBaseURL: "https://historical-fixture.invalid",
            allowedOrigins: ["https://historical-fixture.invalid"],
            locale: "en",
            timezone: "UTC",
            roles: [
                {
                    roleKey: "reader",
                    authAdapterVersionId: randomUUID(),
                    secretRef: "historical-fixture",
                    secretVersionId: randomUUID(),
                },
            ],
        },
        attempts: [
            {
                attemptId: randomUUID(),
                caseVersionId: randomUUID(),
                attemptNo: 1,
                outcome: "PASSED",
                cleanupStatus: "NOT_REQUIRED",
                processStopped: true,
                lastSequence: 0,
                events: [],
                artifacts: [],
            },
        ],
    };
    if (validateSchema("OfflineResultV1", result).length) throw new Error("HISTORICAL_FIXTURE_INVALID");
    const database = new DatabaseSync(join(root, "veriq.sqlite"));
    try {
        const insert = database.prepare(
            "INSERT INTO veriq_local_runs(run_id,workspace_id,run_created_at,state,result) VALUES(?,?,?,'FINISHED',?)",
        );
        insert.run(runId, workspaceId, result.startedAt, JSON.stringify(result));
        insert.run(
            foreignRunId,
            foreignWorkspaceId,
            result.startedAt,
            JSON.stringify({ ...result, localRunId: foreignRunId, workspaceId: foreignWorkspaceId }),
        );
    } finally {
        database.close();
    }
    return { runId, foreignRunId, foreignWorkspaceId, result };
}
