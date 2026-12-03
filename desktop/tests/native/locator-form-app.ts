/**
 * 定位表单夹具在独立档案中启动隔离窗口，主进程仅接受该窗口主框架的请求并执行真实本地查询。
 */
import { app, BrowserWindow, ipcMain } from "electron";
import { join } from "node:path";
import { LocalTables } from "../../src/main/local/local-tables";
const profile = process.argv.at(-1)!;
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
