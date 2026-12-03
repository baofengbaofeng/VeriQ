/**
 * 定位表单夹具通过隔离桥接只公开临时表查询通道，参数验证和筛选由主进程的实际本地表实现执行。
 */
import { contextBridge, ipcRenderer } from "electron";
contextBridge.exposeInMainWorld("locatorFixtureTable", (command: unknown) =>
    ipcRenderer.invoke("fixture:locator-table", command),
);
