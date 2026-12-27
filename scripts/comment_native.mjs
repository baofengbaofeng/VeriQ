/**
 * Collect byte offsets without executing Rust macros or Docker instructions.
 * The Rust helper reads one UTF-8 buffer, never an untrusted file path.
 */
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

let lexer;
function rustRanges(source) {
    if (!lexer) {
        const target = resolve(import.meta.dirname, "../target/comment-lexer");
        const manifest = resolve(import.meta.dirname, "../tools/comment-lexer/Cargo.toml");
        execFileSync("cargo", ["build", "--locked", "--target-dir", target, "--manifest-path", manifest], {
            stdio: ["ignore", "ignore", "pipe"],
        });
        lexer = resolve(target, "debug", "veriq-comment-lexer" + (process.platform === "win32" ? ".exe" : ""));
    }
    const result = execFileSync(lexer, [], { input: source, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
    return result.split("\n").filter(Boolean).map((line) => {
        const [start, end] = line.split(" ").map(Number);
        return [start, end, source.subarray(start, end)];
    });
}

// Dockerfile comments start a physical line after optional indentation.
// Ignore files require column one. Heredoc bodies can contain arbitrary
// apparent comments so the supported subset rejects them in their entirety.
export function nativeSpans(source, language) {
    if (language === "rust") return rustRanges(source);
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(source);
    const result = [];
    const docker = language === "dockerfile";
    let position = 0;
    for (const line of text.split("\n")) {
        const content = line.replace(/\r$/, "");
        const hash = docker ? content.search(/[^\t ]/) : 0;
        if (content[hash] === "#") {
            // Parser directives influence the build and count only as code.
            if (!docker || !/^#\s*(?:syntax|escape|check)\s*=/i.test(content.slice(hash))) {
                const end = position + Buffer.byteLength(content);
                result.push([position + hash, end, source.subarray(position + hash, end)]);
            }
        } else if (docker && content.includes("<<")) {
            throw Error("Unsupported Docker heredoc");
        }
        position += Buffer.byteLength(line) + 1;
    }
    return result;
}
