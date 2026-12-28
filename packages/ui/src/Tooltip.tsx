import * as React from "react";
import { createPortal } from "react-dom";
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
    const [settling, setSettling] = React.useState(false);
    React.useLayoutEffect(() => {
        if (!settling) return;
        // Let the browser scroll the newly focused cell into view before Radix listens for dismissal.
        const frame = requestAnimationFrame(() => setSettling(false));
        return () => cancelAnimationFrame(frame);
    }, [settling]);
    // Register before the portal opens so its first placement uses the pointer.
    const anchor = React.useRef({
        get contextElement() {
            return trigger.current ?? undefined;
        },
        getBoundingClientRect: () => pointer.current ?? trigger.current?.getBoundingClientRect() ?? new DOMRect(),
    });

    // An empty table value has neither a description nor an action for a keyboard user.
    if (focusable && (content == null || (typeof content === "string" && !content.trim()))) return <>{children}</>;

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
                    {...(focusable ? { tabIndex: 0, "data-vq-focusable-hint": "" } : {})}
                    ref={trigger}
                    onPointerMove={(event) => {
                        if (event.pointerType !== "touch")
                            pointer.current = new DOMRect(event.clientX, event.clientY, 0, 0);
                    }}
                    onFocus={() => {
                        pointer.current = null;
                        if (focusable) setSettling(true);
                    }}
                >
                    {children}
                </TooltipPrimitive.Trigger>
                {content != null && !settling && (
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

/**
 * Menu options and selection tags keep their parent's dismissal layer registered. Mounting another Radix
 * dismissal layer here can lose a second Escape while the menu restores its document listener.
 */
export function ChoiceTooltip({
    content,
    children,
    focusable,
    className,
}: {
    content: React.ReactNode;
    children: React.ReactNode;
    focusable?: boolean;
    className?: string;
}) {
    const id = React.useId();
    const item = React.useRef<HTMLDivElement>(null);
    const [visible, setVisible] = React.useState(false);
    React.useLayoutEffect(() => {
        const view = item.current?.ownerDocument.defaultView;
        if (!visible || !view) return;
        function dismiss(event: KeyboardEvent) {
            if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            setVisible(false);
        }
        view.addEventListener("keydown", dismiss, true);
        return () => view.removeEventListener("keydown", dismiss, true);
    }, [visible]);

    return (
        <Popper.Root>
            <Popper.Anchor
                asChild
                ref={item}
                aria-describedby={visible ? id : undefined}
                {...(focusable ? { tabIndex: 0, "data-vq-focusable-hint": "" } : {})}
                onFocus={() => setVisible(true)}
                onBlur={() => setVisible(false)}
                onPointerEnter={(event) => {
                    if (event.pointerType !== "touch") setVisible(true);
                }}
                onPointerLeave={() => setVisible(false)}
                onPointerDown={() => setVisible(false)}
            >
                {children}
            </Popper.Anchor>
            {visible &&
                item.current &&
                createPortal(
                    <Popper.Content
                        id={id}
                        role="tooltip"
                        className={className ? `vq-tooltip ${className}` : "vq-tooltip"}
                        data-state="instant-open"
                        side="top"
                        sideOffset={6}
                        collisionPadding={6}
                        updatePositionStrategy="always"
                    >
                        {content}
                        <Popper.Arrow className="vq-tooltip-arrow" width={12} height={6} />
                    </Popper.Content>,
                    item.current.ownerDocument.body,
                )}
        </Popper.Root>
    );
}
