import { Spinner } from "../Spinner";
import * as Dialog from "@radix-ui/react-dialog";
import { fileSize } from "../../lib/attachment-size";
import { AttachmentPreview } from "@veriq/ui";
import { Download, Eye, Maximize2, Minimize2 } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { IconButton, Button } from "../Button";
import { tx, useAppLocale } from "../../i18n/locale";
import { binaryRequest } from "../../transport/api";
import { attachmentFileBytes } from "@veriq/contracts";

const Viewer = lazy(() => import("./Viewer"));
type Source =
    | { path: string; size?: number }
    | { file: File }
    | { load: (signal: AbortSignal) => Promise<Blob>; save?: (trigger: HTMLButtonElement) => void };
type Props = Source & { name: string; signal?: AbortSignal; label?: string };
export function LibraryPreview({
    workspace,
    version,
    name,
    signal,
}: {
    workspace: string;
    version: string;
    name: string;
    signal?: AbortSignal;
}) {
    return (
        <PreviewButton
            name={name}
            path={"/workspaces/" + workspace + "/attachment-library/" + version + "/content"}
            signal={signal}
        />
    );
}
async function read(source: Props, signal: AbortSignal) {
    if ("file" in source) return source.file;
    if ("load" in source) return source.load(signal);
    const response = await binaryRequest(source.path.replace(/^\/api\/v1\//, "/"), signal);
    if (!response.ok || Number(response.headers.get("content-length")) > attachmentFileBytes) throw Error();
    const blob = await response.blob();
    if (source.size !== undefined && blob.size !== source.size) throw Error();
    const digest = response.headers.get("content-digest");
    if (digest) {
        const bytes = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
        if (digest !== "sha-256=:" + btoa(String.fromCharCode(...new Uint8Array(bytes))) + ":") throw Error();
    }
    return blob;
}
function Preview({ source, close }: { source: Props; close: () => void }) {
    const zh = useAppLocale().language === "zh";
    const [mediaSize, setMediaSize] = useState<{ width: number; height: number }>();
    const [full, setFull] = useState(false);
    const [retry, setRetry] = useState(0);
    const [file, setFile] = useState<File>();
    const [error, setError] = useState(false);
    const { name, signal } = source;
    // biome-ignore lint/correctness/useExhaustiveDependencies: Retry needs a fresh cancellation scope.
    useEffect(() => {
        const controller = new AbortController();
        const active = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
        if (active.aborted) {
            close();
            return;
        }
        signal?.addEventListener("abort", close, { once: true });
        setError(false);
        setFile(undefined);
        void read(source, active)
            .then((blob) => {
                if (!active.aborted) setFile(new File([blob], name, { type: blob.type }));
            })
            .catch(() => {
                if (!active.aborted) setError(true);
            });
        return () => {
            controller.abort();
            signal?.removeEventListener("abort", close);
        };
    }, [source, retry, signal, name, close]);
    const resize = full ? (zh ? "还原" : "Restore") : zh ? "最大化" : "Maximize";
    const loading = <Spinner className="vq-preview-center" label={tx("Loading…")} />;
    function download(trigger: HTMLButtonElement) {
        if ("save" in source && source.save) return source.save(trigger);
        const link = document.createElement("a");
        link.download = name;
        if ("path" in source) link.href = source.path.startsWith("/api/v1/") ? source.path : "/api/v1" + source.path;
        else if (file) {
            const url = URL.createObjectURL(new Blob([file], { type: "application/octet-stream" }));
            link.href = url;
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        } else return;
        document.body.append(link);
        link.click();
        link.remove();
    }
    return (
        <AttachmentPreview
            name={name}
            size={file && fileSize(file.size)}
            mediaSize={mediaSize}
            description={tx("Attachment preview")}
            full={full}
            closeLabel={tx("Close")}
            onDismiss={close}
            actions={
                <>
                    <IconButton
                        disabled={!file && !("path" in source)}
                        aria-label={tx("Download")}
                        tooltip={tx("Download")}
                        onClick={(e) => download(e.currentTarget)}
                    >
                        <Download size={16} />
                    </IconButton>
                    <IconButton aria-label={resize} tooltip={resize} onClick={() => setFull(!full)}>
                        {full ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
                    </IconButton>
                </>
            }
        >
            {error ? (
                <div className="vq-preview-center" role="alert">
                    {zh ? "无法读取附件，请检查权限或重试" : "Cannot read attachment. Check access or retry."}
                    <Button onClick={() => setRetry((v) => v + 1)}>{tx("Retry")}</Button>
                </div>
            ) : file ? (
                <Suspense fallback={loading}>
                    <Viewer file={file} zh={zh} close={close} onMediaSize={setMediaSize} />
                </Suspense>
            ) : (
                loading
            )}
        </AttachmentPreview>
    );
}
export function PreviewButton(props: Props) {
    const [source, setSource] = useState<Props>();
    const label = props.label ?? tx("Attachment preview");
    const close = useCallback(() => setSource(undefined), []);
    return (
        <Dialog.Root open={!!source} onOpenChange={(open) => (open ? setSource(props) : close())}>
            <Dialog.Trigger asChild>
                <IconButton aria-label={label} tooltip={label}>
                    <Eye size={16} />
                </IconButton>
            </Dialog.Trigger>
            {source && <Preview source={source} close={close} />}
        </Dialog.Root>
    );
}
