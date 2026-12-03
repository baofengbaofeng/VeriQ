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
 * Only a complete message from the prompt table is accepted as a stable credential status, and an unknown exception is
 * uniformly projected as an explicit failure; the caller must still preserve the rejection behavior of the original
 * business operation and cannot use status projection to swallow other storage or execution errors.
 */
export function credentialIssue(error: unknown): CredentialIssue {
    return (
        (error instanceof Error ? credentialIssues.find((issue) => issue === error.message) : undefined) ??
        "CREDENTIAL_ACCESS_FAILED"
    );
}
