/**
 * Run inside the isolated recovery directory. Sidecars carry the private random values and must stay outside
 * the set of delivered files. The audit exposes only boolean facts, even on malformed JSON or invalid ZIP data.
 */
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { JSONReport, JSONReportSuite, JSONReportTestResult } from "@playwright/test/reporter";
import { inspectEvidenceZip } from "../../../../../../tests/support/evidence-zip.mts";

function results(suite: JSONReportSuite): JSONReportTestResult[] {
    const local = suite.specs.flatMap((spec) => spec.tests.flatMap((test) => test.results));
    return local.concat((suite.suites ?? []).flatMap(results));
}

/**
 * The amount of data logged for a failed request can vary. Inspect every raw body and each base64 run inside
 * it, since the runner may have encoded a whole object rather than the individual password or session token.
 * Decode one token at a time to avoid retaining another copy of all previously scanned trace members.
 */
function containsSecret(body: Buffer, needles: string[]) {
    if (needles.some((needle) => body.includes(needle))) return true;
    for (const [token] of body.toString("latin1").matchAll(/[A-Za-z0-9+/]{16,}={0,2}/g)) {
        const decoded = Buffer.from(token, "base64");
        if (needles.some((needle) => decoded.includes(needle))) return true;
    }
    return false;
}

async function audit() {
    let protocolAndCleanup = true;
    const needles: string[] = [];
    for (const mode of ["success", "network-failure"]) {
        const data = JSON.parse(await readFile(`${mode}.json`, "utf8"));
        if (!Array.isArray(data.sentinels) || data.sentinels.length !== 3) throw new Error("MISSING_SENTINELS");
        for (const value of data.sentinels) {
            if (typeof value !== "string" || !value) throw new Error("INVALID_SENTINEL");
            needles.push(value, JSON.stringify(value).slice(1, -1), Buffer.from(value).toString("base64"));
        }
        protocolAndCleanup &&=
            data.cleanupSettled === true &&
            data.protocolValid === true &&
            data.requests === 4 &&
            data.recovered === (mode === "success") &&
            data.patched === data.recovered &&
            data.fixedFailure === (mode === "network-failure");
    }

    const reportBytes = await readFile("report.json");
    const report: JSONReport = JSON.parse(reportBytes.toString());
    const recorded = report.suites.flatMap(results);
    const controlledBodyFailures =
        recorded.length === 2 &&
        recorded.every(
            (result) =>
                result.status === "failed" &&
                result.errors.length === 1 &&
                result.errors[0]?.message.split(/\r?\n/)[0] === "Error: Controlled recovery trace probe failure",
        );

    let secretLeak = containsSecret(reportBytes, needles) || containsSecret(await readFile("runner.log"), needles);
    let archives = 0;
    let members = 0;
    let positive = 0;
    for (const file of await readdir("results", { recursive: true, withFileTypes: true })) {
        if (file.isDirectory()) continue;
        if (!file.isFile()) throw new Error("UNEXPECTED_TRACE_FILE");
        const path = join(file.parentPath, file.name);
        if (!path.endsWith(".zip")) {
            secretLeak ||= containsSecret(await readFile(path), needles);
            continue;
        }
        archives++;
        let marked = false;
        await inspectEvidenceZip(path, (name, content) => {
            members++;
            secretLeak ||= containsSecret(Buffer.from(name), needles) || containsSecret(content, needles);
            if (!name.endsWith(".trace")) return;

            // Require a real step in each archive. A quoted source string does not establish trace capture.
            const lines = content.toString().split(/\r?\n/);
            if (lines.at(-1) === "") lines.pop();
            for (const line of lines) {
                const event = JSON.parse(line);
                if (event.type === "before" && event.method === "test.step" && event.title === "trace-positive-control")
                    marked = true;
            }
        });
        if (marked) positive++;
    }
    process.stdout.write(
        JSON.stringify({
            expectedStats: report.stats.unexpected === 2 && report.stats.skipped === 0,
            controlledBodyFailures,
            twoRetainedArchives: archives === 2,
            nonemptyMembers: members > 0,
            positiveTraceControl: positive === 2,
            protocolAndCleanup,
            secretLeak,
        }),
    );
}

// A parse error may include private source text. The parent checks the exit code before reading the facts.
await audit().catch(() => {
    process.exitCode = 1;
});
