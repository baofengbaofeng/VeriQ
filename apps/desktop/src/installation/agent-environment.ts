/**
 * The standalone Agent inherits only the limited system environment needed by the current desktop session; Node load
 * injection, dynamic library overrides, and other VERIQ development paths are not passed through. The pinned Node
 * version probe and the actual launch use the same environment, so the probe cannot be trusted while the real
 * background executes different preload code.
 * The display, session bus, and user directory are facts needed by the host GUI/system credential service and do not
 * come from renderer business parameters.
 * PATH is fixed to system directories, and the standalone engine and browser always use verified absolute physical
 * paths.
 * The proxy comes only from existing host configuration validation results, its URL contains no credentials, and when
 * unconfigured it does not secretly inherit another proxy source.
 * A new object is returned without rewriting the main-process environment, so quitting the window does not affect
 * other applications or system login settings.
 */
export function agentEnvironment(proxy: string): NodeJS.ProcessEnv {
    const allowed = [
        "HOME",
        "USER",
        "LOGNAME",
        "LANG",
        "LC_ALL",
        "TMPDIR",
        "TEMP",
        "TMP",
        "DISPLAY",
        "WAYLAND_DISPLAY",
        "XAUTHORITY",
        "XDG_RUNTIME_DIR",
        "XDG_CURRENT_DESKTOP",
        "DBUS_SESSION_BUS_ADDRESS",
        "SystemRoot",
        "WINDIR",
        "USERPROFILE",
        "LOCALAPPDATA",
        "APPDATA",
        "ProgramData",
    ];
    const environment: NodeJS.ProcessEnv = {};
    for (const name of allowed) if (process.env[name] !== undefined) environment[name] = process.env[name];
    environment.PATH =
        process.platform === "win32"
            ? `${process.env.SystemRoot ?? "C:\\Windows"}\\System32`
            : "/usr/bin:/bin:/usr/sbin:/sbin";
    if (proxy)
        Object.assign(environment, {
            HTTPS_PROXY: proxy,
            HTTP_PROXY: proxy,
            NODE_USE_ENV_PROXY: "1",
        });
    return environment;
}
