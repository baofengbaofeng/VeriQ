import { Popover } from "@base-ui/react/popover";
import type { ReactNode } from "react";
import "./top-popover.css";

/** The portal keeps the full text outside clipped table cells. Keyboard users can open it with Enter or Space. */
export function TopPopover({
    trigger,
    title,
    children,
    disabled,
    className,
}: {
    trigger: ReactNode;
    title: string;
    children: ReactNode;
    disabled?: boolean;
    className?: string;
}) {
    return (
        <Popover.Root>
            <Popover.Trigger
                type="button"
                disabled={disabled}
                className={className}
                openOnHover
                delay={180}
                closeDelay={180}
            >
                {trigger}
            </Popover.Trigger>
            <Popover.Portal>
                <Popover.Positioner
                    className="vq-popover-position"
                    side="top"
                    sideOffset={8}
                    arrowPadding={8}
                    collisionPadding={12}
                    collisionAvoidance={{ side: "none", align: "shift" }}
                >
                    <Popover.Popup className="vq-top-popover">
                        <Popover.Arrow className="vq-popover-arrow" />
                        <div className="vq-popover-header">
                            <Popover.Title>{title}</Popover.Title>
                        </div>
                        {/* biome-ignore lint/a11y/noNoninteractiveTabindex: focus allows keyboard scrolling of long messages. */}
                        <div className="vq-popover-scroll" tabIndex={0}>
                            {children}
                        </div>
                    </Popover.Popup>
                </Popover.Positioner>
            </Popover.Portal>
        </Popover.Root>
    );
}
