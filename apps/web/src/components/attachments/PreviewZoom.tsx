import { Maximize, ZoomIn, ZoomOut } from "lucide-react";
import { IconButton } from "../Button";

export function PreviewZoom({
    zh,
    scale,
    min,
    max,
    zoomOut,
    zoomIn,
    reset,
}: {
    zh: boolean;
    scale: number;
    min: number;
    max: number;
    zoomOut: () => void;
    zoomIn: () => void;
    reset: () => void;
}) {
    const out = zh ? "缩小" : "Zoom out";
    const more = zh ? "放大" : "Zoom in";
    const fit = zh ? "适应窗口" : "Fit to view";
    return (
        <>
            <IconButton aria-label={out} tooltip={out} disabled={scale <= min} onClick={zoomOut}>
                <ZoomOut size={16} />
            </IconButton>
            <span className="vq-preview-scale">{Math.round(scale * 100)}%</span>
            <IconButton aria-label={more} tooltip={more} disabled={scale >= max} onClick={zoomIn}>
                <ZoomIn size={16} />
            </IconButton>
            <IconButton aria-label={fit} tooltip={fit} onClick={reset}>
                <Maximize size={16} />
            </IconButton>
        </>
    );
}
