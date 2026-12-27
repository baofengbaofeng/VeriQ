import { forwardRef, type HTMLAttributes } from "react";
import "./status-tag.css";

export type StatusTone = "neutral" | "accent" | "success" | "warning" | "danger";

/**
 * The feature supplies the status label and its tone. The tag owns their visual treatment.
 */
export const StatusTag = forwardRef<HTMLSpanElement, HTMLAttributes<HTMLSpanElement> & { tone?: StatusTone }>(
    function StatusTag({ tone = "neutral", className, ...props }, ref) {
        return (
            <span {...props} ref={ref} className={className ? `vq-state ${className}` : "vq-state"} data-tone={tone} />
        );
    },
);
