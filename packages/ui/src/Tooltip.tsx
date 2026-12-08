/**
 * The tooltip builds on Radix Tooltip to provide accessible hover/focus explanations: the trigger keeps the real child
 * element, and the bubble is rendered through a Portal to avoid being clipped by a container. It is used for the "?"
 * icon of long-copy operation hints; short hints are shown inline directly and do not go through this component.
 */

import type { ReactNode } from "react";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";

/**
 * Tooltip public props: content is the hint body, children is the trigger, and side controls the direction in which the
 * bubble appears relative to the trigger, defaulting to the top. delayDuration keeps its default to avoid frequent
 * popups on accidental touches.
 */
export function Tooltip({
    content,
    children,
    side = "top",
    disableHoverableContent,
    className,
}: {
    content: ReactNode;
    children: ReactNode;
    side?: "top" | "right" | "bottom" | "left";
    disableHoverableContent?: boolean;
    className?: string;
}) {
    return (
        <TooltipPrimitive.Provider>
            <TooltipPrimitive.Root disableHoverableContent={disableHoverableContent}>
                <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
                {content != null && (
                    <TooltipPrimitive.Portal>
                        <TooltipPrimitive.Content
                            className={className ? `vq-tooltip ${className}` : "vq-tooltip"}
                            side={side}
                            sideOffset={6}
                        >
                            {content}
                            <TooltipPrimitive.Arrow className="vq-tooltip-arrow" width={12} height={6} />
                        </TooltipPrimitive.Content>
                    </TooltipPrimitive.Portal>
                )}
            </TooltipPrimitive.Root>
        </TooltipPrimitive.Provider>
    );
}
