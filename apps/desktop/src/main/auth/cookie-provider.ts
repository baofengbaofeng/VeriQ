/**
 * The Cookie provider contract describes only the limited asynchronous capability needed by the fixed public probe,
 * and platform labels must be interpreted together with the locked Electron and Chromium policies; this module does
 * not initialize Electron, does not check signatures or fuses, and does not mean the target system has completed
 * installation acceptance.
 */
export interface CookieSafeStorage {
    /**
     * Asynchronous availability only means the current Electron encryptor has initialized, and the Linux fixed
     * fallback key may also yield true; callers must continue checking the actual provider and a full round trip, and
     * cannot allow a persistent Cookie session based on this result alone.
     */
    isAsyncEncryptionAvailable(): Promise<boolean>;
    /**
     * The backend name exists only in the Linux Electron interface, and other platform objects may omit this method
     * entirely; provider policy must not call it on Mac or Windows, nor interpret a missing Linux method as obtained
     * system protection.
     */
    getSelectedStorageBackend?(): string;
    /**
     * Encrypted input is always this module's fixed public non-secret probe, never a user Cookie or business
     * credential, and the return value only confirms that the established OS provider actually participated; callers
     * never return probe ciphertext to the page as authentication material or a general encryption interface.
     */
    encryptStringAsync(value: string): Promise<Buffer>;
    /**
     * Decryption performs a complete round trip only on the probe just obtained in the same check, and an error,
     * different content, or an immediate re-encryption request prevents protection from being established; raw
     * platform exceptions are neither logged nor passed through as user diagnostics, to avoid carrying system paths or
     * provider internals.
     */
    decryptStringAsync(value: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
}

/**
 * The provider check validates only the locked Electron45 non-secret asynchronous probe policy, and callers must still
 * check the formal platform entry, bundle, and fuse first; Mac's synthetic-unit contract cannot replace signature
 * identity, real Keychain, or Cookie restart read-back acceptance.
 */
export async function probeCookieProvider(storage: CookieSafeStorage, platform: NodeJS.Platform) {
    if (platform !== "linux" && platform !== "win32" && platform !== "darwin")
        throw new Error("COOKIE_PLATFORM_UNSUPPORTED");
    /**
     * Policy rejection is identified by an error object unique to this call, and the error category cannot be decided
     * from native exception text; thus even if a system error happens to contain the same code, it only produces the
     * uniform unavailable diagnostic without mixing in platform-internal messages.
     */
    const required = new Error("COOKIE_OS_PROTECTION_REQUIRED");
    let timer: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([
            (async () => {
                if (!(await storage.isAsyncEncryptionAvailable())) throw new Error("COOKIE_OS_PROTECTION_UNAVAILABLE");
                let backend: string;
                if (platform === "linux") {
                    const readBackend = storage.getSelectedStorageBackend;
                    if (typeof readBackend !== "function") throw new Error("COOKIE_OS_PROTECTION_UNAVAILABLE");
                    backend = readBackend.call(storage);
                    if (typeof backend !== "string") throw new Error("COOKIE_OS_PROTECTION_UNAVAILABLE");
                } else {
                    backend = platform === "darwin" ? "keychain" : "dpapi";
                }
                if (backend === "basic_text") throw required;
                const probe = "VeriQ public Cookie protection probe 45.3.1";
                const encoded = await storage.encryptStringAsync(probe);
                if (!Buffer.isBuffer(encoded) || encoded.length < 16 || encoded.length > 1024) throw required;
                /**
                 * The same v10 bytes mean different things on Mac, Windows, and Linux and must be verified under the
                 * explicit platform policy; UTF8 decoding avoids ASCII high-bit masking folding a wrong prefix into a
                 * legal label, and availability itself is not protection evidence.
                 */
                const provider = encoded.subarray(0, 3).toString("utf8");
                if (!(platform === "linux" ? ["v11", "v12"] : ["v10"]).includes(provider)) throw required;
                const decoded = await storage.decryptStringAsync(encoded);
                if (decoded.result !== probe || decoded.shouldReEncrypt !== false) throw required;
                return { platform, backend, provider, encrypted: true as const };
            })(),
            /**
             * The deadline only ends the caller's wait and cannot cancel an operation or permission dialog already
             * entered by the system; after a timeout the asynchronous operation may still complete, and locking the
             * Keychain does not guarantee immediate revocation of cached keys, so later code must not switch to a
             * synchronous interface or claim real-time revocation on that basis.
             */
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error("COOKIE_OS_PROTECTION_UNAVAILABLE")), 5000);
            }),
        ]);
    } catch (error) {
        if (error === required) throw required;
        throw new Error("COOKIE_OS_PROTECTION_UNAVAILABLE");
    } finally {
        clearTimeout(timer);
    }
}
