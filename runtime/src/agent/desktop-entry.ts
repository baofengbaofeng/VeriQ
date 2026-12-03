import { diagnosticCode, getLogger, installDiagnosticConsole, withDiagnosticContext } from "../diagnostics/log.ts";
import { join, basename, dirname } from "node:path";
import { unlink } from "node:fs/promises";
import type { AgentConfiguration } from "./desktop-service.ts";
import { isIndependentNode24 } from "../distribution/node-version.ts";

const logger = getLogger("desktop.agent");
installDiagnosticConsole("desktop.agent.console");

/**
 * The standalone Node24 background entry reads only the private configuration already written by the host and offers
 * restricted local commands through the existing nonce broker; a stale socket may be deleted only while the lock is
 * held, preventing a concurrent UI launch from seizing a live background.
 */
async function main() {
    if (!isIndependentNode24(process.versions)) throw new Error("INDEPENDENT_NODE24_REQUIRED");
    const root = process.argv[2];
    if (!root) throw new Error("AGENT_PROFILE_REQUIRED");
    // Compatibility conditions and required parameters are established before execution modules finish loading, so the
    // rejection entry does not need to initialize browsers, credential providers, or resolve the whole runtime graph.
    const [
        { acquireDesktopProfileOwner },
        { AttemptBroker },
        { privateDirectory, readPrivate, updatePrivate, removePrivate },
        { assertRuntimeRole },
        { DesktopAgent },
        { loadDesktopRuntime },
        { installedCredentials },
    ] = await Promise.all([
        import("../credentials/ownership.ts"),
        import("../execution/broker.ts"),
        import("../host/private-files.ts"),
        import("../distribution/runtime.ts"),
        import("./desktop-service.ts"),
        import("../distribution/desktop.ts"),
        import("../credentials/host.ts"),
    ]);
    process.title = "veriq_agent";
    /**
     * The installation root is taken from the fixed release layout of the real Agent-role executable, completing
     * inventory and native capability binding before any profile access; the development Node entry keeps the original
     * contract, and a distributionRoot in the profile may only match the verified root and cannot authorize loading new
     * code.
     */
    const installed = /^veriq_agent(?:\.exe)?$/i.test(basename(process.execPath))
        ? await loadDesktopRuntime(dirname(dirname(dirname(process.execPath))))
        : undefined;
    if (installed) assertRuntimeRole(installed, "agent");
    const credentials = installed ? installedCredentials(installed) : undefined;
    await privateDirectory(root);
    const ownership = await acquireDesktopProfileOwner(root);
    const release = ownership.release;
    const config = await readPrivate<AgentConfiguration>(root, "desktop-config.json");
    if (config.distributionRoot && config.distributionRoot !== installed?.root)
        throw new Error("RUNTIME_CONFIGURATION_MISMATCH");
    if (installed) {
        config.distributionRoot = installed.root;
        config.engineDirectory = installed.engineDirectory;
        config.engineVersion = installed.engineVersion;
        config.browserExecutable = installed.browserExecutable;
        config.headedExecutable = installed.browserExecutable;
    }
    const service = new DesktopAgent(
        root,
        config,
        credentials ? { ...credentials, desktopOwner: ownership.owner } : undefined,
    );
    let stopping = false;
    const stop = async () => {
        if (stopping) return;
        stopping = true;
        try {
            await service.dispatch({ operation: "stop" });
            await broker.close();
        } finally {
            try {
                await removePrivate(root, "desktop-agent.json").catch((error: NodeJS.ErrnoException) => {
                    if (error.code !== "ENOENT") throw error;
                });
            } finally {
                await release();
            }
        }
    };
    const broker = new AttemptBroker(
        join(root, "desktop-agent.sock"),
        async (message) =>
            withDiagnosticContext(async () => {
                if (message.type !== "desktop" || !message.command || typeof message.command !== "object")
                    throw new Error("AGENT_OPERATION_DENIED");
                try {
                    const value = await service.dispatch(message.command);
                    if (JSON.stringify(value).length > 30 * 1024 * 1024) throw new Error("AGENT_RESPONSE_LIMIT");
                    if ("operation" in message.command && message.command.operation === "stop")
                        setTimeout(() => void stop(), 30);
                    return { ok: true, value };
                } catch (error) {
                    return {
                        ok: false,
                        error:
                            error instanceof Error && /^[A-Z_]{1,80}$/.test(error.message)
                                ? error.message
                                : "AGENT_REQUEST_FAILED",
                    };
                }
            }),
        60000,
    );
    await unlink(broker.path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
    });
    await broker.open();
    await updatePrivate(root, "desktop-agent.json", () => ({
        socket: broker.path,
        nonce: broker.nonce,
    }));
    process.once("SIGTERM", () => void stop());
    process.once("SIGINT", () => void stop());
}
void withDiagnosticContext(() =>
    main().catch((error) => {
        logger.fatal("agent.process_failed", { code: diagnosticCode(error, "AGENT_START_FAILED") });
        process.exitCode = 1;
    }),
);
