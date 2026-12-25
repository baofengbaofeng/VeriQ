import assert from "node:assert/strict";
import test from "node:test";
import {
    localRetentionDefaults,
    parseLocalRetentionCommand,
    parseLocalRetentionOutcome,
} from "../src/shared/retention-policy.ts";
import { desktopErrorMessage } from "../src/shared/desktop-errors.ts";

const workspaceId = "11111111-1111-4111-8111-111111111111";

/**
 * The retention protocol only permits workspaces and bounded numeric policies supported by the actual maintainer,
 * and the test verifies normal capability and rejection of over-limit, fractional and path-expansion values; it
 * does not rely on scanning source keywords, nor pass off a pure protocol test as proof that SQLite, native files
 * or actual deletion have run.
 */
test("retention policy permits bounded commands and refuses filesystem extensions", () => {
    const command = { operation: "pruneCache", workspaceId, ...localRetentionDefaults };
    assert.deepEqual(parseLocalRetentionCommand(command), command);
    for (const values of [
        { ...command, metadataDays: 0 },
        { ...command, bundleDays: 3651 },
        { ...command, rawSuccessDays: 1.5 },
        { ...command, rawFailureDays: Number.NaN },
        { ...command, batchSize: 101 },
        { ...command, workspaceId: "../other" },
        { ...command, profileRoot: "/other/profile" },
        { ...command, confirmed: true },
    ])
        assert.throws(() => parseLocalRetentionCommand(values), /LOCAL_RETENTION_INPUT_INVALID/);
});

/**
 * User messages keep bounded machine error codes but must explain busy or unconfirmed results and strip
 * host-private paths and system stack traces from exceptions; both Chinese and English provide next actions, and
 * an unknown error cannot echo the unfiltered raw exception body just because it has no entry.
 */
test("desktop errors provide actionable languages without exposing raw host messages", () => {
    assert.match(desktopErrorMessage(new Error("AGENT_BUSY"), "en"), /Wait for completion/);
    assert.match(desktopErrorMessage("LOCAL_RETENTION_INPUT_INVALID", "zh"), /3650/);
    for (const language of ["zh", "en"] as const) {
        const message = desktopErrorMessage(
            new Error("Read failed at /private/user/secret-file: UNKNOWN_NATIVE_ERROR"),
            language,
        );
        assert.match(message, /DESKTOP_OPERATION_FAILED/);
        assert.doesNotMatch(message, /secret-file|\/private\/user/);
    }
    assert.match(desktopErrorMessage("AGENT_REQUEST_TIMEOUT", "en"), /rollback is not guaranteed/);
    assert.match(
        desktopErrorMessage("Error invoking remote method 'veriq:desktop': Error: UNKNOWN_NATIVE_ERROR", "en"),
        /UNKNOWN_NATIVE_ERROR/,
    );
});

/**
 * A cleanup receipt must keep the actual non-negative counts and contain only restricted protocol fields, and must
 * not turn a missing result, unknown path or unconfirmed count into an empty success; result parsing happens after
 * the real maintenance, so this test covers only the projection boundary and does not claim that native retirement
 * has rolled back or completed.
 */
test("retention outcome rejects empty success and unexpected filesystem data", () => {
    const outcome = {
        examinedRuns: 3,
        rawRetiredRuns: 1,
        metadataRetiredRuns: 0,
        bundlesRetired: 1,
        retained: 2,
        hasMore: true,
    };
    assert.deepEqual(parseLocalRetentionOutcome(outcome), outcome);
    for (const value of [
        undefined,
        {},
        { ...outcome, retained: -1 },
        { ...outcome, hasMore: "true" },
        { ...outcome, files: ["/private/profile"] },
    ])
        assert.throws(() => parseLocalRetentionOutcome(value), /LOCAL_RETENTION_RESULT_INVALID/);
});

test("desktop maintenance guidance covers disk pause and retained scratch in both languages", () => {
    assert.match(desktopErrorMessage("RUNTIME_STORAGE_LOW", "zh"), /磁盘空间不足，领取已暂停/);
    assert.match(desktopErrorMessage("RUNTIME_STORAGE_LOW", "en"), /Insufficient disk space; claiming is paused/);
    assert.match(desktopErrorMessage("RUNTIME_STORAGE_UNAVAILABLE", "zh"), /无法确认磁盘可用空间，领取已暂停/);
    assert.match(desktopErrorMessage("RUNTIME_STORAGE_UNAVAILABLE", "en"), /Disk capacity could not be verified/);
    assert.match(desktopErrorMessage("RUNTIME_SCRATCH_CLEANUP_PENDING", "zh"), /暂存未自动清理，需管理员核对/);
    assert.match(desktopErrorMessage("RUNTIME_SCRATCH_CLEANUP_PENDING", "en"), /Scratch was retained/);
});

test("device operations give scoped recovery instructions without echoing private data", () => {
    assert.match(desktopErrorMessage("AGENT_REJECTED", "zh"), /部分更改可能已生效/);
    assert.match(desktopErrorMessage("AGENT_REJECTED", "en"), /may have taken effect/);
    assert.match(desktopErrorMessage("AGENT_INVALID", "en"), /before submitting again/);
    assert.match(desktopErrorMessage("AGENT_RESULT_UNKNOWN", "zh"), /避免重复提交/);
    assert.match(desktopErrorMessage("AGENT_RESULT_UNKNOWN", "en"), /before submitting again/);
    assert.match(desktopErrorMessage("AGENT_STOP_UNCONFIRMED", "zh"), /隔离槽位/);
    assert.match(desktopErrorMessage("AGENT_STOP_UNCONFIRMED", "en"), /pending uploads/);
    assert.match(desktopErrorMessage("ENROLLMENT_DENIED", "en"), /new code/);
    assert.match(desktopErrorMessage("DEVICE_STORAGE_UNAVAILABLE", "zh"), /系统密钥库/);
    assert.doesNotMatch(desktopErrorMessage("DEVICE_STORAGE_UNAVAILABLE /private/token", "en"), /private\/token/);
});

test("desktop update guidance matches native archive preparation failures", () => {
    for (const language of ["zh", "en"] as const) {
        const message = (code: string) => desktopErrorMessage(new Error(code), language);
        assert.match(message("DESKTOP_PACKAGED_UPDATE_REQUIRED"), /公钥|public key/);
        assert.match(message("UPDATE_SAME_VERSION"), /当前版本|current version/);
        const rejected = message("UPDATE_VERIFICATION_FAILED");
        for (const extension of [".tar.gz", ".sha256", ".sig"]) assert.ok(rejected.includes(extension));
    }
});
