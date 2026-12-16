import { lstat, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "../../../apps/desktop/tests/fixtures";
import { bindAgentControl } from "./agent-wire";

/**
 * Test background identity comes from actual authentication state; Linux process observation keeps uid, start
 * clock, and exit state together.
 *
 * A vanished PID, changed start clock, or zombie proves only that the original process exited; a zombie must
 * not be treated as a still-running independent background.
 */
async function identity(pid: number) {
    try {
        const raw = await readFile(`/proc/${pid}/stat`, "utf8");
        const fields = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
        return { uid: (await stat(`/proc/${pid}`)).uid, state: fields[0], start: fields[19] };
    } catch (error) {
        if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
        throw error;
    }
}

export async function captureTestAgent(profile: string, expectedPid?: number) {
    const control = await bindAgentControl(profile);
    const { pid } = await control.call({ operation: "status" });
    if (!pid || !Number.isSafeInteger(pid) || pid < 2 || (expectedPid !== undefined && pid !== expectedPid))
        throw new Error("TEST_AGENT_IDENTITY_MISMATCH");
    const observed = await identity(pid);
    if (!observed?.start || observed.state === "Z" || observed.uid !== process.getuid?.())
        throw new Error("TEST_AGENT_OWNER_MISMATCH");
    return { profile, pid, uid: observed.uid, start: observed.start, control };
}

/**
 * Test cleanup requests a stop through the same profile's authentication protocol, then waits for real process exit and
 * descriptor revocation.
 *
 * It must not hand the profile to the next scenario after merely sending SIGTERM; identity mismatch fails with
 * diagnostics, without killing an unknown PID or deleting a still-owned database.
 */
export async function stopTestAgent(
    profile: string,
    pid: number,
    proof?: Awaited<ReturnType<typeof captureTestAgent>>,
): Promise<void> {
    const before = await identity(pid);
    if (
        proof &&
        (profile !== proof.profile ||
            pid !== proof.pid ||
            (before && (before.start !== proof.start || before.uid !== proof.uid)))
    )
        throw new Error("TEST_AGENT_IDENTITY_MISMATCH");
    if (before && before.uid !== process.getuid?.()) throw new Error("TEST_AGENT_OWNER_MISMATCH");
    if (before && before.state !== "Z") {
        try {
            const client = proof?.control ?? (await bindAgentControl(profile));
            const state = await client.call({ operation: "status" });
            if (!state || typeof state !== "object" || !("pid" in state) || state.pid !== pid)
                throw new Error("TEST_AGENT_IDENTITY_MISMATCH");
            const verified = await identity(pid);
            if (!verified || verified.uid !== before.uid || verified.start !== before.start)
                throw new Error("TEST_AGENT_IDENTITY_MISMATCH");
            if ((await client.call({ operation: "stop" })).stopped !== true)
                throw new Error("TEST_AGENT_STOP_UNCONFIRMED");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
    }
    await expect
        .poll(
            async () => {
                const current = await identity(pid);
                return !current || current.state === "Z" || current.start !== before?.start;
            },
            { timeout: 15000, message: "Owned test Agent must exit before profile reuse" },
        )
        .toBe(true);
    await expect
        .poll(
            async () => {
                try {
                    await lstat(join(profile, "desktop-agent.json"));
                    return false;
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
                    throw error;
                }
            },
            { timeout: 15000, message: "Agent descriptor must be revoked before profile reuse" },
        )
        .toBe(true);
    console.log("Owned test Agent exited and descriptor removed", pid, before?.start);
}
