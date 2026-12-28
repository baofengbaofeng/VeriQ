import type { CSSProperties } from "react";
import { Tooltip } from "./Tooltip";

/**
 * The first displayed character can span multiple code points, as in accented names and joined emoji.
 * Segment the original spelling so the initial retains its combining marks.
 * Share one segmenter across directory rows.
 */
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * Avatar public props: name renders its first character, and size controls the circle diameter in pixels, defaulting to
 * 32. An empty name falls back to a question mark. Callers with their own tooltip can suppress the avatar hint.
 */
export function Avatar({ name, size = 32, showTitle = true }: { name: string; size?: number; showTitle?: boolean }) {
    const displayName = name.trim();
    const initial = graphemes.segment(displayName).containing(0)?.segment ?? "?";
    const style: CSSProperties = {
        width: size,
        height: size,
    };
    const avatar = (
        <span className="vq-avatar" style={style} aria-hidden="true">
            {initial}
        </span>
    );
    return showTitle && displayName ? <Tooltip content={displayName}>{avatar}</Tooltip> : avatar;
}
