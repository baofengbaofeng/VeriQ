import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { tx } from "../../i18n/locale";

function panelSize(panel: HTMLDivElement) {
    const style = getComputedStyle(panel);
    return {
        minimum: Number.parseFloat(style.minBlockSize),
        maximum: Number.parseFloat(style.maxBlockSize),
        current: panel.offsetHeight,
    };
}

export function AgentPanelResizeHandle({
    panel,
    onResize,
}: {
    panel: HTMLDivElement;
    onResize: (height: number) => void;
}) {
    const [size, setSize] = useState(() => panelSize(panel));
    const drag = useRef<{ pointerId: number; startY: number; startHeight: number }>();

    useLayoutEffect(() => {
        const update = () => setSize(panelSize(panel));
        const observer = new ResizeObserver(update);
        observer.observe(panel, { box: "border-box" });
        window.addEventListener("resize", update);
        return () => {
            observer.disconnect();
            window.removeEventListener("resize", update);
        };
    }, [panel]);

    function resize(height: number) {
        onResize(Math.min(size.maximum, Math.max(size.minimum, height)));
    }

    function resizeWithKeyboard(event: KeyboardEvent<HTMLHRElement>) {
        const step = 16;
        switch (event.key) {
            case "ArrowDown":
                resize(size.current + step);
                break;
            case "ArrowUp":
                resize(size.current - step);
                break;
            case "Home":
                resize(size.minimum);
                break;
            case "End":
                resize(size.maximum);
                break;
            default:
                return;
        }
        event.preventDefault();
    }

    return (
        <hr
            className="vq-agent-panel-resize"
            tabIndex={0}
            aria-label={tx("Resize Agent window")}
            aria-controls={panel.id}
            aria-orientation="horizontal"
            aria-valuemin={size.minimum}
            aria-valuemax={size.maximum}
            aria-valuenow={size.current}
            onKeyDown={resizeWithKeyboard}
            onPointerDown={(event) => {
                if (!event.isPrimary || event.button !== 0) return;
                event.preventDefault();
                event.currentTarget.setPointerCapture(event.pointerId);
                drag.current = {
                    pointerId: event.pointerId,
                    startY: event.clientY,
                    startHeight: panel.offsetHeight,
                };
            }}
            onPointerMove={(event) => {
                const current = drag.current;
                if (current?.pointerId === event.pointerId) {
                    resize(current.startHeight + event.clientY - current.startY);
                }
            }}
            onLostPointerCapture={() => {
                drag.current = undefined;
            }}
        />
    );
}
