import { Popover } from "@base-ui/react/popover";
import { useRef, useState, type PointerEvent, type ReactNode } from "react";
import "./top-popover.css";

/**
 * The portal keeps the full text outside clipped table cells. Keyboard users can open it with Enter or Space.
 */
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
    const panel = useRef<HTMLElement>(null);
    function trackPointer(event: PointerEvent<HTMLButtonElement>) {
        if (event.pointerType === "touch") {
            setAnchor(undefined);
            return;
        }
        const point = new DOMRect(event.clientX, event.clientY, 0, 0);
        setAnchor({ contextElement: event.currentTarget, getBoundingClientRect: () => point });
    }

    return (
        <Popover.Root
            onOpenChange={(open, event) => {
                // A retry can shrink the panel away from the pointer. Keep the focused result readable.
                if (!open && event.reason === "trigger-hover" && panel.current?.matches(":focus-within"))
                    event.cancel();
            }}
        >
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
                        <section
                            ref={panel}
                            className="vq-popover-scroll"
                            aria-label={title}
                            // biome-ignore lint/a11y/noNoninteractiveTabindex: Enable Page Up and Page Down.
                            tabIndex={0}
                            onClickCapture={(event) => {
                                if (event.target instanceof Element && event.target.closest("button"))
                                    event.currentTarget.focus({ preventScroll: true });
                            }}
                        >
                            {children}
                        </section>
                    </Popover.Popup>
                </Popover.Positioner>
            </Popover.Portal>
        </Popover.Root>
    );
}
