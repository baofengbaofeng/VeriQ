import { Tooltip } from "./Tooltip";
/**
 * The avatar component generates a circular placeholder avatar from the first character of the name: the current
 * account data has no avatar field, so the first character of displayName serves as the visual identifier. Consistent
 * size, text color, and background are provided by global styles, and the caller passes only the name to display and
 * an optional size.
 */

import type { CSSProperties } from "react";

/**
 * Avatar public props: name renders its first character, and size controls the circle diameter in pixels, defaulting to
 * 32. An empty name falls back to a question mark. Callers with their own tooltip can suppress the avatar hint.
 */
export function Avatar({ name, size = 32, showTitle = true }: { name: string; size?: number; showTitle?: boolean }) {
    const initial = name.trim().charAt(0) || "?";
    const style: CSSProperties = {
        width: size,
        height: size,
    };
    return (
        <Tooltip content={showTitle ? name : undefined}>
            <span className="vq-avatar" style={style} aria-hidden="true">
                {initial}
            </span>
        </Tooltip>
    );
}
