import PackageWorker from "./package.worker?worker&inline";
import { attachmentFileBytes } from "@veriq/contracts";

const officeZip = ["docx", "xlsx", "pptx", "odt", "ods", "odp"];
const archives = ["zip", "tar", "gz", "tgz"];
const languages: Record<string, string> = {
    js: "javascript",
    ts: "typescript",
    py: "python",
    yml: "yaml",
    sh: "shell",
    txt: "plaintext",
    log: "plaintext",
};
const source = new Set(
    (
        "txt log json jsonl ndjson xml yaml yml sql js ts jsx tsx py rb java kt rs go c cpp h cs css scss vue " +
        "sh ps1 bash ini toml conf properties diff patch env graphql md markdown html htm svg"
    ).split(" "),
);
export type Content = { file: File } & (
    | { kind: "office"; part?: File }
    | { kind: "audio" | "video" | "image" }
    | { kind: "archive"; files: File[] }
    | { kind: "topics" | "markup" | "source"; text: string; language: string }
);
export function extension(name: string) {
    return name.split(".").pop()?.toLowerCase() ?? "";
}
function unpack(file: File, ext: string, signal: AbortSignal) {
    return new Promise<File[]>((resolve, reject) => {
        signal.throwIfAborted();
        const worker = new PackageWorker();
        const cancel = () => finish();
        const timeout = setTimeout(cancel, 8000);
        function finish(files?: File[]) {
            signal.removeEventListener("abort", cancel);
            worker.terminate();
            clearTimeout(timeout);
            if (files) resolve(files);
            else reject(Error("package"));
        }
        worker.onmessage = (e) => finish(e.data.files);
        worker.onerror = cancel;
        signal.addEventListener("abort", cancel, { once: true });
        worker.postMessage({ file, ext });
    });
}
export async function prepare(file: File, signal: AbortSignal, nested = false): Promise<Content> {
    if (file.size > attachmentFileBytes) throw Error("limit");
    const ext = extension(file.name);
    const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    const starts = (...magic: number[]) => magic.every((v, i) => head[i] === v);
    const ascii = String.fromCharCode(...head);
    if (archives.includes(ext) || ext === "xmind" || officeZip.includes(ext)) {
        if (nested && archives.includes(ext)) throw Error("nested");
        const files = await unpack(file, ext, signal);
        if (officeZip.includes(ext)) return { kind: "office", file, part: files[0] };
        if (!files.length) throw Error("empty");
        if (ext === "xmind")
            return { kind: "topics", file, text: await files[0].text(), language: extension(files[0].name) };
        return { kind: "archive", file, files };
    }
    if (
        (ext === "pdf" && ascii.startsWith("%PDF-")) ||
        (ext === "rtf" && ascii.startsWith("{\\rtf")) ||
        (["doc", "xls", "ppt"].includes(ext) && starts(208, 207, 17, 224, 161, 177, 26, 225))
    )
        return { kind: "office", file };
    if (
        /^(png|gif|webp|jpe?g|bmp|avif|ico)$/.test(ext) &&
        (starts(137, 80, 78, 71) ||
            starts(255, 216, 255) ||
            ascii.startsWith("GIF8") ||
            ascii.startsWith("BM") ||
            ascii.includes("WEBP") ||
            ascii.includes("ftypavif") ||
            starts(0, 0, 1, 0))
    )
        return { kind: "image", file };
    if (
        /^(mp4|webm|mov|m4v|mp3|wav|ogg|m4a|flac|aac|oga|opus)$/.test(ext) &&
        (ascii.includes("ftyp") || /^(RIFF|OggS|ID3|fLaC)/.test(ascii) || starts(26, 69, 223, 163) || starts(255))
    )
        return { kind: /^(mp4|webm|mov|m4v)$/.test(ext) ? "video" : "audio", file };
    if (!source.has(ext) && !["csv", "tsv"].includes(ext)) throw Error("unsupported");
    const markup = ["md", "markdown", "html", "htm"].includes(ext);
    if (file.size > (markup ? 512 * 1024 : 2 * 1024 * 1024)) throw Error("limit");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
    if (text.includes("\0")) throw Error("binary");
    if (["csv", "tsv"].includes(ext)) return { kind: "office", file };
    return { kind: markup ? "markup" : "source", file, text, language: languages[ext] ?? ext };
}
