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
 * 新增公开错误码须同时更新桌面提示；类型不允许任意后端消息进入 renderer，从而防
 * 止错误路径意外披露凭据或宿主目录。
 */
export type CredentialIssue = (typeof credentialIssues)[number];

/**
 * 只接受提示表中的完整消息作为稳定凭据状态，未知异常统一投影为明确失败；调用方仍须保留原业务操作的拒绝行为，不能利用状
 * 态投影吞掉其它存储或执行错误。
 */
export function credentialIssue(error: unknown): CredentialIssue {
    return (
        (error instanceof Error ? credentialIssues.find((issue) => issue === error.message) : undefined) ??
        "CREDENTIAL_ACCESS_FAILED"
    );
}
