import { requirePresent } from "@veriq/contracts/required";
import assert from "node:assert/strict";
import test from "node:test";
import {
    rendererTarget,
    parseRendererEndpoint,
    verifyRendererBinding,
    type RendererRoleSource,
} from "../../../tests/e2e/desktop/renderer-fault";

type Metric = { pid: number; type: string; creationTime: number };
const rendererPid = process.pid + 100000;
const validMetrics = (): Metric[] => [
    { pid: process.pid, type: "Browser", creationTime: 1000 },
    { pid: rendererPid, type: "Tab", creationTime: 2000 },
];

/**
 * This provides only the minimal controlled metrics from official interfaces to verify the role rejection contract,
 * and does not read or terminate the host processes behind these numbers; the actual driver must first pass the same
 * function's two-step verification before the fixed pidfd helper may start.
 */
function source(metrics: Metric[] = validMetrics(), windowId = 1, contentsId = 1): RendererRoleSource {
    return {
        BrowserWindow: {
            getAllWindows: () => [
                {
                    id: windowId,
                    webContents: {
                        id: contentsId,
                        getURL: () => "veriq://app/index.html",
                        getOSProcessId: () => rendererPid,
                    },
                },
            ],
        },
        app: { getAppMetrics: () => metrics },
    };
}

/**
 * Full target returned only when the official Browser/Tab roles match the same main-window PID with stable creation
 * times, and the second verification must accept an identical snapshot; this pure role check has no signaling
 * capability, so a passing result cannot replace actual Electron fault recovery.
 */
test("official Browser and Tab metrics bind a stable app renderer", () => {
    const initial = rendererTarget(source());
    assert.equal(initial.mainPid, process.pid);
    assert.equal(initial.rendererPid, rendererPid);
    assert.equal(initial.mainCreationTime, 1000);
    assert.equal(initial.rendererCreationTime, 2000);
    assert.deepEqual(rendererTarget(source(), initial), initial);
});

/**
 * Missing any official process metric, duplicate metrics for the same PID, or a wrong Browser/Tab role must all be
 * rejected, and identity cannot be completed just because a process title contains a word; rejection happens before
 * any target snapshot usable by the signal helper is produced.
 */
test("missing duplicate and wrong official roles are rejected", () => {
    const [main, renderer] = validMetrics();
    for (const metrics of [
        [],
        [requirePresent(main)],
        [requirePresent(renderer)],
        [requirePresent(main), requirePresent(main), requirePresent(renderer)],
        [requirePresent(main), requirePresent(renderer), requirePresent(renderer)],
        [{ ...requirePresent(main), type: "Tab" }, requirePresent(renderer)],
        [requirePresent(main), { ...requirePresent(renderer), type: "GPU" }],
    ]) {
        assert.throws(() => rendererTarget(source(metrics)), /METRIC_ROLE_MISMATCH/);
    }
});

/**
 * Creation times must be positive and finite; zero, negative and non-numeric values cannot be treated as a default
 * identity. The main process and renderer are validated separately, so an invalid time on one side cannot let the
 * other side's correct PID stand in as sufficient fault authorization.
 */
test("both official creation times must be positive and finite", () => {
    for (const index of [0, 1]) {
        for (const creationTime of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
            const metrics = validMetrics();
            metrics[index] = { ...requirePresent(metrics[index]), creationTime };
            assert.throws(() => rendererTarget(source(metrics)), /METRIC_TIME_INVALID/);
        }
    }
});

/**
 * After the listener is installed, the second sample must still point to the original window, contents and both
 * creation times, and any drift must stop further fault signals; multiple windows or non-app URLs are also rejected
 * so that Trace or other pages are not mistaken for the target.
 */
test("changed official identity or app window is rejected on revalidation", () => {
    const initial = rendererTarget(source());
    for (const index of [0, 1]) {
        const metrics = validMetrics();
        metrics[index] = {
            ...requirePresent(metrics[index]),
            creationTime: requirePresent(metrics[index]).creationTime + 1,
        };
        assert.throws(() => rendererTarget(source(metrics), initial), /METRIC_IDENTITY_CHANGED/);
    }
    assert.throws(() => rendererTarget(source(validMetrics(), 2), initial), /METRIC_IDENTITY_CHANGED/);
    assert.throws(() => rendererTarget(source(validMetrics(), 1, 2), initial), /METRIC_IDENTITY_CHANGED/);
    const moved = source([
        { pid: process.pid, type: "Browser", creationTime: 1000 },
        { pid: rendererPid + 1, type: "Tab", creationTime: 2000 },
    ]);
    const movedWindow = requirePresent(moved.BrowserWindow.getAllWindows()[0]);
    movedWindow.webContents.getOSProcessId = () => rendererPid + 1;
    moved.BrowserWindow.getAllWindows = () => [movedWindow];
    assert.throws(() => rendererTarget(moved, initial), /METRIC_IDENTITY_CHANGED/);
    assert.throws(() => rendererTarget(source(), { ...initial, mainPid: process.pid + 1 }), /METRIC_IDENTITY_CHANGED/);
    const multiple = source();
    const window = requirePresent(multiple.BrowserWindow.getAllWindows()[0]);
    multiple.BrowserWindow.getAllWindows = () => [window, window];
    assert.throws(() => rendererTarget(multiple), /APP_WINDOW_REQUIRED/);
    const other = source();
    const otherWindow = requirePresent(other.BrowserWindow.getAllWindows()[0]);
    otherWindow.webContents.getURL = () => "http://127.0.0.1/";
    other.BrowserWindow.getAllWindows = () => [otherWindow];
    assert.throws(() => rendererTarget(other), /APP_WINDOW_REQUIRED/);
});

/**
 * The reattach endpoint may come only from a bounded Chromium private port file, with a fixed loopback host and a
 * strict browser path; out-of-range content or embedded URLs are rejected without echoing the capability.
 */
test("recovered driver accepts only bounded loopback Chromium port records", () => {
    const path = "/devtools/browser/12345678-1234-4234-8234-123456789abc";
    assert.equal(parseRendererEndpoint(Buffer.from(`12345\n${path}\n`)), `ws://127.0.0.1:12345${path}`);
    for (const raw of [
        "",
        `0\n${path}`,
        `65536\n${path}`,
        `0123\n${path}`,
        `-1\n${path}`,
        `1234\nws://evil.invalid${path}`,
        `1234\n${path}\nextra`,
        `1234\n${path}?token=secret`,
        `1234\n/devtools/page/12345678-1234-4234-8234-123456789abc`,
        `1234\n${path}\0`,
        `1234\n${path}\n\n`,
        `1234\n${path}\r`,
        "x".repeat(513),
    ])
        assert.throws(() => parseRendererEndpoint(Buffer.from(raw)), /^Error: RENDERER_DEVTOOLS_ENDPOINT_INVALID$/);
});

/**
 * The reattach page resolves the original window and new renderer through the official target and checks webContents
 * against the main process, rejecting any identity drift.
 */
test("recovered driver rejects cross-target or replaced native identities", () => {
    const proof = {
        mainPid: process.pid,
        windowId: 1,
        contentsId: 2,
        oldRendererPid: 10,
        rendererPid: 11,
        targetId: "A".repeat(32),
        url: "veriq://app/index.html",
    };
    let targetId = proof.targetId,
        contentsId = 2,
        windowId = 1,
        pid = 11,
        url = proof.url;
    let missing = false;
    const contents = {
        get id() {
            return contentsId;
        },
        getURL: () => url,
        getOSProcessId: () => pid,
        getOrCreateDevToolsTargetId: () => targetId,
    };
    const native = {
        BrowserWindow: {
            getAllWindows: () => [{ id: windowId, webContents: { id: 2 } }],
        },
        webContents: { fromDevToolsTargetId: () => (missing ? undefined : contents) },
    };
    assert.deepEqual(verifyRendererBinding(native, proof), proof);
    for (const change of [
        () => {
            targetId = "B".repeat(32);
        },
        () => {
            contentsId = 3;
        },
        () => {
            windowId = 3;
        },
        () => {
            pid = 12;
        },
        () => {
            url = "https://foreign.invalid";
        },
        () => {
            missing = true;
        },
    ]) {
        change();
        assert.equal(verifyRendererBinding(native, proof), null);
        targetId = proof.targetId;
        contentsId = 2;
        windowId = 1;
        pid = 11;
        url = proof.url;
        missing = false;
    }
    assert.equal(verifyRendererBinding(native, { ...proof, mainPid: process.pid + 1 }), null);
});

/**
 * New driver identity verification does not accept a fake recovery record that still points to the old renderer, and
 * neither an invalid target format nor a non-app URL can prove itself valid through the reverse lookup.
 */
test("driver recovery proof cannot retain the crashed renderer or change the app origin", () => {
    const proof = {
        mainPid: process.pid,
        windowId: 1,
        contentsId: 2,
        oldRendererPid: 10,
        rendererPid: 10,
        targetId: "A".repeat(32),
        url: "veriq://app/index.html",
    };
    const contents = {
        id: 2,
        getURL: () => proof.url,
        getOSProcessId: () => proof.rendererPid,
        getOrCreateDevToolsTargetId: () => proof.targetId,
    };
    const native = {
        BrowserWindow: { getAllWindows: () => [{ id: 1, webContents: { id: 2 } }] },
        webContents: { fromDevToolsTargetId: () => contents },
    };
    assert.equal(verifyRendererBinding(native, proof), null);
    proof.rendererPid = 11;
    proof.targetId = "invalid";
    assert.equal(verifyRendererBinding(native, proof), null);
    proof.targetId = "A".repeat(32);
    proof.url = "https://foreign.invalid";
    assert.equal(verifyRendererBinding(native, proof), null);
});
