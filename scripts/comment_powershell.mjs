/**
 * The official Parser API receives raw source as data in a private directory.
 * Only a complete, input-bound reply may supply byte ranges to the comment audit.
 */

import { createHash } from "node:crypto";
import { accessSync, constants, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";

import { ProcessBudgetError, runParser } from "./comment_powershell_process.mjs";

/**
 * The same exact runtime version is required by discovery, preparation and the parser protocol.
 */
export const VERSION = "7.6.6";
const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const TIMEOUT_SECONDS = 20;
const HELPER = String.raw`
param([string]$SourcePath)
$ErrorActionPreference = 'Stop'
try {
    if ($PSVersionTable.PSVersion.ToString() -cne '${VERSION}' -or
        $PSVersionTable.PSEdition -cne 'Core') { exit 2 }
    $bytes = [System.IO.File]::ReadAllBytes($SourcePath)
    $text = [System.Text.UTF8Encoding]::new($false, $true).GetString($bytes)
    $tokens = $null
    $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseInput(
        $text, [ref]$tokens, [ref]$errors)
    function Get-CommentSpans([System.Management.Automation.Language.Token[]]$items) {
        foreach ($token in $items) {
            if ($token.Kind -eq [System.Management.Automation.Language.TokenKind]::Comment) {
                ,@($token.Extent.StartOffset, $token.Extent.EndOffset, $token.Extent.Text)
            }
            if ($token -is [System.Management.Automation.Language.StringExpandableToken]) {
                Get-CommentSpans $token.NestedTokens
            }
        }
    }
    $comments = @(Get-CommentSpans $tokens)
    $result = [ordered]@{
        protocol = 1
        version = $PSVersionTable.PSVersion.ToString()
        edition = $PSVersionTable.PSEdition
        sha256 = [Convert]::ToHexString([System.Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
        byteLength = $bytes.Length
        utf16Length = $text.Length
        start = $ast.Extent.StartOffset
        end = $ast.Extent.EndOffset
        errorCount = $errors.Count
        comments = $comments
    }
    [Console]::Out.Write((ConvertTo-Json -InputObject $result -Depth 5 -Compress))
} catch {
    [Console]::Error.Write('Parser failure')
    exit 3
}
`;

/**
 * Keep source, private paths and third-party error text out of the formal audit log.
 */
export class PowerShellError extends Error {}

/**
 * Look up the pinned cache without installing anything. An explicit configuration must be absolute and
 * point to a real file. Falling back on an invalid explicit setting could hide a broken installation.
 */
export function runtimePath(env = process.env, root = resolve(import.meta.dirname, "..")) {
    const explicit = env.VERIQ_POWERSHELL_PATH;
    const available = (path) => statSync(path, { throwIfNoEntry: false })?.isFile();
    if (explicit) {
        if (isAbsolute(explicit) && available(explicit)) return explicit;
        throw new PowerShellError("PowerShell runtime unavailable");
    }
    const binary = process.platform === "win32" ? "pwsh.exe" : "pwsh";
    const target = process.platform + "-" + process.arch;
    const cached = join(root, "work/cache/powershell-parser", VERSION, target, binary);
    if (available(cached)) return cached;
    for (const entry of (env.PATH ?? "").split(delimiter)) {
        if (!entry) continue;
        const candidate = resolve(entry, binary);
        try {
            accessSync(candidate, constants.X_OK);
            if (available(candidate)) return candidate;
        } catch {
            // Inaccessible PATH entries cannot supply an executable to the parser.
        }
    }
    throw new PowerShellError("PowerShell runtime unavailable");
}

/**
 * Confine both files to one private directory. A runner that cannot confirm termination must retain
 * the directory to avoid racing a descendant that might still access the input or output.
 */
function parse(
    runtime,
    source,
    { run = runParser, timeout = TIMEOUT_SECONDS, limit = MAX_OUTPUT_BYTES, tempRoot = tmpdir() },
) {
    const directory = mkdtempSync(resolve(tempRoot, "veriq-powershell-parser-"));
    let cleanupComplete = true;
    try {
        const helper = join(directory, "parse.ps1");
        const path = join(directory, "source.bin");
        writeFileSync(helper, HELPER);
        writeFileSync(path, source);
        return run([runtime, "-NoProfile", "-NonInteractive", "-File", helper, path], directory, timeout, limit);
    } catch (error) {
        if (error instanceof ProcessBudgetError) {
            cleanupComplete = error.cleanupComplete;
            throw new PowerShellError(error.message);
        }
        throw error;
    } finally {
        if (cleanupComplete) rmSync(directory, { recursive: true, force: true });
    }
}

/**
 * The schema permits a single object whose only nested values are arrays. Count the syntactic
 * property separators before JSON.parse can collapse duplicate keys, including escaped aliases.
 * Quoted token spellings can contain arbitrary JSON or escaped delimiters.
 */
function decode(raw, fieldCount) {
    try {
        const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
        let count = 0;
        let quoted = false;
        for (let i = 0; i < json.length; i++) {
            if (quoted && json[i] === "\\") i++;
            else if (json[i] === '"') quoted = !quoted;
            else if (!quoted && json[i] === ":") count++;
        }
        if (count !== fieldCount) throw new Error();
        return JSON.parse(json, (_, value, context) => {
            // Reject decimal and exponential forms even when rounding produces an expected integer.
            if (typeof value === "number" && !/^-?\d+$/.test(context.source)) throw new Error();
            return value;
        });
    } catch {
        throw new PowerShellError("Invalid PowerShell parser response");
    }
}

/**
 * Convert disjoint UTF-16 ranges in one forward pass. Any split surrogate would silently change
 * byte offsets if a substring were re-encoded with a replacement character.
 */
function convert(source, text, comments) {
    const spans = [];
    let previous = 0;
    let offset = 0;
    for (const item of comments) {
        if (!Array.isArray(item) || item.length !== 3) throw new PowerShellError("Invalid PowerShell comment span");
        const [start, end, spelling] = item;
        if (
            !Number.isSafeInteger(start) ||
            !Number.isSafeInteger(end) ||
            previous > start ||
            start >= end ||
            end > text.length ||
            typeof spelling !== "string" ||
            !spelling.isWellFormed() ||
            text.slice(start, end) !== spelling ||
            !(spelling.startsWith("#") || (spelling.startsWith("<#") && spelling.endsWith("#>")))
        ) {
            throw new PowerShellError("Invalid PowerShell comment span");
        }
        const first = offset + Buffer.byteLength(text.slice(previous, start));
        offset = first + Buffer.byteLength(spelling);
        spans.push([first, offset, source.subarray(first, offset)]);
        previous = end;
    }
    return spans;
}

/**
 * Reject invalid input before tool lookup. Verify the official runtime, complete AST extent, exact
 * source hash and parse diagnostics before exposing even the first comment.
 */
export function commentSpans(source, options = {}) {
    if (source.length > MAX_SOURCE_BYTES) throw new PowerShellError("PowerShell source budget exceeded");
    if (source.subarray(0, 3).equals(Buffer.from("\ufeff")))
        throw new PowerShellError("Unsupported PowerShell UTF-8 BOM");
    if (source.includes(0)) throw new PowerShellError("Unsupported PowerShell NUL");
    let text;
    try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(source);
    } catch {
        throw new PowerShellError("Invalid UTF-8");
    }
    let raw;
    try {
        raw = parse(runtimePath(options.env), source, options);
    } catch (error) {
        if (error instanceof PowerShellError) throw error;
        throw new PowerShellError("PowerShell parser IO failure");
    }
    if (raw.length > MAX_OUTPUT_BYTES) throw new PowerShellError("PowerShell output budget exceeded");
    const expected = {
        protocol: 1,
        version: VERSION,
        edition: "Core",
        sha256: createHash("sha256").update(source).digest("hex"),
        byteLength: source.length,
        utf16Length: text.length,
        start: 0,
        end: text.length,
        errorCount: 0,
    };
    const reply = decode(raw, Object.keys(expected).length + 1);
    if (
        !reply ||
        !Object.hasOwn(reply, "comments") ||
        !Array.isArray(reply.comments) ||
        !Object.entries(expected).every(([key, value]) => Object.hasOwn(reply, key) && reply[key] === value)
    ) {
        throw new PowerShellError("Invalid PowerShell parser response");
    }
    return convert(source, text, reply.comments);
}
