import { dirname, join, isAbsolute, win32, delimiter } from "node:path";

/**
 * The business execution worker environment is constructed by the trusted Node host and carries only fixed execution
 * directories, the provider module, and an explicitly selected display connection; the page cannot pass an environment
 * variable set, and the device token and business credentials are not inherited into the child process environment
 * because of visible mode.
 */
export function workerEnvironment(
    tmp: string,
    providerModule: string,
    headless: boolean,
    trustedHost: NodeJS.ProcessEnv = process.env,
    execution: { platform?: NodeJS.Platform; runnerExecutable?: string } = {},
): Record<string, string> {
    const platform = execution.platform ?? process.platform;
    const executable = execution.runnerExecutable ?? process.execPath;
    /**
     * The Windows system directory is read only from the trusted host and validated as an absolute local drive path,
     * and
     * the system variables required by browser launch are listed explicitly; it must not reuse the entire host PATH or
     * bring device credentials and loader options into the business worker.
     */
    if (platform === "win32") {
        const system = trustedHost.SystemRoot ?? trustedHost.SYSTEMROOT;
        // biome-ignore lint/suspicious/noControlCharactersInRegex: reject path control chars and DEL; safety, not typo
        if (!system || !/^[A-Za-z]:\\/.test(system) || system.length > 260 || /[\x00-\x1f\x7f;]/.test(system))
            throw new Error("WINDOWS_SYSTEM_ROOT_INVALID");
        return {
            SystemRoot: system,
            WINDIR: system,
            PATH: [win32.dirname(executable), win32.join(system, "System32")].join(";"),
            TEMP: tmp,
            TMP: tmp,
            VERIQ_EXECUTION_CONTEXT_MODULE: providerModule,
        };
    }
    const display: Record<string, string> = {};
    if (!headless && platform === "linux") {
        const value = trustedHost.DISPLAY;
        if (
            !value ||
            !/^:[0-9]{1,5}(?:\.[0-9]{1,2})?$/.test(value) ||
            Array.from(value).some((character) => character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127)
        )
            throw new Error("VISIBLE_DISPLAY_UNAVAILABLE");
        display.DISPLAY = value;
        const authority = trustedHost.XAUTHORITY;
        if (authority !== undefined) {
            if (
                !isAbsolute(authority) ||
                authority.length > 4096 ||
                Array.from(authority).some(
                    (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
                )
            )
                throw new Error("VISIBLE_AUTHORITY_INVALID");
            display.XAUTHORITY = authority;
        }
    }
    return {
        ...display,
        PATH: [dirname(executable), "/usr/bin", "/bin"].join(delimiter),
        TMPDIR: tmp,
        XDG_CACHE_HOME: join(tmp, "cache"),
        XDG_CONFIG_HOME: join(tmp, "config"),
        VERIQ_EXECUTION_CONTEXT_MODULE: providerModule,
    };
}
