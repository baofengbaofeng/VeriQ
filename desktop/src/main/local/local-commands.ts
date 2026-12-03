import { object } from "../../shared/ipc-payload";
import { parseLocalRetentionCommand } from "../../shared/retention-policy";

interface LocalCommandHost {
    sourceWorkbench: boolean;
    confirm(message: string): Promise<boolean>;
    ensureAgent(): Promise<void>;
    call(command: Record<string, unknown>): Promise<unknown>;
}

/**
 * The local command allowlist is the second limited capability boundary between the renderer and the Agent, and Agent-
 * internal stop, evidence export, or viewer keepalive commands must not pass through unchanged; the main process first
 * handles business actions that require native confirmation, then connects to the Agent of the fixed profile.
 * Input is first limited to a plain object and cannot simulate an operation envelope with an array or an unusual
 * prototype.
 * operation must be an explicitly listed business name, never a command-line program name.
 * The Agent also verifies parameters item by item, so this allowlist does not replace Node's validation.
 * Clearing the cache may delete offline-available resources, so the impact must first be shown to the user.
 * Unbind revokes device identity and is not equivalent to ordinary employee logout.
 * When native confirmation is cancelled, no deletion or unbind command is sent to the Agent first.
 * Environment overrides in run parameters are validated again with the limited routing parser.
 * The confirmation content includes the actual override URL so the user knows where business requests and credentials
 * will be sent.
 * An empty override object follows the signed environment and does not pop up a confirmation with no actual change.
 * Already confirmed override values are still validated by Node and marked dirty by the Runtime.
 * This method accepts no arbitrary local file, directory, or executable parameters.
 * When the Agent is not started, the controlled ensureAgent is called; the page cannot choose another Node.
 * Ultimately only this command object, after the allowlist and necessary native authorization, is forwarded.
 * Receipt errors are returned directly to the page, without automatically replaying a request that may already have
 * side effects.
 * Cancelling a preparation uses a separate startupId, while cancelling a real Run still uses RunID.
 */
export async function runLocalCommand(input: unknown, host: LocalCommandHost) {
    if (host.sourceWorkbench) throw new Error("INSTALLED_RUNTIME_REQUIRED");
    const command = object(input);
    const allowed = [
        "status",
        "select",
        "doctor",
        "enroll",
        "pollEnrollment",
        "device",
        "unbind",
        "trust",
        "readResource",
        "bundlePage",
        "historyPage",
        "runPage",
        "auditPage",
        "reportHeader",
        "casesPage",
        "reportDisplay",
        "artifactPage",
        "reportEvents",
        "source",
        "credentials",
        "setCredential",
        "removeCredential",
        "cancel",
        "onlineStart",
        "onlineStop",
        "migrateCredentials",
        "recoverCredentialInitialization",
        "clearBundle",
        "pruneCache",
        "recover",
    ];
    if (typeof command.operation !== "string" || !allowed.includes(command.operation))
        throw new Error("IPC_OPERATION_DENIED");
    if (
        ["clearBundle", "unbind"].includes(command.operation) &&
        !(await host.confirm("此操作会移除本机资源或设备绑定。继续？ / Remove local data or device binding?"))
    )
        throw new Error("USER_CANCELLED");
    /**
     * Retention cleanup shows the actual current workspace and all limited budgets before confirmation, rejecting
     * renderer paths or hidden fields; user cancellation sends no Agent cleanup, and after confirmation the Agent must
     * still verify the current workspace, exclusive idleness, and persistent stop history, so the dialog cannot be
     * treated as file authorization.
     */
    if (command.operation === "pruneCache") {
        const policy = parseLocalRetentionCommand(command);
        if (
            !(await host.confirm(
                `清理工作区 ${policy.workspaceId} 的过期本机材料？成功/失败原始证据 ` +
                    `${policy.rawSuccessDays}/${policy.rawFailureDays}` +
                    ` 天，元数据 ${policy.metadataDays} 天，未访问包 ${policy.bundleDays} 天，` +
                    `每批 ${policy.batchSize}` +
                    "。未回传、活动和未知占用保留。关闭界面不保证撤销。 / " +
                    "Retire expired local data? Successful/failed raw evidence " +
                    `${policy.rawSuccessDays}/${policy.rawFailureDays} days, metadata ${policy.metadataDays}` +
                    ` days, unused packages ${policy.bundleDays} days, batch ${policy.batchSize}` +
                    `. Pending uploads and unconfirmed ownership remain protected. Closing UI does not guarantee ca` +
                    `ncellation.`,
            ))
        )
            throw new Error("USER_CANCELLED");
    }
    await host.ensureAgent();
    return host.call(command);
}
