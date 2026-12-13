/**
 * Darwin's controlled stop proof compresses only verified journals and real original-object exit facts, and format
 * validation itself cannot create those facts; historical reading must use the B private file boundary separately and
 * simultaneously read this generation's committed process record and the corresponding proof, and must never infer a
 * stop
 * from a state name or a vanished PID.
 */
import { requirePresent } from "@veriq/contracts/required";
import { createHash } from "node:crypto";
import { LIMITS, validateBinding, validateJournal, type ObserverBinding } from "./controlled-child-protocol.mjs";

/**
 * The process record first persists the complete derivation plan and dual binding, and then adds only this run's
 * original-object registration, cancellation authorization, and browser stop authorization; an intent that has not yet
 * obtained the actual object stays unknown, and an explicit no-browser plan and a lost browser handle cannot be
 * conflated
 * into the same state.
 */
export interface DarwinProcessRecord {
    version: 1;
    platform: "darwin";
    attemptId: string;
    uid: number;
    kind: "TEST" | "VALIDATE" | "CLEANUP";
    ownerGeneration: number;
    nonce: string;
    commandBinding: ObserverBinding;
    cliBinding: ObserverBinding;
    state: "SPAWNING" | "RUNNING" | "STOPPED";
    outerPlanned: true;
    browserPlanned: boolean;
    cancellationAuthorized: boolean;
    browserStopAuthorized: boolean;
    outerPid?: number;
    chromePid?: number;
}

/**
 * Each summary keeps only bounded counts, the complete byte count, and the digest, and at most one thousand twenty-four
 * CLI direct objects stay in the original private journal; the historical proof therefore does not grow with the object
 * count and carries no endpoint, arbitrary environment, or business report content.
 */
export interface ControlledJournalSummary {
    bytes: number;
    count: number;
    sha256: string;
}

/**
 * The real exit fact is obtained by the Agent synchronously installing a listener on the same ChildProcess it holds,
 * and
 * the diagnostic PID is used only to pair with this run's registration; observed is a fixed declaration in the private
 * format, and historical reading must not use it to rebuild a live handle or send any signal to a numeric PID.
 */
export interface ControlledExitFact {
    pid: number;
    code: number | null;
    signal: NodeJS.Signals | null;
    observed: true;
}

/**
 * The complete proof strictly binds this generation's process identity, the bounded journal summary, and the actual
 * exit
 * of outer and optional Chrome; scope is always only the controlled set; this format rejects DRAINED and the
 * all-descendant scope, and does not store a private connection endpoint usable to control the browser.
 */
export interface DarwinControlledProof {
    version: 1;
    platform: "darwin";
    attemptId: string;
    uid: number;
    kind: DarwinProcessRecord["kind"];
    ownerGeneration: number;
    nonce: string;
    commandBinding: ObserverBinding;
    cliBinding: ObserverBinding;
    state: "CONTROLLED_STOPPED";
    scope: "CONTROLLED_WORKER_BROWSER";
    outer: ControlledExitFact;
    chrome: ControlledExitFact | null;
    journals: { commands: ControlledJournalSummary; cli: ControlledJournalSummary };
}

const identityKeys = [
    "version",
    "platform",
    "attemptId",
    "uid",
    "kind",
    "ownerGeneration",
    "nonce",
    "commandBinding",
    "cliBinding",
];
const recordKeys = [
    ...identityKeys,
    "state",
    "outerPlanned",
    "browserPlanned",
    "cancellationAuthorized",
    "browserStopAuthorized",
];
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const object = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === "object" && !Array.isArray(value);
const exact = (value: unknown, keys: string[]): value is Record<string, unknown> =>
    object(value) && Object.keys(value).length === keys.length && Object.keys(value).every((key) => keys.includes(key));
function reject(): never {
    throw new Error("CONTROLLED_PROOF_INVALID");
}

/**
 * Both bindings are copied by the single C1 identity validator, and the fixed shared identity allows only two distinct
 * command slots; the validator rejects extra fields and unsafe generations, so the caller cannot turn a clonable
 * configuration declaration into host execution capability outside this module.
 */
function identity(value: Record<string, unknown>): void {
    const command = validateBinding(value.commandBinding),
        cli = validateBinding(value.cliBinding);
    if (
        value.version !== 1 ||
        value.platform !== "darwin" ||
        !Number.isSafeInteger(value.uid) ||
        Number(value.uid) < 0 ||
        !["TEST", "VALIDATE", "CLEANUP"].includes(String(value.kind)) ||
        command.commandSlot === cli.commandSlot
    )
        reject();
    for (const key of ["attemptId", "ownerGeneration", "nonce"] as const) {
        if (value[key] !== command[key] || value[key] !== cli[key]) reject();
    }
}

/**
 * Process record parsing accepts only the bounded field combinations produced by this implementation, and an
 * unregistered PID may exist in a SPAWNING intent but a registered value must be valid; the complete stop-state facts
 * are
 * still verified by the pairing below, and calling this function alone grants no stop or capacity-release conclusion.
 */
export function parseDarwinProcessRecord(value: unknown): DarwinProcessRecord {
    if (!object(value)) reject();
    const optional = ["outerPid", "chromePid"].filter((key) => Object.hasOwn(value, key));
    if (!exact(value, [...recordKeys, ...optional])) reject();
    identity(value);
    if (
        !["SPAWNING", "RUNNING", "STOPPED"].includes(String(value.state)) ||
        value.outerPlanned !== true ||
        value.browserPlanned !== (value.kind === "TEST") ||
        typeof value.cancellationAuthorized !== "boolean" ||
        typeof value.browserStopAuthorized !== "boolean" ||
        (value.browserStopAuthorized && !value.browserPlanned) ||
        optional.some((key) => !positive(value[key])) ||
        (!value.browserPlanned && Object.hasOwn(value, "chromePid"))
    )
        reject();
    return structuredClone(value) as unknown as DarwinProcessRecord;
}

/**
 * The processes directory and the attempts directory share the bounded private JSON reader, but this purpose recognizes
 * only process and platform-proof suffixes; other legitimate active processes may still coexist with the selected
 * proof,
 * and an ordinary JSON or staging cannot use the shared name syntax to bypass the unknown-member fail-closed boundary.
 */
export function isControlledProcessMember(name: string): boolean {
    return /^[a-zA-Z0-9_-]{1,100}\.(?:process|controlled|drained)\.json$/.test(name);
}

/**
 * The Claim of online history and the private process record must be bound together to the Attempt, the existing
 * fencingToken, and the business task kind; verification and cleanup plans have no browser, so even with a complete
 * self-proof they can never replace the different controlled set a TEST Claim requires.
 */
export function matchesControlledClaim(record: unknown, claim: unknown): boolean {
    try {
        const journal = parseDarwinProcessRecord(record);
        return (
            object(claim) &&
            journal.attemptId === claim.attemptId &&
            journal.ownerGeneration === claim.fencingToken &&
            journal.kind === claim.jobKind
        );
    } catch {
        return false;
    }
}

/**
 * The digest's bytes and count are independently bounded by the original journal protocol and fixed role boundary, and
 * an
 * empty CLI uses the SHA256 of empty bytes rather than a missing member; any extra roster content or over-limit is
 * rejected, preventing the history parser from accepting an unbounded or semantically ambiguous private proof.
 */
function summary(value: unknown, limit: number, empty: boolean): boolean {
    return (
        exact(value, ["bytes", "count", "sha256"]) &&
        Number.isSafeInteger(value.bytes) &&
        Number(value.bytes) >= (empty ? 0 : 1) &&
        Number(value.bytes) <= LIMITS.fileBytes &&
        Number.isSafeInteger(value.count) &&
        Number(value.count) >= 0 &&
        Number(value.count) <= limit &&
        typeof value.sha256 === "string" &&
        /^[a-f0-9]{64}$/.test(value.sha256) &&
        (Number(value.bytes) > 0 || (value.count === 0 && value.sha256 === createHash("sha256").digest("hex")))
    );
}

/**
 * The exit field must express either a normal exit code or a single signal without double meaning, and the outer layer
 * accepts only business zero or one and the authorized cancellation one hundred thirty; an active browser close may
 * carry
 * a real signal, but only when paired with this run's persisted browser stop authorization.
 */
function exit(value: unknown, pid: number | undefined, outer: boolean, cancelled: boolean): boolean {
    if (
        !exact(value, ["pid", "code", "signal", "observed"]) ||
        !positive(pid) ||
        value.pid !== pid ||
        value.observed !== true
    )
        return false;
    if (outer)
        return value.signal === null && (value.code === 0 || value.code === 1 || (value.code === 130 && cancelled));
    return (
        (Number.isSafeInteger(value.code) && Number(value.code) >= 0 && value.signal === null) ||
        (value.code === null && typeof value.signal === "string" && /^SIG[A-Z0-9]+$/.test(value.signal))
    );
}

/**
 * Private history recognizes only the combination where both formal members match exactly and the process has committed
 * STOPPED, and a proof published earlier in the middle cannot make a RUNNING record recover as success; this function
 * purely validates input and does not probe PIDs, read journals, repair permissions, or backfill any history member.
 */
export function validateControlledPair(
    record: unknown,
    proof: unknown,
    expected: { attemptId: string; uid: number },
): boolean {
    try {
        const journal = parseDarwinProcessRecord(record);
        if (
            journal.state !== "STOPPED" ||
            journal.attemptId !== expected.attemptId ||
            journal.uid !== expected.uid ||
            !exact(proof, [...identityKeys, "state", "scope", "outer", "chrome", "journals"])
        )
            return false;
        identity(proof);
        if (proof.state !== "CONTROLLED_STOPPED" || proof.scope !== "CONTROLLED_WORKER_BROWSER") return false;
        for (const key of identityKeys) {
            if (key === "commandBinding" || key === "cliBinding") {
                if (JSON.stringify(validateBinding(proof[key])) !== JSON.stringify(validateBinding(journal[key])))
                    return false;
            } else if (proof[key] !== journal[key as keyof DarwinProcessRecord]) return false;
        }
        if (
            !exit(proof.outer, journal.outerPid, true, journal.cancellationAuthorized) ||
            (journal.browserPlanned
                ? !journal.browserStopAuthorized || !exit(proof.chrome, journal.chromePid, false, false)
                : proof.chrome !== null) ||
            !exact(proof.journals, ["commands", "cli"]) ||
            !summary(proof.journals.commands, journal.kind === "TEST" ? 3 : 2, false) ||
            !summary(proof.journals.cli, LIMITS.objects, true)
        )
            return false;
        const commands = proof.journals.commands as unknown as ControlledJournalSummary,
            cli = proof.journals.cli as unknown as ControlledJournalSummary;
        if (commands.count === 0 && !journal.cancellationAuthorized) return false;
        return commands.count === 3 ? cli.bytes > 0 : cli.count === 0 && cli.bytes === 0;
    } catch {
        return false;
    }
}

/**
 * The two raw byte sets that have been read stably always use the single C1 validation core, and the fixed role order
 * is
 * supplemented by consecutive slots and the prefix exit condition; only reaching the third CLI command requires CLI
 * sealing, and the authorized SIGINT of the first two commands is not mistaken for normal business success.
 */
export function verifyControlledJournals(
    record: unknown,
    commandBytes: Buffer,
    cliBytes: Buffer,
): DarwinControlledProof["journals"] {
    const journal = parseDarwinProcessRecord(record);
    const commands = validateJournal(commandBytes, journal.commandBinding).objects;
    if (commands.length > (journal.kind === "TEST" ? 3 : 2)) reject();
    for (const [index, member] of commands.entries()) {
        if (
            index > 0 &&
            (requirePresent(commands[index - 1]).exitCode !== 0 || requirePresent(commands[index - 1]).signal !== null)
        )
            reject();
        if (index === 2) {
            if (
                member.signal !== null ||
                ![0, 1, ...(journal.cancellationAuthorized ? [130] : [])].includes(requirePresent(member.exitCode))
            )
                reject();
        } else if (
            !(
                (member.signal === null && [0, 1].includes(requirePresent(member.exitCode))) ||
                (journal.cancellationAuthorized && member.exitCode === null && member.signal === "SIGINT")
            )
        )
            reject();
    }
    if (!commands.length && !journal.cancellationAuthorized) reject();
    const cli = commands.length === 3 ? validateJournal(cliBytes, journal.cliBinding).objects : [];
    if (commands.length !== 3 && cliBytes.length !== 0) reject();
    const digest = (bytes: Buffer, count: number): ControlledJournalSummary => ({
        bytes: bytes.length,
        count,
        sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    return { commands: digest(commandBytes, commands.length), cli: digest(cliBytes, cli.length) };
}
