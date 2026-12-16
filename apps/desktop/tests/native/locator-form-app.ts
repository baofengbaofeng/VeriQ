/**
 * The locator form fixture starts an isolated window in an independent profile, and the main process accepts
 * requests only from the main frame of that window and performs real local queries.
 */
import { requirePresent } from "@veriq/contracts/required";
import { app, BrowserWindow, ipcMain } from "electron";
import { join } from "node:path";
import { LocalTables } from "../../src/main/local/local-tables";
const profile = requirePresent(process.argv.at(-1));
app.setPath("userData", profile);
app.whenReady().then(async () => {
    const window = new BrowserWindow({
        width: 1280,
        height: 800,
        useContentSize: true,
        webPreferences: { preload: join(profile, "recording.cjs"), sandbox: true, contextIsolation: true },
    });
    const tables = new LocalTables();
    ipcMain.handle("fixture:locator-table", (event, command) => {
        if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
            throw Error("IPC_SENDER_DENIED");
        return tables.dispatch("locator-fixture", command);
    });
    await window.loadFile(join(profile, "inputs.html"));
});
