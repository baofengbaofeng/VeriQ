/**
 * Inspect the real CLI output inside a time-limited child. The endpoint, token and captured output arrive on
 * standard input so none of them enter the argument list. Only fixed report types, counts and flags may leave.
 */
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { json } from "node:stream/consumers";
import { inspectEvidenceZip } from "../../../tests/support/evidence-zip.mts";

/**
 * Check the markers verbatim, as URL components and paths, escaped for JSON, or encoded as standard or URL-safe
 * base64. Several representations can coincide for an ASCII token, so count each distinct form only once.
 */
function variants(value: string) {
    const encoded = encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16)}`);
    const base64 = Buffer.from(value).toString("base64");
    const urlSafe = base64.replaceAll("+", "-").replaceAll("/", "_");
    return [
        value,
        encoded,
        encoded.replaceAll("%3A", ":").replaceAll("%2F", "/"),
        JSON.stringify(value).slice(1, -1),
        base64,
        urlSafe,
        urlSafe.replace(/=+$/, ""),
    ];
}

async function scan() {
    const input = (await json(process.stdin)) as Record<"endpoint" | "token" | "stdout" | "stderr", string>;
    const forms = new Set([...variants(input.endpoint), ...variants(input.token)]);
    const facts = {
        hits: 0,
        containers: {} as Record<string, number>,
        files: 0,
        traceFiles: 0,
        traceEntries: 0,
        sourceEntries: 0,
        htmlZipEntries: 0,
        referencedFiles: 0,
        mainReport: false,
        fixedFailure: false,
    };
    function check(body: Buffer, kind: string) {
        for (const marker of forms) {
            if (!body.includes(marker)) continue;
            facts.hits++;
            facts.containers[kind] = (facts.containers[kind] ?? 0) + 1;
        }
        if (body.includes("VERIQ_BROWSER_CONNECTION_FAILED")) facts.fixedFailure = true;
    }

    // Include trace source members even if they contain a copy of the test's private configuration.
    async function archive(body: Buffer, kind: "trace.zip:decoded" | "report.html:decoded") {
        await inspectEvidenceZip(body, (name, content) => {
            check(Buffer.from(name), kind);
            check(content, kind);
            if (kind === "trace.zip:decoded") facts.traceEntries++;
            else facts.htmlZipEntries++;
            if (name.includes("src@")) facts.sourceEntries++;
        });
    }

    for (const folder of ["reports", "results"]) {
        if (!existsSync(folder)) continue;
        for (const file of await readdir(folder, { recursive: true, withFileTypes: true })) {
            if (file.isDirectory()) continue;
            if (!file.isFile() || ++facts.files > 4096) throw new Error("INVALID_REPORT_TREE");
            const path = join(file.parentPath, file.name);
            const rel = relative(process.cwd(), path).split(sep).join("/");
            const body = await readFile(path);
            if (rel === "reports/playwright.json") check(body, "json");
            else if (rel === "reports/junit.xml") check(body, "junit");
            else if (rel === "reports/html/index.html") {
                // Only the main HTML report embeds a ZIP. Static viewer pages are still scanned byte for byte.
                check(body, "report.html");
                const match = /data:application\/zip;base64,([A-Za-z0-9+/=\r\n]+)/.exec(body.toString("latin1"));
                if (!match?.[1]) throw new Error("REPORT_ZIP_REQUIRED");
                const encoded = match[1].replace(/[\r\n]/g, "");
                const bytes = Buffer.from(encoded, "base64");
                if (bytes.toString("base64") !== encoded) throw new Error("INVALID_REPORT_BASE64");
                await archive(bytes, "report.html:decoded");
                facts.mainReport = true;
            } else if (rel.endsWith(".zip")) {
                check(body, "trace.zip");
                await archive(body, "trace.zip:decoded");
                facts.traceFiles++;
            } else check(body, "referenced-data");
            if (rel.startsWith("reports/html/data/") || rel.startsWith("reports/html/trace/")) facts.referencedFiles++;
        }
    }
    for (const field of ["stdout", "stderr"] as const) check(Buffer.from(input[field], "base64"), field);
    process.stdout.write(JSON.stringify(facts));
}

// Discard parser diagnostics because malformed input could expose private output verbatim.
await scan().catch(() => {
    process.exitCode = 1;
});
