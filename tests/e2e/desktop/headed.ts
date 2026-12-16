import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, readdir, readlink, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "../../../apps/desktop/tests/fixtures";

const command = promisify(execFile);
type Observation = {
    windowId: string;
    pid: number;
    workerPid: number;
    guardianPid: number;
    attemptId: string;
    ancestors: number[];
    executable: string;
    arguments: string[];
    display: string;
    mode: "headed";
    browserVersion: "158.0.8127.18";
    mapState: "IsViewable";
};

/**
 * The process directory may disappear normally after window enumeration, so reading fields of an observed PID
 * treats only kernel-reported disappearance as candidate invalidation.
 *
 * Permission errors and other I/O failures keep propagating, avoiding silently retrying real host problems in
 * the evidence loop.
 */
async function processField(pid: number, field: "stat" | "environ" | "cmdline"): Promise<string | undefined> {
    try {
        return await readFile(`/proc/${pid}/${field}`, "utf8");
    } catch (error) {
        if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
        throw error;
    }
}

/**
 * A native window tree contains root-window, parent-window metadata, and child-window records together.
 *
 * The enumerator only supplies XID candidates and does not prove visibility or process ownership; callers must
 * still run actual xprop, IsViewable, binary, and ancestry-chain checks rather than substituting text matching
 * for real window checks.
 */
export function x11WindowIds(tree: string): string[] {
    return (tree.match(/0x[0-9a-f]+/gi) ?? []).filter((id) => BigInt(id) !== 0n);
}

/**
 * While business responses are held back by the fixture, reverse-look up the full browser and guardian descendant chain
 * from real X11 windows.
 *
 * Read the Attempt's actual generated configuration and the worker display environment; all observations come
 * from the same Attempt owned by this round, the execution directory is chosen by the test host, and a separate
 * sample browser must not stand in for proof of the actual Run's wiring.
 */
export async function observeHeadedRun(
    profile: string,
    agentPid: number,
    executable: string,
    evidence: string,
    executionDirectory = "offline",
): Promise<Observation> {
    const display = process.env.DISPLAY;
    if (!display) throw new Error("TEST_DISPLAY_REQUIRED");
    const binary = await realpath(executable);
    expect((await command(binary, ["--version"])).stdout).toContain("158.0.8127.18");
    const directory = join(profile, executionDirectory, "processes");
    const journals = await Promise.all(
        (await readdir(directory))
            .filter((name) => name.endsWith(".process.json"))
            .map(
                async (name) =>
                    JSON.parse(await readFile(join(directory, name), "utf8")) as {
                        state: string;
                        attemptId: string;
                        pid: number;
                        guardianPid: number;
                    },
            ),
    );
    const active = journals.filter((item) => item.state === "RUNNING");
    expect(active).toHaveLength(1);
    const owned = active[0];
    if (!owned) throw new Error("TEST_ACTIVE_WORKER_REQUIRED");
    let observation: Observation | undefined;
    await expect
        .poll(
            async () => {
                const tree = (await command("xwininfo", ["-root", "-tree"])).stdout;
                for (const windowId of x11WindowIds(tree)) {
                    let pid: number;
                    try {
                        const property = (await command("xprop", ["-id", windowId, "_NET_WM_PID"])).stdout;
                        pid = Number(property.match(/=\s*(\d+)/)?.[1]);
                        if (!Number.isSafeInteger(pid) || pid <= 1) continue;
                        if ((await readlink(`/proc/${pid}/exe`)) !== binary) continue;
                        const window = (await command("xwininfo", ["-id", windowId])).stdout;
                        if (!/Map State:\s*IsViewable/.test(window)) continue;
                    } catch (error) {
                        // Enumeration and window-property reads are not atomic, so normally destroyed windows or
                        // just-exited processes can be removed from the candidate set; accept only these explicit
                        // invalidation signals, while other display-connection, permission, or command failures must
                        // terminate acceptance rather than be swallowed.
                        const failure = error as NodeJS.ErrnoException & { stderr?: string };
                        if (
                            ["ENOENT", "ESRCH"].includes(failure.code ?? "") ||
                            /BadWindow \(invalid Window parameter\)/.test(failure.stderr ?? "")
                        )
                            continue;
                        throw error;
                    }
                    const ancestors = [pid];
                    let cursor = pid;
                    for (let i = 0; i < 20 && cursor !== agentPid && cursor > 1; i++) {
                        const stat = await processField(cursor, "stat");
                        if (stat === undefined) return false;
                        cursor = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
                        ancestors.push(cursor);
                    }
                    if (
                        !ancestors.includes(owned.pid) ||
                        !ancestors.includes(owned.guardianPid) ||
                        !ancestors.includes(agentPid)
                    )
                        continue;
                    expect(ancestors).toContain(owned.pid);
                    expect(ancestors).toContain(owned.guardianPid);
                    expect(ancestors).toContain(agentPid);
                    const rawEnvironment = await processField(owned.pid, "environ");
                    const rawCommand = await processField(pid, "cmdline");
                    if (rawEnvironment === undefined || rawCommand === undefined) return false;
                    const environment = rawEnvironment.split("\0");
                    const arguments_ = rawCommand.split("\0").filter(Boolean);
                    expect(arguments_.some((argument) => argument.startsWith("--headless"))).toBe(false);
                    expect(arguments_.some((argument) => /^--no-sandbox(?:=|$)/.test(argument))).toBe(false);
                    expect(environment).toContain(`DISPLAY=${process.env.DISPLAY}`);
                    if (process.env.XAUTHORITY) expect(environment).toContain(`XAUTHORITY=${process.env.XAUTHORITY}`);
                    const config = await readFile(
                        join(profile, executionDirectory, "work", owned.attemptId, "playwright.config.mjs"),
                        "utf8",
                    );
                    const actual = JSON.parse(config.slice("export default ".length, config.lastIndexOf(";"))) as {
                        use: { headless: boolean; launchOptions: { executablePath: string } };
                    };
                    expect(actual.use.headless).toBe(false);
                    expect(await realpath(actual.use.launchOptions.executablePath)).toBe(binary);
                    observation = {
                        windowId,
                        pid,
                        workerPid: owned.pid,
                        guardianPid: owned.guardianPid,
                        attemptId: owned.attemptId,
                        ancestors,
                        executable: binary,
                        arguments: arguments_,
                        display,
                        mode: "headed",
                        browserVersion: "158.0.8127.18",
                        mapState: "IsViewable",
                    };
                    return true;
                }
                return false;
            },
            { timeout: 10000 },
        )
        .toBe(true);
    if (!observation) throw new Error("HEADED_WINDOW_MISSING");
    await command("import", ["-window", observation.windowId, join(evidence, "headed-visible.png")]);
    await writeFile(join(evidence, "headed-observation.json"), JSON.stringify(observation, null, 4) + "\n");
    return observation;
}

/**
 * After a headed run ends, verify the platform-reported stop fact, the local guardian's final state, and window
 * disappearance together.
 *
 * Then confirm the PIDs owned by that run have exited; an earlier window screenshot proves only loading and
 * cannot alone prove the browser and worker were converged by the original stop path.
 */
export async function assertHeadedStopped(
    profile: string,
    observation: Observation,
    processStopped: unknown,
    evidence: string,
    executionDirectory = "offline",
) {
    expect(processStopped).toBe(true);
    const journal = JSON.parse(
        await readFile(join(profile, executionDirectory, "processes", `${observation.attemptId}.process.json`), "utf8"),
    ) as { state: string };
    expect(journal.state).toBe("STOPPED");
    await expect
        .poll(async () => (await command("xwininfo", ["-root", "-tree"])).stdout.includes(observation.windowId))
        .toBe(false);
    for (const pid of [observation.pid, observation.workerPid, observation.guardianPid]) {
        await expect
            .poll(async () => {
                try {
                    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
                    return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z ");
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
                    throw error;
                }
            })
            .toBe(true);
    }
    await writeFile(
        join(evidence, "headed-stopped.json"),
        JSON.stringify(
            {
                attemptId: observation.attemptId,
                processStopped,
                journalState: journal.state,
                windowGone: true,
                ownedPidsExited: true,
            },
            null,
            4,
        ) + "\n",
    );
}
