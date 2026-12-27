/**
 * Persist only opaque identifiers in this tab. The server still authorizes every replay.
 */
const storageKey = "veriq.pending-requests.v1";
const lifetime = 24 * 60 * 60 * 1000;
type FileOverrides = { defaultId: string; versionId: string }[];
type Intent = { key: string; revision?: number; fileOverrides?: FileOverrides; expires: number };
function validOverrides(value: unknown) {
    const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
    return (
        value === undefined ||
        (Array.isArray(value) &&
            value.length <= 10 &&
            value.every(
                (pair) =>
                    pair && Object.keys(pair).length === 2 && uuid.test(pair.defaultId) && uuid.test(pair.versionId),
            ))
    );
}
const intents = new Map<string, Intent>();
let generation = 0;

function save() {
    try {
        if (intents.size) sessionStorage.setItem(storageKey, JSON.stringify([...intents]));
        else sessionStorage.removeItem(storageKey);
    } catch {
        // Restricted storage still allows retries in the current document.
    }
}

try {
    for (const [scope, item] of JSON.parse(sessionStorage.getItem(storageKey) ?? "[]")) {
        if (
            typeof scope === "string" &&
            typeof item?.key === "string" &&
            /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(item.key) &&
            (item.revision === undefined || Number.isSafeInteger(item.revision)) &&
            validOverrides(item.fileOverrides) &&
            Number.isFinite(item.expires) &&
            item.expires > Date.now() &&
            item.expires <= Date.now() + lifetime
        )
            intents.set(scope, item);
    }
    save();
} catch {
    // Missing, blocked or invalid tab state has no authority over server receipts.
}

export function clearRequestIntents() {
    generation++;
    intents.clear();
    save();
}

export function pendingRequest(account: string, target: string) {
    const current = intents.get(JSON.stringify([account, target]));
    return current && current.expires > Date.now() ? current : undefined;
}

export function startRequest(account: string, target: string, revision?: number, fileOverrides?: FileOverrides) {
    const scope = JSON.stringify([account, target]);
    const entry = pendingRequest(account, target) ?? {
        key: crypto.randomUUID(),
        revision,
        fileOverrides,
        expires: Date.now() + lifetime,
    };
    intents.set(scope, entry);
    save();
    return {
        key: entry.key,
        fileOverrides: entry.fileOverrides,
        revision: entry.revision,
        finish() {
            if (intents.get(scope)?.key === entry.key) {
                intents.delete(scope);
                save();
            }
        },
    };
}

export async function workspaceRequest(account: string, input: readonly (string | number)[]) {
    const owner = generation;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(input)));
    if (owner !== generation) throw new DOMException("Session ended", "AbortError");
    return startRequest(
        account,
        "workspace/" + Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join(""),
    );
}
