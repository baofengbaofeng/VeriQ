import { diagnosticCode, getLogger } from "@veriq/runtime/diagnostics";
import { desktopErrorMessage } from "../shared/desktop-errors";
import { app, dialog, Menu, nativeImage, Tray, type MenuItemConstructorOptions } from "electron";

/**
 * The lifecycle menu uses Electron system APIs to provide the same explicit actions for the Dock, menu bar, and
 * supported trays, with quitting the UI and stopping the Agent each calling an existing host confirmation flow; closing
 * a window or a login-startup setting is never secretly turned into cancelling tests, executing commands, or
 * registering a system service. Mac keeps the
 * Dock activation restoring the window while also providing a visible menu bar icon, and Windows and KDE use the system
 * tray. Linux environments without tray support continue to minimize the window, avoiding losing the recovery entry
 * point after hiding. Login items are provided only on real Mac/Windows installations, and what is opened is the local
 * GUI, with the Agent starting along its existing independent lifecycle. Quit, Cmd+Q, and renderer buttons in the
 * system menu must share the same confirmation boundary. The icon is a local PNG stored with the source, not dependent
 * on the network, a system theme path, or a single-pixel placeholder.
 */
export function installLifecycleMenu(actions: {
    show: () => void;
    quit: () => Promise<void>;
    stop: () => Promise<void>;
    update: () => Promise<void>;
    diagnostics: () => Promise<void>;
    report: (error: unknown) => void;
}): Tray | undefined {
    const run = (action: () => Promise<void>) => () => {
        void action().catch(actions.report);
    };
    const canLogin = app.isPackaged && ["darwin", "win32"].includes(process.platform);
    const login = (): MenuItemConstructorOptions => ({
        label: "登录时打开 VeriQ / Open at login",
        type: "checkbox",
        enabled: canLogin,
        checked: canLogin && app.getLoginItemSettings().openAtLogin,
        click: (item) => {
            try {
                app.setLoginItemSettings({ openAtLogin: item.checked, path: process.execPath });
                if (app.getLoginItemSettings().openAtLogin !== item.checked)
                    throw new Error("DESKTOP_LOGIN_ITEM_UNCONFIRMED");
            } catch (error) {
                actions.report(error);
            }
        },
    });
    const application: MenuItemConstructorOptions[] = [
        { label: "打开 VeriQ / Open", click: actions.show },
        { label: "版本与诊断 / Versions and diagnostics", click: run(actions.diagnostics) },
        {
            label: "准备已验证升级或回滚 / Prepare verified update",
            click: run(actions.update),
            enabled: app.isPackaged,
        },
        { type: "separator" },
        login(),
        { label: "停止后台 / Stop Agent", click: run(actions.stop) },
        {
            label: "退出界面，保留后台 / Quit UI",
            accelerator: "CmdOrCtrl+Q",
            click: run(actions.quit),
        },
    ];
    Menu.setApplicationMenu(
        Menu.buildFromTemplate([
            { label: "VeriQ", submenu: application },
            {
                label: "编辑 / Edit",
                submenu: [
                    { role: "undo" },
                    { role: "redo" },
                    { type: "separator" },
                    { role: "cut" },
                    { role: "copy" },
                    { role: "paste" },
                    { role: "selectAll" },
                ],
            },
            {
                label: "窗口 / Window",
                submenu: [
                    { label: "显示工作台 / Show workspace", click: actions.show },
                    { role: "minimize" },
                    { role: "zoom" },
                ],
            },
        ]),
    );
    const supportsTray =
        ["darwin", "win32"].includes(process.platform) ||
        process.env.XDG_CURRENT_DESKTOP?.toLowerCase().includes("kde");
    if (!supportsTray) return undefined;
    const icon = nativeImage.createFromBuffer(
        Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAABYAAAAWCAYAAADEtGw7AAAAUUlEQVR4nGNgGJZALfbYfximqmG4ME0MJdlwUgwl2nBiNJJlOCmKB95" +
                "gciKFKD1Dz2BiFdIsVVDFYKqlY3waB2+2JsVwZHVEG4zLErIMGNkAAL0fbRD05215AAAAAElFTkSuQmCC",
            "base64",
        ),
    );
    if (process.platform === "darwin") icon.setTemplateImage(true);
    const tray = new Tray(icon);
    tray.setToolTip("VeriQ — UI and Agent have separate lifecycles");
    tray.on("click", actions.show);
    tray.setContextMenu(Menu.buildFromTemplate(application));
    return tray;
}

/**
 * Native menu failures show a limited error code to the user, and the log keeps only an English classification without
 * echoing private directories, certificate bodies, or system exception stacks; every asynchronous menu Promise has an
 * explicit rejection handler, so a signing or stop failure cannot cause a silent hang. The UI error message does not
 * claim an unknown operation was rolled back, and the user can continue opening diagnostics and performing recovery.
 * Dialogs use system windows, so the renderer does not participate in constructing confirmation results or reading
 * host error objects.
 */
export function reportLifecycleError(error: unknown): void {
    const code =
        error instanceof Error && /^[A-Z0-9_]{1,100}$/.test(error.message) ? error.message : "DESKTOP_LIFECYCLE_FAILED";
    getLogger("desktop.lifecycle").error("desktop.lifecycle_failed", {
        code: diagnosticCode(error, "DESKTOP_LIFECYCLE_FAILED"),
    });
    dialog.showErrorBox(
        "VeriQ",
        desktopErrorMessage(code, app.getLocale().toLowerCase().startsWith("zh") ? "zh" : "en"),
    );
}
