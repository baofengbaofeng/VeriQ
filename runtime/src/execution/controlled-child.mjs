import { ChildProcess } from "node:child_process";
import { readSync } from "node:fs";
import { inspectJournalFd, validateBinding, validateJournal } from "./controlled-child-protocol.mjs";

/**
 * VeriQ's parent-side observer serves ordinary Node and TypeScript consumers uniformly and preserves the original
 * ChildProcess exit and error facts; it borrows the journal FD without taking ownership of process termination,
 * descriptor
 * closing, or persistent stop proof.
 * The caller should call it synchronously right after spawn returns, since any asynchronous wait risks missing the
 * exit.
 * Only a journal-tail SEAL or the currently read EOF cannot end this observation. Normal business codes zero and one
 * keep
 * the original rule, and one hundred thirty additionally requires this cancellation to have been authorized.
 * An observation timeout ends only the observation, does not silently signal the CLI, and does not claim the object has
 * exited. Integration of overall Worker and Chrome ownership is left to a later slice, and this module handles only one
 * CLI.
 * @param {import('node:child_process').ChildProcess} child
 * @param {import('./controlled-child.mjs').ObservedCliOptions} options
 * @returns {ReturnType<import('./controlled-child.mjs').trackObservedCli>}
 */
export function trackObservedCli(child, options) {
    if (!(child instanceof ChildProcess)) throw new TypeError("CONTROLLED_CHILD_HANDLE_REQUIRED");
    let error = false;
    let terminal = false;
    let settle;
    let timer;
    const exited = new Promise((resolve) => {
        settle = resolve;
    });

    /**
     * The first termination synchronously closes the cancellation window and fixes the exit observation, and a later
     * real
     * exit cannot turn an earlier timeout or error into success; the timer only constrains the observation wait, and
     * clearing it does not replace any actual child-process cleanup. terminal is set before resolve to prevent a
     * promise
     * callback or another exit listener from re-authorizing. exit, error, and timeout share the same gate, and a
     * failure
     * state cannot be overwritten by event order. A real error also has a sticky flag, and final verification still
     * rejects it first. settle passes only the observation result to the caller and does not touch borrowed files.
     * When a
     * normal exit and a timeout occur almost simultaneously, the observation event that arrives first is the endpoint.
     * A
     * later exit is still saved by the object itself for the holder to complete resource cleanup independently.
     */
    const finish = (value) => {
        if (terminal) return;
        terminal = true;
        clearTimeout(timer);
        settle(value);
    };
    child.on("error", () => {
        error = true;
        finish({ kind: "failure", reason: "CLI_ERROR" });
    });
    child.once("exit", (code, signal) => finish({ kind: "exit", code, signal }));
    if (child.exitCode !== null || child.signalCode !== null) finish({ kind: "failure", reason: "CLI_ALREADY_EXITED" });

    /**
     * The expected identity and the launch-time compatibility authorization are immediately copied by the original
     * protocol validator, after which only the snapshot or a matching boolean is kept; re-verifying the copy can reject
     * malicious input where a getter changes identity between validation and value retrieval. The protocol field list,
     * UUID rule, or nonce rule is not copied here, avoiding a second parser. The first validation reads the caller's
     * object, and the second validation reads only plain snapshot data. The second verification also blocks a getter
     * that
     * returns the wrong type but was temporarily valid in the first check. Later modifications to options,
     * expectedBinding,
     * or authorizedCancellation do not change permission. The compatibility field keeps its original semantics: a valid
     * structure with a mismatched identity only means no authorization.
     * Equality comparison relies on the fixed field order returned by the validator, and caller key order does not
     * affect
     * matching. An invalid structure still throws at registration, and only the new method uniformly converts the
     * cancellation-rejection code. Final verification touches only the binding snapshot and cannot be affected by the
     * caller replacing options properties.
     */
    const binding = validateBinding(validateBinding(options.expectedBinding));
    const fd = options.journalFd;
    let authorized =
        options.authorizedCancellation === undefined
            ? false
            : JSON.stringify(validateBinding(validateBinding(options.authorizedCancellation))) ===
              JSON.stringify(binding);

    /**
     * The timeout is scheduled only when registration has not found a terminal state, and an object that already
     * missed the
     * exit cannot hang a meaningless timer; the deadline callback goes through the same synchronous gate as real events
     * and
     * cannot let later authorization revive the observation. A positive safe integer follows the original public option
     * contract and introduces no extra waiting policy. The timer does not call kill, and the caller still decides how
     * to
     * end its own child object. When no deadline is specified, no default is added, keeping the existing semantics of
     * waiting indefinitely for real events. terminal ensures that after the deadline has fired, a real exit cannot
     * replace the fixed failure with exit.
     */
    if (options.timeoutMs !== undefined) {
        if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0)
            throw new TypeError("CONTROLLED_CHILD_TIMEOUT_INVALID");
        if (!terminal) timer = setTimeout(() => finish({ kind: "failure", reason: "CLI_TIMEOUT" }), options.timeoutMs);
    }
    let result;
    return {
        exited,

        /**
         * Dynamic authorization accepts only the current identity that is still alive and whose observation is not
         * terminated, and checks the real object's exit field to cover the window before and after exit dispatch; all
         * invalid input is converted into a fixed English rejection without leaking the getter's raw exception.
         * validateBinding handles the strict structure and snapshot copy, and this interface does not accept a partial
         * binding or field merging. authorized is written only after comparing all identity fields, and no failure
         * branch
         * has a permission side effect. The plain snapshot is re-verified, avoiding an accessor returning a different
         * generation or invalid structure after protocol validation. The window is re-checked after validation,
         * rejecting
         * observation termination caused by the caller's getter reentry. child.exitCode and signalCode are already
         * visible
         * in an earlier exit callback, so terminal cannot be the only reliance. The same valid authorization may
         * succeed
         * repeatedly within the window, and after exit it must be rejected even if previously authorized. One hundred
         * thirty must still pass final sealed-journal verification, and this method does not return any positive stop
         * conclusion early.
         * A wrong call does not clear an earlier valid authorization, but also creates no new permission source. Error
         * messages contain no attemptId, nonce, field content, or caller exception information.
         */
        authorizeCancellation(value) {
            try {
                if (terminal || error || child.exitCode !== null || child.signalCode !== null) throw new Error();
                const snapshot = validateBinding(validateBinding(value));
                if (
                    JSON.stringify(snapshot) !== JSON.stringify(binding) ||
                    terminal ||
                    error ||
                    child.exitCode !== null ||
                    child.signalCode !== null
                )
                    throw new Error();
                authorized = true;
            } catch {
                throw new Error("CONTROLLED_CHILD_CANCELLATION_REJECTED");
            }
        },

        /**
         * Final verification caches the same promise and first waits for the observation to terminate, preserving the
         * original business exit and strict journal rules; authorization can occur only before the real exit, and the
         * timing of verifyFinal does not reopen the authorization window. An observation failure returns the original
         * English reason directly and does not map a timeout to a normal exit. signal, an unknown code, a dedicated
         * fault
         * code, and an unauthorized one hundred thirty are all rejected from the positive result. A legal exit code is
         * only
         * a prerequisite for journal verification and cannot alone prove the object roster is closed. The borrowed FD
         * is
         * always used for positioned reading, and the shared file offset does not change the final snapshot.
         * The success scope covers only direct asynchronous child objects and not arbitrary detached descendants.
         * verifyFinal
         * may start waiting before cancellation is called, and the authorization fact is consumed only after exit. The
         * cached promise lets parallel verification calls share the read result without rebuilding the state machine.
         */
        verifyFinal() {
            result ??= (async () => {
                const observation = await exited;
                if (error) return { ok: false, reason: "CLI_ERROR" };
                if (observation.kind === "failure") return { ok: false, reason: observation.reason };
                if (
                    observation.signal !== null ||
                    ![0, 1, 130].includes(observation.code ?? -1) ||
                    (observation.code === 130 && !authorized)
                )
                    return { ok: false, reason: "CLI_EXIT_REJECTED" };
                try {
                    const before = inspectJournalFd(fd);
                    const bytes = Buffer.alloc(Number(before.size));
                    let offset = 0;
                    while (offset < bytes.length) {
                        const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
                        if (count <= 0) throw new Error("CONTROLLED_CHILD_SNAPSHOT_TRUNCATED");
                        offset += count;
                    }

                    /**
                     * The same FD's device, inode, length, and nanosecond timestamp must stay consistent before and
                     * after
                     * the
                     * positioned read, and an extra read must confirm the tail did not grow; truncation, rewriting, or
                     * changes are not handed to the parser to guess a seal. inspectJournalFd also verifies the regular
                     * file,
                     * owner, exact permissions, and size limit. This check does not reopen the file by string path,
                     * avoiding
                     * a replaced path introducing a different object. Extra bytes are still checked after the complete
                     * read,
                     * and a temporary EOF cannot bypass the real-exit prerequisite. The parser continues to require a
                     * unique
                     * trailing SEAL, consecutive seq, and the actual exit of each intent. Any file or protocol
                     * exception
                     * returns JOURNAL_INVALID and does not fabricate partial-object success.
                     */
                    const after = inspectJournalFd(fd);
                    if (
                        before.dev !== after.dev ||
                        before.ino !== after.ino ||
                        before.size !== after.size ||
                        before.mtimeNs !== after.mtimeNs ||
                        before.ctimeNs !== after.ctimeNs ||
                        readSync(fd, Buffer.alloc(1), 0, 1, bytes.length) !== 0
                    ) {
                        return { ok: false, reason: "JOURNAL_CHANGED" };
                    }
                    const { objects } = validateJournal(bytes, binding);
                    return {
                        ok: true,
                        exitCode: observation.code,
                        objects,
                        coverage: "DIRECT_ASYNC_CHILDREN",
                    };
                } catch {
                    return { ok: false, reason: "JOURNAL_INVALID" };
                }
            })();
            return result;
        },
    };
}
