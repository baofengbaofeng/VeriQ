import * as React from "react";
import * as Popper from "@radix-ui/react-popper";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";

const useTooltipScope = TooltipPrimitive.createTooltipScope();
const usePopperScope = Popper.createPopperScope();

/**
 * The trigger owns focus and accessibility. The positioning anchor follows the pointer during hover.
 */
export function Tooltip({
    content,
    children,
    open,
    onOpenChange,
    side = "top",
    focusable,
    disableHoverableContent,
    className,
}: {
    content: React.ReactNode;
    children: React.ReactNode;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    side?: "top" | "right" | "bottom" | "left";
    /**
     * Include a plain text trigger in the keyboard focus order.
     */
    focusable?: boolean;
    disableHoverableContent?: boolean;
    className?: string;
}) {
    const scope = useTooltipScope(undefined);
    const popperScope = usePopperScope(scope.__scopeTooltip);
    const trigger = React.useRef<HTMLButtonElement>(null);
    const pointer = React.useRef<DOMRect | null>(null);
    // Register before the portal opens so its first placement uses the pointer.
    const anchor = React.useRef({
        get contextElement() {
            return trigger.current ?? undefined;
        },
        getBoundingClientRect: () => pointer.current ?? trigger.current?.getBoundingClientRect() ?? new DOMRect(),
    });

    return (
        <TooltipPrimitive.Provider {...scope} delayDuration={300}>
            <TooltipPrimitive.Root
                {...scope}
                open={open}
                onOpenChange={onOpenChange}
                disableHoverableContent={disableHoverableContent}
            >
                <TooltipPrimitive.Trigger
                    {...scope}
                    asChild
                    {...(focusable ? { tabIndex: 0 } : {})}
                    ref={trigger}
                    onPointerMove={(event) => {
                        if (event.pointerType !== "touch")
                            pointer.current = new DOMRect(event.clientX, event.clientY, 0, 0);
                    }}
                    onFocus={() => {
                        pointer.current = null;
                    }}
                >
                    {children}
                </TooltipPrimitive.Trigger>
                {content != null && (
                    <>
                        <Popper.Anchor {...popperScope} virtualRef={anchor} />
                        <TooltipPrimitive.Portal {...scope}>
                            <TooltipPrimitive.Content
                                {...scope}
                                className={className ? `vq-tooltip ${className}` : "vq-tooltip"}
                                side={side}
                                sideOffset={6}
                                collisionPadding={6}
                                updatePositionStrategy="always"
                            >
                                {content}
                                <TooltipPrimitive.Arrow {...scope} className="vq-tooltip-arrow" width={12} height={6} />
                            </TooltipPrimitive.Content>
                        </TooltipPrimitive.Portal>
                    </>
                )}
            </TooltipPrimitive.Root>
        </TooltipPrimitive.Provider>
    );
}
