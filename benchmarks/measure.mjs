// Linux measurements. Sample the selected process trees, never the benchmark's own CPU.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    readlinkSync,
    appendFileSync,
    closeSync,
    openSync,
    readFileSync,
    readdirSync,
    readSync,
    statSync,
} from "node:fs";
import { freemem, totalmem } from "node:os";

export function distribution(values) {
    if (!values.length) return null;
    const ordered = [...values].sort((a, b) => a - b);
    const q = (p) => ordered[Math.ceil((ordered.length * p) / 100) - 1];
    return { count: ordered.length, p50: q(50), p95: q(95), p99: q(99), max: q(100) };
}

// Only retain route categories, status and duration. proc_time on the wire is seconds.
export function timing(line) {
    if (!line.includes(" _com_request_out||")) return;
    const fields = Object.fromEntries(
        line
            .split("||")
            .slice(1)
            .map((pair) => pair.split("=")),
    );
    const status = Number(fields.errno);
    const ms = Number(fields.proc_time) * 1000;
    assert.ok(Number.isInteger(status) && status >= 100 && Number.isFinite(ms) && ms >= 0, "Invalid server timing");
    let route = "other";
    if (fields.uri?.endsWith("/runtime/claims")) route = status === 204 ? "emptyClaim" : "claim";
    else if (fields.uri?.endsWith("/heartbeat")) route = "heartbeat";
    else if (fields.uri?.endsWith("/activate")) route = "activate";
    else if (/\/runs\/[^/]+$/.test(fields.uri)) route = "query";
    return { route, status, ms };
}

export function latency(rows) {
    return Object.fromEntries(
        ["claim", "emptyClaim", "heartbeat", "query", "activate", "other"].map((route) => {
            const selected = rows.filter((row) => row.route === route);
            const ok = selected.filter((row) => row.status >= 200 && row.status < 300);
            return [
                route,
                {
                    successMs: distribution(ok.map((row) => row.ms)),
                    errors: selected.length - ok.length,
                    failureRate: selected.length ? 1 - ok.length / selected.length : null,
                },
            ];
        }),
    );
}

// Pass the stderr file of a dedicated API. Reject log rotation rather than counting a partial interval.
export function readInterval(file) {
    if (!file) return () => null;
    const start = statSync(file);
    return () => {
        const end = statSync(file);
        assert.ok(start.ino === end.ino && end.size >= start.size, "API log rotated");
        const fd = openSync(file, "r");
        try {
            const rows = [];
            let partial = "";
            const buffer = Buffer.alloc(65536);
            for (let pos = start.size; pos < end.size; ) {
                const n = readSync(fd, buffer, 0, Math.min(end.size - pos, buffer.length), pos);
                assert.ok(n, "Incomplete API log");
                pos += n;
                const lines = (partial + buffer.toString("utf8", 0, n)).split("\n");
                partial = lines.pop();
                for (const line of lines) {
                    const row = timing(line);
                    if (row) rows.push(row);
                }
            }
            assert.ok(rows.length, "No _com_request_out records. Check API stderr and LOG_LEVEL=NOTICE.");
            return rows;
        } finally {
            closeSync(fd);
        }
    };
}

export function writer(path) {
    const fd = openSync(path, "wx", 0o600);
    closeSync(fd);
    return (event, values) =>
        appendFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), event, ...values })}\n`);
}

let ticks;
const read = (path) => readFileSync(path, "utf8").trim();
export function sample(pid, extras = {}) {
    ticks ??= Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }));
    const metrics = {
        systemUsedMiB: (totalmem() - freemem()) / 2 ** 20,
        treeMiB: 0,
        treeSeconds: 0,
        readBytes: 0,
        writeBytes: 0,
        roles: {},
    };
    // /proc/<tid>/children depends on CONFIG_CHECKPOINT_RESTORE. Build a PPID map
    // from stat instead so kernels without it still count every browser process.
    const children = new Map();
    for (const entry of readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        try {
            const stat = read(`/proc/${entry}/stat`);
            const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
            if (!children.has(parent)) children.set(parent, []);
            children.get(parent).push(Number(entry));
        } catch (error) {
            if (!["ESRCH", "ENOENT", "EACCES"].includes(error.code)) throw error;
        }
    }
    const seen = new Set();
    function visit(id, root) {
        if (seen.has(id)) return;
        seen.add(id);
        const dir = `/proc/${id}`;
        try {
            const stat = read(`${dir}/stat`);
            const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
            const comm = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
            // Node 24 names its primary thread MainThread. Use the executable
            // when accessible and fall back to comm for restricted procfs.
            let program = comm;
            if (!root) {
                try {
                    program = readlinkSync(`${dir}/exe`).split("/").at(-1);
                } catch {
                    // A process can exit between enumeration and sampling.
                }
            }
            const name =
                root ??
                (program.startsWith("veriq-super")
                    ? "supervisor"
                    : program === "node"
                      ? "node"
                      : /chrom|headless/.test(program)
                        ? "browser"
                        : "other");
            const rss = Number(read(`${dir}/status`).match(/VmRSS:\s+(\d+)/)?.[1] ?? 0) / 1024;
            metrics.roles[name] ??= { count: 0, rssMiB: 0, maxProcessMiB: 0, cpuSeconds: 0 };
            const role = metrics.roles[name];
            role.count++;
            role.rssMiB += rss;
            role.maxProcessMiB = Math.max(rss, role.maxProcessMiB);
            role.cpuSeconds += (Number(fields[11]) + Number(fields[12])) / ticks;
            if (root && root !== "agent") return;
            metrics.treeMiB += rss;
            // Include already waited-for children as well as the live descendants.
            metrics.treeSeconds += fields.slice(11, 15).reduce((sum, n) => sum + Number(n), 0) / ticks;
            try {
                const io = read(`${dir}/io`);
                if (metrics.readBytes !== null) {
                    metrics.readBytes += Number(io.match(/^read_bytes: (\d+)/m)[1]);
                    metrics.writeBytes += Number(io.match(/^write_bytes: (\d+)/m)[1]);
                }
            } catch {
                metrics.readBytes = metrics.writeBytes = null;
            }
            for (const child of children.get(id) ?? []) visit(child);
        } catch (error) {
            if (root || !["ESRCH", "ENOENT"].includes(error.code)) throw error;
        }
    }
    visit(pid, "agent");
    for (const [name, id] of Object.entries(extras)) {
        if (id) {
            assert.match(String(id), /^[1-9]\d*$/);
            visit(Number(id), name);
        }
    }
    return metrics;
}

export function database(file) {
    if (!file) return null;
    const sql =
        "SHOW GLOBAL STATUS WHERE Variable_name IN " +
        "('Threads_connected','Innodb_row_lock_time','Innodb_row_lock_waits')";
    const lines = execFileSync(
        "mysql",
        [`--defaults-extra-file=${file}`, "--batch", "--skip-column-names", "--execute", sql],
        { encoding: "utf8" },
    );
    return Object.fromEntries(
        lines
            .trim()
            .split("\n")
            .map((line) => {
                const [key, value] = line.split("\t");
                return [key, Number(value)];
            }),
    );
}

export function resourceSummary(samples, elapsedMs, requests, tasks) {
    const first = samples[0],
        last = samples.at(-1);
    const change = (key) => (first[key] === null || last[key] === null ? null : last[key] - first[key]);
    const serverCpu = last.roles.api && first.roles.api ? last.roles.api.cpuSeconds - first.roles.api.cpuSeconds : null;
    const roles = [...new Set(samples.flatMap((row) => Object.keys(row.roles)))];
    return {
        agentOneCorePercent: ((last.roles.agent.cpuSeconds - first.roles.agent.cpuSeconds) * 100000) / elapsedMs,
        treePeakMiB: Math.max(...samples.map((s) => s.treeMiB)),
        supervisorMaxMiB: Math.max(...samples.map((s) => s.roles.supervisor?.maxProcessMiB ?? 0)) || null,
        rssMiB: Object.fromEntries(
            roles.map((role) => [role, distribution(samples.map((s) => s.roles[role]?.rssMiB ?? 0))]),
        ),
        cpuSecondsPerTask: tasks ? change("treeSeconds") / tasks : null,
        apiCpuSecondsPer1000: requests && serverCpu !== null ? (serverCpu * 1000) / requests : null,
        readBytes: change("readBytes"),
        writeBytes: change("writeBytes"),
    };
}
