import { Popover } from "@base-ui/react/popover";
import { useState, type PointerEvent, type ReactNode } from "react";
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
    // Only track the pointer over the trigger. The panel stays still while the user reads or scrolls it.
    const [anchor, setAnchor] = useState<Popover.Positioner.Props["anchor"]>();
    function trackPointer(event: PointerEvent<HTMLButtonElement>) {
        if (event.pointerType === "touch") {
            setAnchor(undefined);
            return;
        }
        const point = new DOMRect(event.clientX, event.clientY, 0, 0);
        setAnchor({ contextElement: event.currentTarget, getBoundingClientRect: () => point });
    }

    return (
        <Popover.Root>
            <Popover.Trigger
                type="button"
                disabled={disabled}
                className={className}
                onPointerEnter={trackPointer}
                onPointerMove={trackPointer}
                onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") setAnchor(undefined);
                }}
                openOnHover
                delay={180}
                closeDelay={180}
            >
                {trigger}
            </Popover.Trigger>
            <Popover.Portal>
                <Popover.Positioner
                    className="vq-popover-position"
                    anchor={anchor}
                    positionMethod="fixed"
                    side="top"
                    sideOffset={8}
                    arrowPadding={8}
                    collisionPadding={12}
                    collisionAvoidance={{ side: "flip", align: "shift", fallbackAxisSide: "none" }}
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
