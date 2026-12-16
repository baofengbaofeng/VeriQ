// Keep extraction and protocol-specific fields at the calling boundary.
export class ProtectedStrings {
    #values = new Set();
    #ordered;

    add(value) {
        if (!value) return;
        this.#values.add(value);
        this.#values.add(encodeURIComponent(value));
        this.#values.add(Buffer.from(value).toString("base64"));
        this.#ordered = undefined;
    }

    get #secrets() {
        this.#ordered ??= [...this.#values].sort((a, b) => b.length - a.length);
        return this.#ordered;
    }

    redact(text) {
        for (const secret of this.#secrets) text = text.replaceAll(secret, "[REDACTED]");
        return text;
    }

    // Withhold the object as a unit so replacement cannot merge distinct keys.
    sensitiveKeys(value, fixed) {
        return Object.keys(value).some(
            (key) => !fixed?.has(key) && this.#secrets.some((secret) => key.includes(secret)),
        );
    }
}
