import { AttachmentPreviewAction } from "@veriq/ui";
import { PreviewZoom } from "./PreviewZoom";
import { MindMap, parseMap } from "./MindMap";
import { Spinner } from "../Spinner";
import { useCallback, useEffect, useMemo, useState } from "react";
import { RotateCw } from "lucide-react";
import { Button, IconButton } from "../Button";
import { SourceEditor } from "../SourceEditor";
import { tx } from "../../i18n/locale";
import { OfficePreview } from "./OfficePreview";
import { markupDocument } from "./DocumentFrame";
import { prepare, type Content } from "./formats";

type Props = {
    file: File;
    zh: boolean;
    close: () => void;
    nested?: boolean;
    onMediaSize?: (size: { width: number; height: number }) => void;
};
function Media({
    data,
    zh,
    fail,
    onMediaSize,
}: {
    data: Content;
    zh: boolean;
    fail: () => void;
    onMediaSize?: Props["onMediaSize"];
}) {
    const [src, setSrc] = useState<string>();
    const [scale, zoom] = useState(1);
    const [angle, rotate] = useState(0);
    useEffect(() => {
        const url = URL.createObjectURL(data.file);
        setSrc(url);
        return () => URL.revokeObjectURL(url);
    }, [data.file]);
    if (!src) return null;
    if (data.kind !== "image") {
        const Player = data.kind === "audio" ? "audio" : "video";
        return (
            <div className="vq-preview-center">
                <Player
                    controls
                    preload="metadata"
                    src={src}
                    onError={fail}
                    onLoadedMetadata={({ currentTarget }) => {
                        if (
                            currentTarget instanceof HTMLVideoElement &&
                            currentTarget.videoWidth &&
                            currentTarget.videoHeight
                        )
                            onMediaSize?.({ width: currentTarget.videoWidth, height: currentTarget.videoHeight });
                    }}
                />
            </div>
        );
    }
    return (
        <>
            <AttachmentPreviewAction>
                <PreviewZoom
                    zh={zh}
                    scale={scale}
                    min={0.25}
                    max={4}
                    zoomOut={() => zoom(scale - 0.25)}
                    zoomIn={() => zoom(scale + 0.25)}
                    reset={() => zoom(1)}
                />
                <IconButton
                    aria-label={zh ? "旋转" : "Rotate"}
                    tooltip={zh ? "旋转" : "Rotate"}
                    onClick={() => rotate((angle + 90) % 360)}
                >
                    <RotateCw size={16} />
                </IconButton>
            </AttachmentPreviewAction>
            <div className="vq-preview-image">
                <div style={{ width: scale * 100 + "%", height: scale * 100 + "%" }}>
                    <img
                        onLoad={({ currentTarget }) => {
                            if (currentTarget.naturalWidth && currentTarget.naturalHeight)
                                onMediaSize?.({
                                    width: currentTarget.naturalWidth,
                                    height: currentTarget.naturalHeight,
                                });
                        }}
                        data-sideways={angle % 180 !== 0}
                        alt={data.file.name}
                        src={src}
                        style={{
                            transform: "rotate(" + angle + "deg)",
                        }}
                        onError={fail}
                    />
                </div>
            </div>
        </>
    );
}

function Archive({ files, zh, close }: { files: File[]; zh: boolean; close: () => void }) {
    const [active, select] = useState(files[0]);
    return (
        <div className="vq-preview-archive">
            <nav aria-label={zh ? "压缩包内容" : "Archive contents"}>
                {files.map((file) => (
                    <Button tone="ghost" key={file.name} aria-current={file === active} onClick={() => select(file)}>
                        {file.name}
                    </Button>
                ))}
            </nav>
            <div className="vq-preview-body">
                <Viewer key={active.name} file={active} zh={zh} close={close} nested />
            </div>
        </div>
    );
}
export default function Viewer({ file, zh, close, nested, onMediaSize }: Props) {
    const [data, setData] = useState<Content>();
    const [failed, setFailed] = useState(false);
    const fail = useCallback(() => setFailed(true), []);
    const [retry, setRetry] = useState(0);
    const dark = document.documentElement.dataset.theme === "dark";
    // biome-ignore lint/correctness/useExhaustiveDependencies: Retry repeats the same read with a new cancellation scope.
    useEffect(() => {
        const controller = new AbortController();
        void prepare(file, controller.signal, nested)
            .then((result) => {
                if (!controller.signal.aborted) setData(result);
            })
            .catch(() => {
                if (!controller.signal.aborted) fail();
            });
        return () => controller.abort();
    }, [file, nested, retry, fail]);
    const formatted = useMemo(() => {
        try {
            if (data?.kind === "topics")
                return <MindMap sheets={parseMap(data.text, data.language === "xml")} zh={zh} />;
            if (data?.kind === "markup")
                return (
                    <iframe
                        title={file.name}
                        sandbox=""
                        referrerPolicy="no-referrer"
                        srcDoc={markupDocument(data.text, data.language, dark)}
                    />
                );
        } catch {
            return null;
        }
    }, [data, file, dark, zh]);
    if (failed || formatted === null)
        return (
            <div className="vq-preview-center" role="status">
                {zh
                    ? "文件格式不支持、内容损坏或超出预览限制，请下载查看"
                    : "Unsupported, damaged or oversized file. Download to view."}
                <Button
                    tone="secondary"
                    onClick={() => {
                        setData(undefined);
                        setFailed(false);
                        setRetry((v) => v + 1);
                    }}
                >
                    {tx("Retry")}
                </Button>
            </div>
        );
    if (!data) return <Spinner className="vq-preview-center" label={tx("Loading…")} />;
    if (formatted) return formatted;
    if (data.kind === "office")
        return <OfficePreview key={String(zh) + dark} part={data.part} {...{ file, zh, dark, fail, close }} />;
    if (data.kind === "archive") return <Archive files={data.files} zh={zh} close={close} />;
    if (data.kind === "source")
        return (
            <SourceEditor
                label={file.name}
                language={data.language}
                value={data.text}
                readOnly
                automaticTabNavigation
            />
        );
    return <Media data={data} zh={zh} fail={fail} onMediaSize={onMediaSize} />;
}
