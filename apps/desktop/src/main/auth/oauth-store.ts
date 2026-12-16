import { createHash } from "node:crypto";
import { readPrivate, updatePrivate, removePrivate } from "@veriq/runtime/private-files";
import { probeCookieProvider, type CookieSafeStorage } from "./cookie-provider";
import type { OAuthStore } from "./oauth";

/**
 * Employee refresh credentials reuse the locked Electron asynchronous system protection provider and share only
 * encryption capability; they cannot obtain browser Cookies or the background device token.
 */
export type CredentialProtection = CookieSafeStorage;
type RecordStore = {
    read(): Promise<{ encrypted: string } | undefined>;
    write(value: { encrypted: string }): Promise<void>;
    clear(): Promise<void>;
};

/**
 * Encryption and configuration binding use the same implementation for persistent and in-memory records; when the
 * provider is unavailable the operation fails explicitly, and no caller can choose a plaintext storage fallback.
 */
function encryptedStore(records: RecordStore, origin: string, protection: CredentialProtection): OAuthStore {
    const ensure = async () => {
        await probeCookieProvider(protection, process.platform);
    };
    return {
        ensure,
        read: async () => {
            await ensure();
            const record = await records.read();
            if (!record) return undefined;
            if (typeof record.encrypted !== "string") throw new Error("OAUTH_CREDENTIAL_INVALID");
            const plaintext = await protection.decryptStringAsync(Buffer.from(record.encrypted, "base64"));
            const value = JSON.parse(plaintext.result);
            if (
                value.origin !== origin ||
                typeof value.binding !== "string" ||
                typeof value.refreshToken !== "string" ||
                typeof value.subject !== "string"
            )
                throw new Error("OAUTH_CREDENTIAL_INVALID");
            if (plaintext.shouldReEncrypt) {
                const encrypted = (await protection.encryptStringAsync(plaintext.result)).toString("base64");
                await records.write({ encrypted });
            }
            return value;
        },
        write: async (value) => {
            await ensure();
            const encrypted = (await protection.encryptStringAsync(JSON.stringify({ ...value, origin }))).toString(
                "base64",
            );
            await records.write({ encrypted });
        },
        clear: () => records.clear(),
    };
}

/**
 * Each platform origin in a formal installation has an independent encrypted record, and private directory access and
 * atomic replacement reuse the Runtime's already verified native file capabilities.
 */
export function protectedOAuthStore(root: string, origin: string, protection: CredentialProtection): OAuthStore {
    const name = `employee-oauth-${createHash("sha256").update(origin).digest("hex")}.json`;
    return encryptedStore(
        {
            read: async () => {
                try {
                    return await readPrivate(root, name);
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
                    throw error;
                }
            },
            write: (value) => updatePrivate(root, name, () => value),
            clear: async () => {
                try {
                    await removePrivate(root, name);
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
                }
            },
        },
        origin,
        protection,
    );
}

/**
 * The source workbench has no installed native file capability, so it keeps only an in-memory record encrypted by the
 * same system provider; after exit a new sign-in is required and it never writes to disk.
 */
export function transientOAuthStore(origin: string, protection: CredentialProtection): OAuthStore {
    let record: { encrypted: string } | undefined;
    return encryptedStore(
        {
            read: async () => record,
            write: async (value) => {
                record = value;
            },
            clear: async () => {
                record = undefined;
            },
        },
        origin,
        protection,
    );
}
