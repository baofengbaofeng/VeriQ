/**
 * Persist only opaque identifiers in this tab. The server still authorizes every replay.
 */
const storageKey = "veriq.pending-requests.v1";
const lifetime = 24 * 60 * 60 * 1000;
type FileOverrides = { defaultId: string; versionId: string }[];
type Intent = { key: string; revision?: number; fileOverrides?: FileOverrides; expires: number };
/**
 * Validate the saved version pairs before restoring a pending trigger. Restrict each pair to the two
 * opaque identifiers and cap the list so tab storage cannot supply additional file metadata.
 */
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
// An account change can happen while a workspace fingerprint is being computed. Remember the session
// generation separately from the entries so clearing an empty map also invalidates work in flight.
let generation = 0;

/**
 * Persist the current set as one tab-scoped snapshot. Removing the final entry also removes the storage
 * key, so an acknowledged request cannot be restored on an ordinary reload.
 */
function save() {
    try {
        if (intents.size) sessionStorage.setItem(storageKey, JSON.stringify([...intents]));
        else sessionStorage.removeItem(storageKey);
    } catch {
        // Restricted storage still allows retries in the current document.
    }
}

try {
    // Treat session storage as untrusted input on every reload. Accept only live entries within the
    // normal retry horizon, even if a stored timestamp claims a much longer lifetime.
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

/**
 * End the current retry context before changing accounts. Invalidate unfinished fingerprint
 * calculations and drop saved keys so a new session cannot resume the previous user's pending
 * submissions.
 */
export function clearRequestIntents() {
    generation++;
    intents.clear();
    save();
}

/**
 * Look up a still-live receipt key in the exact account and target scope. The array encoding keeps the
 * two components distinct even when either contains a separator.
 */
export function pendingRequest(account: string, target: string) {
    const current = intents.get(JSON.stringify([account, target]));
    return current && current.expires > Date.now() ? current : undefined;
}

/**
 * Reuse the original key, revision and selected file versions after an uncertain response. Call finish
 * only when that intent is resolved. A later click with changed inputs must not silently rewrite an
 * outstanding request.
 */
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
        // An older request may settle after its key expired or the user started again. Only the
        // matching entry can be removed by this callback.
        finish() {
            if (intents.get(scope)?.key === entry.key) {
                intents.delete(scope);
                save();
            }
        },
    };
}

/**
 * Identify a workspace mutation by the ordered input tuple without retaining the submitted text in tab
 * storage. Construct the tuple consistently across retries because order and scalar types affect the
 * fingerprint.
 */
export async function workspaceRequest(account: string, input: readonly (string | number)[]) {
    const owner = generation;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(input)));
    // Hashing has yielded to the event loop. Abort before creating a new intent if logout or account
    // switching invalidated the original submission during that interval.
    if (owner !== generation) throw new DOMException("Session ended", "AbortError");
    return startRequest(
        account,
        "workspace/" + Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join(""),
    );
}
