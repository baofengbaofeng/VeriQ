const credentialIssues = [
    "VAULT_MIGRATION_REQUIRED",
    "VAULT_LOCKED",
    "VAULT_UNAVAILABLE",
    "VAULT_FAILED",
    "VAULT_KEY_MISSING",
    "VAULT_INITIALIZATION_RECOVERY_REQUIRED",
    "VAULT_MUTATION_UNCONFIRMED",
    "VAULT_PROFILE_DELETED",
    "VAULT_PROFILE_DELETION_REQUIRED",
    "VAULT_DELETION_RECOVERY_REQUIRED",
    "CREDENTIAL_ACCESS_FAILED",
] as const;

/**
 * A new public error code must also update the desktop prompt; the type does not allow an arbitrary backend message to
 * enter the renderer, preventing an error path from accidentally disclosing credentials or host directories.
 */
export type CredentialIssue = (typeof credentialIssues)[number];

/**
 * Credential failures expose only limited states and actionable manual guidance to the desktop, and never splice raw
 * system errors, disk paths, or secrets into messages; IPC readiness and credential availability are different facts,
 * and a successful status read cannot authorize migration, key recreation, or consuming a failed profile.
 */
export const credentialGuidance = {
    VAULT_MIGRATION_REQUIRED: [
        "发现旧版凭据，请停止执行后在设置中显式迁移。",
        "Legacy credentials require explicit migration in Settings after stopping execution.",
    ],
    VAULT_LOCKED: [
        "系统保险库已锁定，请先在操作系统中解锁，再刷新状态。",
        "Unlock the operating system vault, then refresh status.",
    ],
    VAULT_UNAVAILABLE: [
        "系统凭据服务不可用，请恢复服务后刷新状态。",
        "Restore the operating system credential service, then refresh status.",
    ],
    VAULT_FAILED: [
        "系统凭据访问失败，请检查系统服务和账户权限。",
        "Check the credential service and account permissions.",
    ],
    VAULT_KEY_MISSING: [
        "档案密钥缺失。仅空初始化可以显式恢复；已激活档案不会重建密钥。",
        "The profile key is missing. " +
            "Only empty initialization may be recovered; active profile keys are never recreated.",
    ],
    VAULT_INITIALIZATION_RECOVERY_REQUIRED: [
        "空保险库初始化尚未完成，请停止执行后使用设置中的显式恢复入口。",
        "Stop execution and explicitly recover pending empty initialization in Settings.",
    ],
    VAULT_MUTATION_UNCONFIRMED: [
        "凭据修改结果未确认，请保留档案并检查诊断，勿重复提交业务修改。",
        "A credential mutation is unconfirmed. Preserve the profile and inspect diagnostics before retrying.",
    ],
    VAULT_PROFILE_DELETED: [
        "本机凭据档案已退役，当前档案不能重新绑定或自动初始化。",
        "This credential profile is retired and cannot be enrolled or initialized again.",
    ],
    VAULT_PROFILE_DELETION_REQUIRED: [
        "本机凭据退役尚未完成，请继续同一档案的显式退役流程。",
        "Complete the pending credential retirement for this profile.",
    ],
    VAULT_DELETION_RECOVERY_REQUIRED: [
        "档案保留了未完成的退役记录，请先核验并完成原操作。",
        "Verify and complete the existing credential retirement before using this profile.",
    ],
    CREDENTIAL_ACCESS_FAILED: [
        "无法读取本机凭据，请检查系统服务、档案权限与恢复记录；当前状态不代表尚未绑定。",
        "Credentials could not be read. Check the service, profile permissions and recovery records; " +
            "this does not mean the device is unenrolled.",
    ],
} as const satisfies Record<CredentialIssue, readonly [string, string]>;

/**
 * Before the Tauri host switches the control source, it must confirm that the standalone Agent has neither execution
 * ownership nor a registered device, and unreadable credentials also prevent confirming a safe switch; the existing
 * stable error code is reused so the failure occurs before ordinary session invalidation, settings writes, and Agent
 * shutdown.
 */
export function assertAgentReconfigurationAllowed(state: Record<string, unknown>): void {
    if (state.active || state.online || state.device || state.credentialError)
        throw new Error("UNBIND_DEVICE_BEFORE_ORIGIN_CHANGE");
}
