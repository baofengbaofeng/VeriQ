/**
 * 独立定位表单夹具只公开临时查询通道，查询与筛选使用主进程的生产实现。
 */
import { contextBridge, ipcRenderer } from "electron";
contextBridge.exposeInMainWorld("locatorFixtureTable", (command: unknown) =>
    ipcRenderer.invoke("fixture:locator-table", command),
);
