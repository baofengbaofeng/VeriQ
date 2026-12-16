/**
 * The locator form fixture exposes only the temporary-table query channel through the isolated bridge, and
 * parameter validation and filtering are performed by the main process's actual local table implementation.
 */
import { contextBridge, ipcRenderer } from "electron";
contextBridge.exposeInMainWorld("locatorFixtureTable", (command: unknown) =>
    ipcRenderer.invoke("fixture:locator-table", command),
);
