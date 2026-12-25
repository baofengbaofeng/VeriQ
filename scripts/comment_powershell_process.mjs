/**
 * Run the parser in a dedicated POSIX process group or a kill-on-close Windows Job.
 * Both platforms redirect output to ordinary files so inherited handles cannot block the caller on EOF.
 */

import { spawn, spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/**
 * Callers may only discard temporary data once process cleanup has been confirmed.
 */
export class ProcessBudgetError extends Error {
    constructor(category, cleanupComplete = true) {
        super(category);
        this.cleanupComplete = cleanupComplete;
    }
}

const FAILED = 1;
const TIMEOUT = 2;
const OVERFLOW = 3;
const ISOLATION = 4;
const UNCONFIRMED = 5;
const categories = [
    "",
    "PowerShell parser failed",
    "PowerShell parser timeout",
    "PowerShell output budget exceeded",
    "PowerShell process isolation failed",
    "PowerShell parser cleanup unconfirmed",
];

const now = () => Number(process.hrtime.bigint() / 1_000_000n);
const oversized = (dir, limit) => ["stdout", "stderr"].some((name) => statSync(join(dir, name)).size > limit);

/**
 * A missing process group is the normal case after a clean exit. Permission failures or any other
 * uncertainty must stop the audit without releasing files.
 */
function signalGroup(pid, signal) {
    try {
        process.kill(-pid, signal);
        return true;
    } catch (error) {
        if (error.code === "ESRCH") return false;
        throw error;
    }
}

/**
 * Containers may leave zombies until their system reaper runs. They no longer hold open files.
 * Query only group IDs and states, bounding the query by the same deadline as the parser.
 */
function groupActive(pid, deadline) {
    if (!signalGroup(pid, 0)) return false;
    const result = spawnSync("/bin/ps", ["-axo", "pgid=,stat="], {
        encoding: "utf8",
        timeout: Math.max(1, deadline - now()),
        maxBuffer: 1024 * 1024,
        killSignal: "SIGKILL",
    });
    if (result.status !== 0 || result.error || !result.stdout.trim()) throw new Error();
    for (const row of result.stdout.trim().split("\n")) {
        const fields = row.trim().split(/\s+/);
        if (fields.length !== 2 || !/^\d+$/.test(fields[0])) throw new Error();
        if (Number(fields[0]) === pid && !fields[1].startsWith("Z")) return true;
    }
    return false;
}

/**
 * The supervisor has its own event loop so the synchronous audit can still observe direct-child
 * exit, kill remaining group members, and drain the process table under a single monotonic budget.
 */
async function supervise({ args, dir, deadline, reserve, limit }) {
    const stdout = openSync(join(dir, "stdout"), "wx");
    const stderr = openSync(join(dir, "stderr"), "wx");
    let child;
    try {
        if (now() >= deadline - reserve) return TIMEOUT;
        child = spawn(args[0], args.slice(1), { detached: true, stdio: ["ignore", stdout, stderr] });
    } finally {
        closeSync(stdout);
        closeSync(stderr);
    }
    let failed = false;
    child.once("error", () => {
        failed = true;
    });
    if (!child.pid) return FAILED;
    let status = FAILED;
    try {
        writeSync(1, String(child.pid));
        while (!failed) {
            if (oversized(dir, limit)) {
                status = OVERFLOW;
                break;
            }
            if (now() >= deadline - reserve) {
                status = TIMEOUT;
                break;
            }
            if (child.exitCode !== null || child.signalCode !== null) {
                status = child.exitCode === 0 ? 0 : FAILED;
                break;
            }
            await delay(10);
        }
    } finally {
        signalGroup(child.pid, "SIGKILL");
        while ((child.exitCode === null && child.signalCode === null) || groupActive(child.pid, deadline)) {
            if (now() >= deadline) {
                // Retain the parser directory when the process group outlives the cleanup budget.
                status = UNCONFIRMED;
                break;
            }
            // Darwin can return EPERM on a second kill while the direct child is exiting.
            // Wait for its exit before signalling any surviving group members again.
            if (child.exitCode !== null || child.signalCode !== null) signalGroup(child.pid, "SIGKILL");
            await delay(5);
        }
    }
    return status;
}

if (import.meta.main && process.platform !== "win32") {
    try {
        process.exitCode = await supervise(JSON.parse(process.argv[2]));
    } catch {
        process.exitCode = UNCONFIRMED;
    }
}

/**
 * The parent enforces a hard cutoff even if supervisor startup or an OS call stalls.
 * Only a recognized result from a clean supervisor exit can authorize temporary file deletion.
 */
export function runParser(args, dir, timeout, limit) {
    const duration = Math.floor(timeout * 1000);
    const deadline = now() + duration;
    const reserve = Math.min(250, Math.ceil(duration / 10));
    if (duration <= 5) throw new ProcessBudgetError(categories[TIMEOUT]);
    const options = { args, dir, deadline, reserve, limit };
    const windows = process.platform === "win32";
    const command = windows
        ? windowsSupervisor(options)
        : [process.execPath, import.meta.filename, JSON.stringify(options)];
    const result = spawnSync(command[0], command.slice(1), {
        stdio: windows ? "ignore" : ["ignore", "pipe", "ignore"],
        timeout: Math.max(1, deadline - now()),
        killSignal: "SIGKILL",
        windowsHide: true,
    });
    if (
        result.error ||
        result.status === null ||
        !Object.hasOwn(categories, result.status) ||
        result.status === UNCONFIRMED
    ) {
        // A hard cutoff can preempt the POSIX supervisor before its normal group termination step.
        if (!windows && result.error?.code === "ETIMEDOUT") {
            try {
                const pid = Number(result.stdout?.toString());
                if (Number.isSafeInteger(pid) && pid > 1) signalGroup(pid, "SIGKILL");
            } catch {
                // Missing proof always leaves the parser directory intact for investigation.
            }
        }
        throw new ProcessBudgetError(categories[UNCONFIRMED], false);
    }
    if (result.status) throw new ProcessBudgetError(categories[result.status]);
    if (oversized(dir, limit)) throw new ProcessBudgetError(categories[OVERFLOW]);
    if (statSync(join(dir, "stderr")).size !== 0) throw new ProcessBudgetError(categories[FAILED]);
    const output = readFileSync(join(dir, "stdout"));
    if (output.length > limit) throw new ProcessBudgetError(categories[OVERFLOW]);
    if (now() >= deadline) throw new ProcessBudgetError(categories[TIMEOUT]);
    return output;
}

/**
 * Node does not expose CREATE_SUSPENDED or Job accounting. Use only the system Windows PowerShell
 * host to call the Win32 APIs. The pinned pwsh executable remains the sole parser. None of the paths
 * is interpreted as script text, and all arguments are file names or fixed switches without quotes.
 */
function windowsSupervisor({ args, dir, deadline, reserve, limit }) {
    if (args.some((arg) => /["\0]|\\$/.test(arg))) throw new ProcessBudgetError(categories[ISOLATION]);
    const configuration = {
        executable: args[0],
        command: args.map((arg) => '"' + arg + '"').join(" "),
        dir,
        end: Date.now() + deadline - now(),
        reserve,
        limit,
    };
    const data = Buffer.from(JSON.stringify(configuration)).toString("base64");
    const code = String.raw`
$ErrorActionPreference = 'Stop'
try {
    Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class ParserJob {
    [StructLayout(LayoutKind.Sequential)]
    struct Startup {
        public int size;
        public IntPtr reserved, desktop, title;
        public int x, y, width, height, cols, rows, fill, flags;
        public short show, count;
        public IntPtr data, input, output, error;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Child {
        public IntPtr process, thread;
        public int pid, tid;
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
    static extern IntPtr CreateJobObject(IntPtr attrs, string name);
    [DllImport("kernel32.dll")]
    static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] info, int size);
    [DllImport("kernel32.dll")]
    static extern bool QueryInformationJobObject(IntPtr job, int kind, [Out] byte[] info, int size, IntPtr used);
    [DllImport("kernel32.dll")]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    static extern bool TerminateJobObject(IntPtr job, int code);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
    static extern bool CreateProcess(string app, StringBuilder args, IntPtr pa, IntPtr ta, bool inherit,
        int flags, IntPtr env, string directory, ref Startup startup, out Child child);
    [DllImport("kernel32.dll")]
    static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll")]
    static extern bool TerminateProcess(IntPtr process, int code);
    [DllImport("kernel32.dll")]
    static extern uint WaitForSingleObject(IntPtr process, int millis);
    [DllImport("kernel32.dll")]
    static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);

    public static int Run(string app, string args, string dir, long budget, int reserve, long limit) {
        Stopwatch clock = Stopwatch.StartNew();
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) return 4;
        Child child = new Child();
        bool attached = false;
        try {
            byte[] limits = new byte[IntPtr.Size == 8 ? 144 : 112];
            BitConverter.GetBytes(0x2000).CopyTo(limits, 16);
            if (!SetInformationJobObject(job, 9, limits, limits.Length)) return 4;
            FileShare share = FileShare.ReadWrite | FileShare.Inheritable;
            using (FileStream stdout = File.Open(
                Path.Combine(dir, "stdout"), FileMode.CreateNew, FileAccess.Write, share))
            using (FileStream stderr = File.Open(
                Path.Combine(dir, "stderr"), FileMode.CreateNew, FileAccess.Write, share))
            {
                Startup startup = new Startup();
                startup.size = Marshal.SizeOf(startup);
                startup.flags = 0x100;
                startup.output = stdout.SafeFileHandle.DangerousGetHandle();
                startup.error = stderr.SafeFileHandle.DangerousGetHandle();
                if (clock.ElapsedMilliseconds >= budget - reserve) return 2;
                if (!CreateProcess(app, new StringBuilder(args), IntPtr.Zero, IntPtr.Zero, true,
                    4, IntPtr.Zero, null, ref startup, out child)) return 4;
                attached = AssignProcessToJobObject(job, child.process);
                if (!attached || ResumeThread(child.thread) == uint.MaxValue) return 4;
                while (clock.ElapsedMilliseconds < budget - reserve) {
                    if (stdout.Length > limit || stderr.Length > limit) return 3;
                    uint wait = WaitForSingleObject(child.process, 10);
                    if (wait == 0) {
                        uint code;
                        return GetExitCodeProcess(child.process, out code) && code == 0 ? 0 : 1;
                    }
                    if (wait != 258) return 4;
                }
                return 2;
            }
        } finally {
            try {
                if (child.process != IntPtr.Zero) {
                    if (!(attached ? TerminateJobObject(job, 1) : TerminateProcess(child.process, 1)))
                        throw new InvalidOperationException();
                    byte[] accounting = new byte[48];
                    do {
                        if (clock.ElapsedMilliseconds >= budget ||
                            !QueryInformationJobObject(job, 1, accounting, accounting.Length, IntPtr.Zero))
                            throw new InvalidOperationException();
                        if (BitConverter.ToUInt32(accounting, 40) == 0 &&
                            WaitForSingleObject(child.process, 0) == 0) break;
                        System.Threading.Thread.Sleep(5);
                    } while (true);
                }
            } finally {
                if (child.thread != IntPtr.Zero) CloseHandle(child.thread);
                if (child.process != IntPtr.Zero) CloseHandle(child.process);
                CloseHandle(job);
            }
        }
    }
}
'@
    $config = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${data}')) | ConvertFrom-Json
    $budget = $config.end - [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    exit [ParserJob]::Run($config.executable, $config.command, $config.dir, $budget, $config.reserve, $config.limit)
} catch { exit 5 }
`;
    return [
        join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(code, "utf16le").toString("base64"),
    ];
}
