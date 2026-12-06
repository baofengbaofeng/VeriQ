import type * as Electron from "electron";

type Phase =
    | "entry"
    | "already-exited"
    | "observer-installed"
    | "observer-removed"
    | "before-quit"
    | "will-quit"
    | "quit"
    | "dialog-result"
    | "dialog-rejected"
    | "close-called"
    | "native-confirm-sent"
    | "native-confirm-failed"
    | "await-framework-close"
    | "framework-closed"
    | "await-child-close"
    | "child-exit"
    | "child-close"
    | "close-proven";

type Observation = {
    directory: string;
    owner: number;
    windowId?: number;
    action: "install" | "remove" | "write";
    phase?: Phase;
    intent?: "quit" | "cleanup";
    pid?: number | undefined;
    code?: number | null;
    signal?: NodeJS.Signals | null;
    stdoutDestroyed?: boolean | undefined;
    stderrDestroyed?: boolean | undefined;
    stdoutReadable?: boolean | undefined;
    stderrReadable?: boolean | undefined;
};

type Native = Pick<typeof Electron, "app" | "dialog">;

/**
 * Exit diagnostics keep only fixed phases and integer identities; each dedicated main process or test worker
 * writes bounded files separately, and write failure never changes real exit behavior.
 *
 * This function is serialized independently into the Electron main process and cannot capture test closures; native
 * confirmation only observes the original Promise, neither handling keys nor replacing responses.
 */
export function desktopCloseObservation(source: Native | undefined, request: Observation): void {
    const write = (phase: Phase, detail: Record<string, number | boolean | string | null> = {}) => {
        let fd: number | undefined;
        try {
            const fs = process.getBuiltinModule("fs");
            const path = process.getBuiltinModule("path");
            const output = path.join(
                request.directory,
                `desktop-close-${source ? "main" : "worker"}-${process.pid}.log`,
            );
            const line =
                JSON.stringify({ at: Date.now(), owner: request.owner, writerPid: process.pid, phase, ...detail }) +
                "\n";
            if (Buffer.byteLength(line) > 512) return;
            fd = fs.openSync(
                output,
                fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW,
                0o600,
            );
            const stat = fs.fstatSync(fd);
            if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || stat.size > 8192) return;
            const existing = Buffer.alloc(8193);
            const length = fs.readSync(fd, existing, 0, existing.length, 0);
            if (
                length + Buffer.byteLength(line) > 8192 ||
                existing.subarray(0, length).filter((byte) => byte === 10).length >= 64
            )
                return;
            fs.writeSync(fd, line);
        } catch {
            // When the diagnostics file is unwritable, identity mismatches, or the observation budget is
            // exhausted, only this record is dropped; the native dialog and process exit still follow the
            // original control flow.
        } finally {
            if (fd !== undefined) {
                try {
                    process.getBuiltinModule("fs").closeSync(fd);
                } catch {
                    // Descriptor-cleanup exceptions also must not become business exceptions, nor add host paths
                    // or system error text into the bounded exit diagnostics.
                }
            }
        }
    };
    if (request.action === "write") {
        if (!request.phase) return;
        const detail: Record<string, number | boolean | string | null> = {};
        for (const name of ["pid", "code"] as const) {
            const value = request[name];
            if (value === null || (typeof value === "number" && Number.isSafeInteger(value))) detail[name] = value;
        }
        for (const name of ["stdoutDestroyed", "stderrDestroyed", "stdoutReadable", "stderrReadable"] as const) {
            if (typeof request[name] === "boolean") detail[name] = request[name];
        }
        if (request.intent === "quit" || request.intent === "cleanup") detail.intent = request.intent;
        if (
            request.signal === null ||
            (typeof request.signal === "string" && /^SIG[A-Z0-9]{1,12}$/.test(request.signal))
        )
            detail.signal = request.signal;
        write(request.phase, detail);
        return;
    }
    if (!source) return;
    const { app, dialog } = source;
    const key = Symbol.for("veriq.test.desktop.close.observer");
    const owned = app as typeof app & { [key]?: { owner: number; remove: () => void } };
    if (request.action === "remove") {
        const installed = owned[key];
        if (installed?.owner === request.owner) installed.remove();
        return;
    }
    if (owned[key]) return;
    const original = dialog.showMessageBox;
    const beforeQuit = (event: Electron.Event) => write("before-quit", { defaultPrevented: event.defaultPrevented });
    const willQuit = (event: Electron.Event) => write("will-quit", { defaultPrevented: event.defaultPrevented });
    const quit = (_event: Electron.Event, code: number) => {
        write("quit", Number.isSafeInteger(code) ? { code } : {});
        remove();
    };
    const wrapped: typeof original = function (
        this: Electron.Dialog,
        ...args: [Electron.MessageBoxOptions] | [Electron.BaseWindow, Electron.MessageBoxOptions]
    ) {
        const pending = Reflect.apply(original, this, args) as Promise<Electron.MessageBoxReturnValue>;
        try {
            const options = args[args.length - 1] as Electron.MessageBoxOptions;
            const suffix = "退出界面后后台继续。 / Quit UI while Agent continues?";
            const isQuit =
                args.length === 2 &&
                args[0].id === request.windowId &&
                options.type === "warning" &&
                (options.message === suffix ||
                    options.message === "当前有执行或在线领取。 / Active work or polling exists. " + suffix) &&
                options.buttons?.length === 2 &&
                options.buttons[0] === "取消 / Cancel" &&
                options.buttons[1] === "确认 / Confirm" &&
                options.defaultId === 0 &&
                options.cancelId === 0;
            if (isQuit) {
                void pending.then(
                    (answer) => {
                        try {
                            if (Number.isSafeInteger(answer.response) && typeof answer.checkboxChecked === "boolean")
                                write("dialog-result", {
                                    kind: "QUIT",
                                    response: answer.response,
                                    checkboxChecked: answer.checkboxChecked,
                                });
                        } catch {
                            // The native response records only fixed scalars; side-path exceptions do not change the
                            // original Promise state or the result the caller receives.
                        }
                    },
                    () => write("dialog-rejected", { kind: "QUIT" }),
                );
            }
        } catch {
            // Recognize only the product's existing QUIT dialog; return other calls and unsupported shapes unchanged,
            // without saving options or outputting error text or UI messages.
        }
        return pending;
    };
    const remove = () => {
        if (owned[key]?.owner !== request.owner) return;
        if (dialog.showMessageBox === wrapped) dialog.showMessageBox = original;
        app.removeListener("before-quit", beforeQuit);
        app.removeListener("will-quit", willQuit);
        app.removeListener("quit", quit);
        delete owned[key];
        write("observer-removed");
    };
    owned[key] = { owner: request.owner, remove };
    dialog.showMessageBox = wrapped;
    app.on("before-quit", beforeQuit);
    app.on("will-quit", willQuit);
    app.on("quit", quit);
    write("observer-installed");
}
