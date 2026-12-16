import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type _electron } from "../../../apps/desktop/tests/fixtures";
import { desktopCloseObservation } from "./desktop-close-observation";
import type { ChildProcess } from "node:child_process";

const command = promisify(execFile);
const nativeConfirm = fileURLToPath(new URL("./native_confirm.py", import.meta.url));
type Desktop = Awaited<ReturnType<typeof _electron.launch>>;
let observationOwner = 0;

export function observeDesktopProcess(child: ChildProcess) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null)
        throw new Error("TEST_DESKTOP_LIVE_CHILD_REQUIRED");
    const observe = (event: "exit" | "close") =>
        once(child, event).then(([code, signal]) => {
            if (code !== 0 || signal !== null) throw new Error("TEST_DESKTOP_ABNORMAL_EXIT");
        });
    const exited = observe("exit"),
        closed = observe("close");
    void exited.catch(() => {});
    void closed.catch(() => {});
    return { child, exited, closed };
}

type ProcessFacts = ReturnType<typeof observeDesktopProcess>;
const processes = new WeakMap<Desktop, ProcessFacts>();

export function trackDesktop(electron: Desktop) {
    let facts = processes.get(electron);
    if (!facts) {
        const child = electron.process();
        if (!child) throw new Error("TEST_DESKTOP_PROCESS_IDENTITY_UNAVAILABLE");
        facts = observeDesktopProcess(child);
        processes.set(electron, facts);
    }
    return facts;
}

/**
 * Reopening the UI is allowed only after native confirmation and a normal exit of the same subprocess.
 *
 * Standard streams and the original framework-close operation have independent receipts, and all must still
 * pass after the background stops.
 */
export function desktopCloseReceipts(
    facts: ProcessFacts,
    request: Promise<{ confirmed: Promise<void>; framework: Promise<void> }>,
) {
    const framework = request.then((result) => result.framework);
    const exited = new Promise<void>((resolve, reject) => {
        void Promise.all([request.then((result) => result.confirmed), facts.exited]).then(() => resolve(), reject);
        void framework.catch(reject);
    });
    const drained = Promise.all([exited, framework, facts.closed]).then(() => {});
    void drained.catch(() => {});
    return { exited, drained };
}

/**
 * The Linux desktop test exit still goes through production native confirmation.
 *
 * It first registers the owning main window, then sends keys to its modal, and must not bypass confirmation
 * with a framework close; a confirmation failure is reported unchanged, neither force-killing an unknown
 * background nor replacing the dialog return value. Finally it still waits for Electron's real exit and
 * standard-stream closure.
 */
export function startTestDesktopClose(electron: Desktop, intent: "cleanup" | "quit") {
    const facts = trackDesktop(electron);
    const { child } = facts;
    const observation = {
        directory: resolve("..", process.env.VERIQ_DESKTOP_EVIDENCE ?? ".superpowers/sdd/veriq-1/evidence/t19"),
        owner: ++observationOwner,
    };
    const record = (phase: NonNullable<Parameters<typeof desktopCloseObservation>[1]["phase"]>) =>
        desktopCloseObservation(undefined, {
            ...observation,
            action: "write",
            phase,
            intent,
            pid: child.pid,
            code: child.exitCode,
            signal: child.signalCode,
            stdoutDestroyed: child.stdout?.destroyed,
            stderrDestroyed: child.stderr?.destroyed,
            stdoutReadable: child.stdout?.readable,
            stderrReadable: child.stderr?.readable,
        });
    record("entry");
    const request = async () => {
        if (child.exitCode !== null || child.signalCode !== null) {
            record("already-exited");
            throw new Error("TEST_DESKTOP_QUIT_REQUIRES_LIVE_PROCESS");
        }
        const native = await electron.evaluate(({ BrowserWindow }) => {
            const owners = BrowserWindow.getAllWindows().filter(
                (item) => item.webContents.getURL() === "veriq://app/index.html",
            );
            const [owner] = owners;
            if (owners.length !== 1 || !owner) throw new Error("TEST_DESKTOP_MAIN_WINDOW_REQUIRED");
            return {
                nativeId: owner.getNativeWindowHandle().readUInt32LE().toString(),
                windowId: owner.id,
            };
        });
        await electron
            .evaluate(desktopCloseObservation, {
                ...observation,
                windowId: native.windowId,
                action: "install" as const,
            })
            .catch(() => {});
        if (child.exitCode !== null || child.signalCode !== null)
            throw new Error("TEST_DESKTOP_QUIT_REQUIRES_LIVE_PROCESS");
        let frameworkFailed = false;
        const framework = electron.close().then(
            () => record("framework-closed"),
            (error) => {
                frameworkFailed = true;
                throw error;
            },
        );
        record("close-called");
        const confirmNativeQuit = () =>
            expect
                .poll(() => {
                    if (frameworkFailed || child.exitCode !== null || child.signalCode !== null)
                        throw new Error("TEST_DESKTOP_CONFIRMATION_UNAVAILABLE");
                    return command("python", [nativeConfirm, native.nativeId]).then(
                        () => {
                            record("native-confirm-sent");
                            return true;
                        },
                        () => {
                            record("native-confirm-failed");
                            return false;
                        },
                    );
                })
                .toBe(true);
        return { confirmed: confirmNativeQuit(), framework };
    };
    const receipts = desktopCloseReceipts(facts, request());
    // The original receipts are registered synchronously at startup; the timeline here is side-written only, and
    // missing logs must not be treated as process exit or standard-stream closure.
    void facts.exited.then(
        () => record("child-exit"),
        () => record("child-exit"),
    );
    void facts.closed.then(
        () => record("child-close"),
        () => record("child-close"),
    );
    void receipts.drained.then(
        () => record("close-proven"),
        () => {
            if (child.exitCode === null && child.signalCode === null)
                void electron
                    .evaluate(desktopCloseObservation, { ...observation, action: "remove" as const })
                    .catch(() => {});
        },
    );
    return receipts;
}

const ordinary = new WeakMap<Desktop, Promise<void>>();
export function closeTestDesktop(electron: Desktop): Promise<void> {
    let drained = ordinary.get(electron);
    if (!drained) {
        drained = startTestDesktopClose(electron, "cleanup").drained;
        ordinary.set(electron, drained);
    }
    return drained;
}
