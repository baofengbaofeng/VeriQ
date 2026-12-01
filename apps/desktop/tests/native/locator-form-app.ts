/**
 * 定位表单的独立本地窗口复用真实主进程查询，测试不连接开发数据库。
 */
import { app, BrowserWindow, ipcMain } from "electron";
import { join } from "node:path";
import { LocalTables } from "../../src/main/local-tables";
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
