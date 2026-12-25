import { Gunzip, unzipSync } from "fflate";

const limit = 100 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });
let remaining = limit;
let count = 0;
const seen = new Set<string>();
function entry(name: string, size: number) {
    remaining -= size;
    if (
        !name ||
        name.length > 512 ||
        /(^[\\/]|^[A-Za-z]:|(?:^|[\\/])\.\.(?:[\\/]|$))/.test(name) ||
        Array.from(name).some((c) => c.charCodeAt(0) < 32) ||
        seen.has(name) ||
        ++count > 2000 ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        remaining < 0
    )
        throw Error();
    seen.add(name);
}
function gunzip(data: Uint8Array) {
    const parts: Uint8Array[] = [];
    let total = 0;
    const reader = new Gunzip((part) => {
        total += part.length;
        if (total > limit) throw Error();
        parts.push(part);
    });
    for (let i = 0; i < data.length; i += 4096) reader.push(data.subarray(i, i + 4096), i + 4096 >= data.length);
    const result = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
        result.set(part, offset);
        offset += part.length;
    }
    return result;
}
function tar(bytes: Uint8Array) {
    const files: File[] = [];
    let offset = 0;
    while (offset + 512 <= bytes.length) {
        const header = bytes.subarray(offset, offset + 512);
        const field = (start: number, n: number) => decoder.decode(header.subarray(start, start + n)).split("\0")[0];
        const name = field(0, 100);
        if (!name) break;
        const prefix = field(345, 155);
        const path = prefix ? prefix + "/" + name : name;
        const size = parseInt(field(124, 12).trim(), 8);
        const sum = header.reduce((acc, v, i) => acc + (i >= 148 && i < 156 ? 32 : v), 0);
        if (sum !== parseInt(field(148, 8).trim(), 8)) throw Error();
        entry(path, size);
        offset += 512;
        if (offset + size > bytes.length) throw Error();
        if (!header[156] || header[156] === 48) files.push(new File([bytes.slice(offset, offset + size)], path));
        offset += Math.ceil(size / 512) * 512;
    }
    return files;
}
function unpack(data: Uint8Array, name: string, ext: string) {
    if (ext === "tar") return tar(data);
    if (ext === "gz" || ext === "tgz") {
        const bytes = gunzip(data);
        return ext === "tgz" || /\.tar\.gz$/i.test(name) ? tar(bytes) : [new File([bytes], name.slice(0, -3))];
    }
    const files = unzipSync(data, {
        filter(item) {
            entry(item.name, item.compression === 0 ? item.size : item.originalSize);
            if (item.name === "__proto__" || /vbaProject\.bin$|^EncryptedPackage$/i.test(item.name)) throw Error();
            return !item.name.endsWith("/");
        },
    });
    if (ext === "xmind") {
        for (const key of ["content.json", "content.xml"])
            if (files[key] && files[key].length <= 2_000_000) return [new File([files[key].slice()], key)];
        throw Error();
    }
    if (ext !== "zip") {
        const main: Record<string, string> = {
            docx: "word/document.xml",
            xlsx: "xl/workbook.xml",
            pptx: "ppt/presentation.xml",
        };
        const part = files[main[ext] ?? "content.xml"];
        if (!part) throw Error();
        if ((ext === "docx" || ext === "xlsx") && part.length <= 8 * 1024 * 1024)
            return [new File([part.slice()], main[ext])];
        return [];
    }
    return Object.entries(files).map(([path, bytes]) => new File([bytes.slice()], path));
}

self.onmessage = async ({ data: { file, ext } }: MessageEvent<{ file: File; ext: string }>) => {
    try {
        const files = unpack(new Uint8Array(await file.arrayBuffer()), file.name, ext);
        self.postMessage({ files });
    } catch {
        self.postMessage({ error: true });
    }
};
