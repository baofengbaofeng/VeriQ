import type { BrowserContext } from "@playwright/test";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

const restricted =
    /^(?:proxy-authorization|authorization|cookie|cookies|set-cookie|password|secret|client_secret|token|access_token|refresh_token|api[-_]?key|x-api-key|cleanupToken|x-veriq-.*-token)$/iu;
const mask = "[REDACTED]";

/** Only the sanitized archive is eligible for Supervisor collection. */
export class Capture {
    private readonly context: BrowserContext;
    private readonly values = new Set<string>();
    private started = false;
    private stopped = false;
    private readonly path = resolve("tmp/recording.zip");

    constructor(context: BrowserContext) {
        this.context = context;
    }

    protect(value: unknown): void {
        if (typeof value === "string" && value) {
            this.values.add(value);
            this.values.add(encodeURIComponent(value));
            this.values.add(Buffer.from(value).toString("base64"));
        } else if (value && typeof value === "object") {
            if (
                "cookies" in value &&
                Array.isArray(value.cookies) &&
                "origins" in value &&
                Array.isArray(value.origins)
            ) {
                for (const cookie of value.cookies) this.protect(cookie.value);
                for (const origin of value.origins)
                    for (const item of origin.localStorage ?? []) this.protect(item.value);
            } else for (const item of Object.values(value)) this.protect(item);
        }
    }

    async start() {
        if (this.started || this.stopped) return;
        try {
            await this.context.tracing.start({ screenshots: true, snapshots: true, sources: false });
            this.started = true;
        } catch {
            // Missing evidence is independent of the business outcome.
        }
    }

    async stop() {
        if (this.stopped) return;
        if (!this.started) await this.start();
        this.stopped = true;
        try {
            this.protect((await this.context.cookies()).map((c) => c.value));
            await this.context.tracing.stop({ path: this.path });
        } catch {
            this.started = false;
        }
    }

    private clean(value: unknown): unknown {
        if (typeof value === "string") {
            let text = value.replace(
                /([?&](?:token|access_token|api_key|key|password|secret)=)[^&\s]*/giu,
                "$1" + mask,
            );
            for (const secret of this.values) text = text.replaceAll(secret, mask);
            return text;
        }
        if (!value || typeof value !== "object") return value;
        if (Array.isArray(value)) return value.map((v) => this.clean(v));
        const named = "name" in value && typeof value.name === "string" && restricted.test(value.name);
        return Object.fromEntries(
            Object.entries(value).map(([k, v]) => [
                this.values.has(k) ? mask : k,
                restricted.test(k) || (named && k === "value") ? mask : this.clean(v),
            ]),
        );
    }

    async publish(result?: unknown) {
        try {
            if (!this.started || !this.stopped) return false;
            const files = unzipSync(await readFile(this.path));
            for (const [name, bytes] of Object.entries(files)) {
                if (/\.(trace|network|stacks)$/u.test(name)) {
                    files[name] = strToU8(
                        strFromU8(bytes)
                            .split("\n")
                            .map((line) => (line ? JSON.stringify(this.clean(JSON.parse(line))) : ""))
                            .join("\n"),
                    );
                } else if (name.startsWith("resources/")) {
                    const text = strFromU8(bytes);
                    try {
                        const value = JSON.parse(text);
                        const cleaned = this.clean(value);
                        if (JSON.stringify(value) !== JSON.stringify(cleaned))
                            files[name] = strToU8(JSON.stringify(cleaned));
                    } catch {
                        if (this.clean(text) !== text) delete files[name];
                    }
                }
            }
            if (result) files["resources/veriq-case-result.json"] = strToU8(JSON.stringify(this.clean(result)));
            await writeFile(resolve("evidence/trace.zip"), zipSync(files, { level: 1 }), { mode: 0o600, flag: "wx" });
            return true;
        } catch {
            return false;
        } finally {
            await unlink(this.path).catch(() => {});
        }
    }
}
