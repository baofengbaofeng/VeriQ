import { requirePresent } from "@veriq/contracts/required";
import { RecordingDrafts } from "../../src/main/recording/recording-drafts";
import { scopedLocalCommand } from "../../src/main/local/local-selection";
import { app, BrowserWindow, ipcMain, protocol } from "electron";
import { join } from "node:path";
import { authorizeSender } from "../../src/main/ipc/scope";
import { LocalTableUploads } from "../../src/main/local/local-table-upload";
import { tableUploadChannel } from "../../src/shared/table-transfer";
import { LocalTables } from "../../src/main/local/local-tables";

/**
 * Use the production preload and the main process's temporary query handler, and the independent test window
 * loads only the fixed local document and creates no cloud session.
 */
const profile = requirePresent(process.argv.at(-1));
app.setPath("userData", profile);
protocol.registerSchemesAsPrivileged([{ scheme: "veriq", privileges: { standard: true, secure: true } }]);
app.whenReady().then(async () => {
    protocol.handle(
        "veriq",
        () => new Response("<main>Local tables</main>", { headers: { "content-type": "text/html" } }),
    );
    const window = new BrowserWindow({
        webPreferences: { preload: join(profile, "preload.cjs"), sandbox: true, contextIsolation: true },
    });
    let clock = Date.now();
    const tables = new LocalTables(() => clock);
    Reflect.set(globalThis, "expireLocalTables", () => {
        clock += 31 * 60 * 1000;
    });
    const checks: { id: string; accepted: boolean }[] = [];
    Reflect.set(globalThis, "bindingChecks", checks);
    const drafts = new RecordingDrafts(join(profile, "drafts.sqlite"));
    app.once("will-quit", () => drafts.close());
    let selected = "11111111-1111-4111-8111-111111111111";
    const delayed = Promise.withResolvers<void>();
    const receipt: string[] = [];
    Reflect.set(globalThis, "cloudReceipt", receipt);
    Reflect.set(globalThis, "releaseCloudReceipt", delayed.resolve);
    const uploads = new LocalTableUploads();
    ipcMain.on(tableUploadChannel, (event, input) => {
        void uploads.accept(requirePresent(event.ports[0]), async (read) => {
            if (!event.senderFrame) throw new Error("IPC_SENDER_DENIED");
            authorizeSender(
                { id: event.sender.id, frame: event.senderFrame, url: event.senderFrame.url },
                { id: window.webContents.id, frame: window.webContents.mainFrame },
            );
            if (input.workspaceId !== selected) throw new Error("WORKSPACE_SCOPE_MISMATCH");
            const rows = await read(input.rows);
            return tables.dispatch(selected, { ...input, rows });
        });
    });
    ipcMain.handle("veriq:desktop", (event, operation, input) => {
        if (!event.senderFrame) throw new Error("IPC_SENDER_DENIED");
        authorizeSender(
            { id: event.sender.id, frame: event.senderFrame, url: event.senderFrame.url },
            { id: window.webContents.id, frame: window.webContents.mainFrame },
        );
        if (operation === "cloud" && input.params?.workspaceId === selected) {
            if (input.operation === "createTableQuery") {
                receipt.push("created");
                return delayed.promise.then(() => ({
                    id: "committed",
                    revision: 1,
                    expiresAt: "2099-01-01T00:00:00Z",
                }));
            }
            if (input.operation === "closeTableQuery" && input.params.queryId === "committed") {
                receipt.push("closed");
                return;
            }
        }
        if (operation === "recordingDraft") {
            if (input.workspaceId !== selected || input.owner !== "fixture")
                throw new Error("WORKSPACE_SCOPE_MISMATCH");
            return drafts.dispatch("fixture", input);
        }
        if (operation === "local")
            return scopedLocalCommand(
                input,
                async () => {
                    if (input.operation !== "select") throw new Error("IPC_OPERATION_DENIED");
                    selected = input.workspaceId;
                },
                () => {
                    uploads.clear();
                    tables.clear();
                },
            );
        if (input?.rows instanceof Uint8Array && input.rows.byteLength > 1024 * 1024)
            throw new Error("OVERSIZED_INLINE_IPC_FRAME");
        if (operation !== "localTable" || input.workspaceId !== selected) throw new Error("WORKSPACE_SCOPE_MISMATCH");
        if (input.action === "choice") {
            const check = { id: input.id, accepted: false };
            checks.push(check);
            const result = tables.dispatch(selected, input);
            check.accepted = true;
            return result;
        }
        return tables.dispatch(selected, input);
    });
    await window.loadURL("veriq://app/index.html");
});
