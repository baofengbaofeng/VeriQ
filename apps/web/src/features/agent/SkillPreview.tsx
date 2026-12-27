import { Spinner } from "../../components/Spinner";
import { useLayoutEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { FileCode2, FileImage, FileText, Folder, Table2 } from "lucide-react";
import { Button } from "../../components";
import { SourceEditor } from "../../components/SourceEditor";
import { useAction } from "../../components/ui";
import { request } from "../../transport/api";
import { SkillCsv } from "./SkillCsv";
import { Markdown } from "./conversation/Markdown";

type Entry = { path: string; script: boolean; size: number };
export type Preview = { files: Record<string, string>; manifest: { files: Entry[] } };
type Options = {
    url: string;
    t: (zh: string, en: string) => string;
    onOutput?: (text: string) => void;
    close: () => void;
};

const languages: Record<string, string> = {
    py: "python",
    js: "javascript",
    mjs: "javascript",
    json: "json",
    yaml: "yaml",
    yml: "yaml",
    xml: "xml",
    html: "html",
};
// Keep SVG in an image context. Never insert skill markup into the document.
const images: Record<string, string> = { png: "png", jpg: "jpeg", jpeg: "jpeg", svg: "svg+xml", webp: "webp" };
const extension = (file: Entry) => file.path.split(".").pop()!.toLowerCase();

function FileList({ files, active, select }: { files: Entry[]; active: Entry; select: (file: Entry) => void }) {
    const folders = new Map<string, Entry[]>();
    for (const file of files) {
        const folder = file.path.substring(0, file.path.lastIndexOf("/"));
        if (!folders.has(folder)) folders.set(folder, []);
        folders.get(folder)!.push(file);
    }
    const item = (file: Entry) => {
        const ext = extension(file);
        const Icon = ext === "csv" ? Table2 : images[ext] ? FileImage : languages[ext] ? FileCode2 : FileText;
        return (
            <Button
                key={file.path}
                type="button"
                tone="ghost"
                aria-label={file.path}
                tooltip={file.path}
                aria-current={active.path === file.path ? "true" : undefined}
                onClick={() => select(file)}
            >
                <Icon size={15} aria-hidden="true" />
                <span>{file.path.split("/").pop()}</span>
            </Button>
        );
    };
    return (
        <>
            {folders.get("")?.map(item)}
            {Array.from(
                folders,
                ([folder, entries]) =>
                    folder && (
                        <details key={folder} open>
                            <summary>
                                <Folder size={15} aria-hidden="true" />
                                {folder}
                            </summary>
                            {entries.map(item)}
                        </details>
                    ),
            )}
        </>
    );
}

export function SkillPreview({ data, description, ...options }: Options & { data: Preview; description: string }) {
    const files = data.manifest.files;
    const [file, select] = useState(() => files.find((entry) => entry.path === "SKILL.md") ?? files[0]);
    const multiple = files.length > 1;
    const documentRef = useRef<HTMLElement>(null);
    // biome-ignore lint/correctness/useExhaustiveDependencies: Both content changes can alter the measured height.
    useLayoutEffect(() => {
        const body = documentRef.current;
        const dialog = body?.closest<HTMLElement>(".vq-skill-preview-dialog");
        if (!body || !dialog || multiple) return;

        // The shared 5:3 frame reflows the text as its height changes. Fit the
        // rendered document before paint, keeping the wide preset for long files.
        const overflows = () => body.scrollHeight > body.clientHeight || body.scrollWidth > body.clientWidth;
        if (overflows()) return;
        const setHeight = (height: number) => dialog.style.setProperty("--vq-dialog-height", height + "px");
        let low = 240;
        let high = dialog.offsetHeight;
        while (high - low > 8) {
            const height = Math.floor((low + high) / 2);
            setHeight(height);
            if (overflows()) low = height;
            else high = height;
        }
        setHeight(high);
        return () => {
            dialog.style.removeProperty("--vq-dialog-height");
        };
    }, [multiple, data, description]);
    return (
        <div className="vq-workspace-dialog-body vq-skill-preview">
            {multiple && (
                <nav aria-label={options.t("技能文件", "Skill files")}>
                    <FileList files={files} active={file} select={select} />
                </nav>
            )}
            <section key={file.path} ref={documentRef} aria-label={file.path}>
                {multiple && <strong className="vq-skill-path">{file.path}</strong>}
                {file.path === "SKILL.md" && description && <p className="vq-skill-description">{description}</p>}
                <FilePreview file={file} text={data.files[file.path]} {...options} />
            </section>
        </div>
    );
}

function FilePreview({ file, text, url, t, onOutput, close }: Options & { file: Entry; text?: string }) {
    const ext = extension(file);
    const image = images[ext];
    const [broken, setBroken] = useState(false);
    // The manifest counts bytes, while the inline text preview may end at a character limit.
    const fetchFile =
        !!image || text === undefined || (file.size > text.length && new TextEncoder().encode(text).length < file.size);
    const attachment = useQuery({
        queryKey: ["skill-preview", url, file.path],
        enabled: fetchFile,
        gcTime: 0,
        retry: false,
        refetchOnWindowFocus: false,
        queryFn: async ({ signal }) => {
            const { base64 } = await request<{ base64: string }>(
                url + "?file=" + encodeURIComponent(file.path),
                "GET",
                undefined,
                signal,
            );
            if (image) return "data:image/" + image + ";base64," + base64;
            const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
            return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        },
    });
    if (fetchFile && attachment.isPending) return <Spinner label={t("正在加载文件", "Loading file")} />;
    const content = fetchFile ? attachment.data : text;
    if (broken || content === undefined)
        return (
            <p role="alert">
                {t(
                    "无法预览此文件，请检查文件格式和访问权限",
                    "Cannot preview this file. Check the format and access permissions.",
                )}
            </p>
        );
    if (image) return <img src={content} alt={file.path} onError={() => setBroken(true)} />;
    if (ext === "csv") return <SkillCsv name={file.path} text={content} close={close} />;
    if (ext === "md") return <Markdown>{content}</Markdown>;
    if (!languages[ext]) return <pre>{content}</pre>;
    return (
        <>
            <SourceEditor label={file.path} language={languages[ext]} value={content} readOnly automaticTabNavigation />
            {file.script && onOutput && <Sandbox url={url} t={t} script={file.path} onOutput={onOutput} />}
        </>
    );
}

function Sandbox({ url, t, script, onOutput }: Required<Omit<Options, "close">> & { script: string }) {
    const action = useAction();
    const [output, setOutput] = useState("");
    return (
        <>
            <form
                onSubmit={(event) => {
                    event.preventDefault();
                    const input = new FormData(event.currentTarget).get("input");
                    setOutput("");
                    void action.submit(
                        async () => {
                            const result = await request<{ output: string }>(url + "/execute", "POST", {
                                script,
                                input,
                            });
                            setOutput(result.output);
                        },
                        { waitingFrom: (event.nativeEvent as SubmitEvent).submitter, dismissible: false },
                    );
                }}
            >
                <textarea name="input" rows={3} maxLength={16384} aria-label={t("脚本输入", "Script input")} />
                <Button disabled={action.busy} type="submit">
                    {t("隔离运行", "Run in sandbox")}
                </Button>
            </form>
            {output && (
                <>
                    <pre>{output}</pre>
                    <Button type="button" onClick={() => onOutput(output)}>
                        {t("插入对话草稿", "Insert into draft")}
                    </Button>
                </>
            )}
        </>
    );
}
