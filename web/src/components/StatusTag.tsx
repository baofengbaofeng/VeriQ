import type { HTMLAttributes } from "react";
import "./status-tag.css";

export type StatusTone = "neutral" | "accent" | "success" | "warning" | "danger";

/**
 * The feature supplies the status label and its tone. The tag owns their visual treatment.
 */
export function StatusTag({
    tone = "neutral",
    className,
    ...props
}: HTMLAttributes<HTMLSpanElement> & { tone?: StatusTone }) {
    return <span {...props} className={className ? `vq-state ${className}` : "vq-state"} data-tone={tone} />;
}
