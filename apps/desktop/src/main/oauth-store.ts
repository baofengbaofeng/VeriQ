import { createHash } from "node:crypto";
import { readPrivate, updatePrivate, removePrivate } from "../../../runtime/src/offline/config.ts";
import { probeCookieProvider, type CookieSafeStorage } from "./cookie-provider";
import type { OAuthStore } from "./oauth";

/**
 * 员工刷新凭据复用已锁 Electron 的异步系统保护提供者，只共享加密能力，不能取得浏览器 Cookie 或后台设备令牌。
 */
export type CredentialProtection = CookieSafeStorage;
type RecordStore = {
    read(): Promise<{ encrypted: string } | undefined>;
    write(value: { encrypted: string }): Promise<void>;
    clear(): Promise<void>;
};

/**
 * 加密与配置绑定对持久和内存记录使用同一实现，提供者不可用时明确失败，任何调用者都不能选择明文存储后备。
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
 * 正式安装的每个平台来源拥有独立加密记录，私有目录访问和原子替换复用 Runtime 已验证的原生文件能力。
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
 * 源码工作台没有已安装原生文件能力，只保留经同一系统提供者加密的内存记录，退出后要求重新登录且绝不写入磁盘。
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
