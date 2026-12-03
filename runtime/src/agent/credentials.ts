/**
 * This file implements the device session and credential fair queue: a single Agent takes exclusive ownership of the
 * configuration directory with a proper-lockfile lock, draws tokens serially for requests, and renews them every
 * twelve hours.
 */
import lockfile from "proper-lockfile";
import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import { DeviceStore, RuntimeClient, type DeviceConfig } from "./enrollment.ts";
/**
 * The public class DeviceSession represents a single native Agent's exclusive ownership of the configuration directory,
 * and control requests serially draw device credentials through a fair queue. open takes agent-owner with an exclusive
 * lock; withCredential reuses the token within the twelve-hour window and renews it via RuntimeClient when it expires.
 */
export class DeviceSession {
    private tail: Promise<unknown> = Promise.resolve();
    private nextRenewal = 0;
    private release: (() => Promise<void>) | undefined;
    constructor(
        readonly store: DeviceStore,
        readonly client: RuntimeClient,
    ) {}
    /**
     * The public method open prepares the device store and locks the agent-owner directory, ensuring that only one
     * Agent stays alive on the same configuration root (open).
     */
    async open() {
        await this.store.prepare();
        const owner = join(this.store.directory, "agent-owner");
        await mkdir(owner, { mode: 0o700, recursive: true });
        this.release = await lockfile.lock(owner, { retries: 0 });
        try {
            await this.withCredential(async () => undefined);
        } catch (error) {
            await this.close();
            throw error;
        }
    }
    /**
     * The public method close drains the credential queue tail and releases the agent-owner lock, allowing a later
     * process to regain ownership of the configuration directory (close).
     */
    async close() {
        await this.tail.catch(() => {});
        await this.release?.();
        this.release = undefined;
    }
    /**
     * The public method withCredential enqueues the operation on the fair queue, renews the device token when needed,
     * and then hands the configuration to the caller's callback for execution (catch).
     */
    withCredential<T>(operation: (config: DeviceConfig) => Promise<T>): Promise<T> {
        const next = this.tail
            .catch(() => {})
            .then(async () => {
                let config: DeviceConfig;
                if (performance.now() >= this.nextRenewal) {
                    config = await this.store.renew(this.client);
                    this.nextRenewal = performance.now() + 12 * 60 * 60 * 1000;
                } else config = await this.store.load();
                return operation(config);
            });
        this.tail = next;
        return next;
    }
}
