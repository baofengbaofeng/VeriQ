import { closestCenter, DndContext, PointerSensor, useDraggable, useDroppable, useSensor } from "@dnd-kit/core";
import { ArcherContainer, ArcherElement } from "react-archer";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { IconButton } from "../../components/Button";
import { tx } from "../../i18n/locale";
import icons from "../../styles/admin-icons.svg?no-inline";
import "./suites/suite-cases.css";
const cardMinWidth = 198;
const columnGap = 28;
const wireEnd = { arrow: { arrowLength: 3, arrowThickness: 3 } };

export type FlowCardPosition = { id: string; nextId?: string; wraps: boolean; index: number };
export function OrderedResourceFlow({
    ids,
    label,
    onMove,
    children,
    vertical = false,
}: {
    ids: string[];
    label: string;
    onMove: (from: number, to: number) => void;
    children: (card: FlowCardPosition) => ReactNode;
    vertical?: boolean;
}) {
    const area = useRef<HTMLDivElement>(null);
    const [measuredColumns, setColumns] = useState(1);
    const columns = vertical ? 1 : measuredColumns;
    const sensor = useSensor(PointerSensor, { activationConstraint: { distance: 8 } });
    useLayoutEffect(() => {
        const el = area.current;
        if (!el || vertical) return;
        const measure = () =>
            setColumns(Math.max(1, Math.min(4, Math.floor((el.clientWidth + columnGap) / (cardMinWidth + columnGap)))));
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(el);
        return () => observer.disconnect();
    }, [vertical]);
    return (
        <div ref={area}>
            <DndContext
                sensors={[sensor]}
                collisionDetection={closestCenter}
                onDragEnd={({ active, over }) => {
                    if (over) onMove(ids.indexOf(String(active.id)), ids.indexOf(String(over.id)));
                }}
            >
                <ArcherContainer
                    className="vq-suite-wiring"
                    lineStyle="angle"
                    offset={5}
                    strokeWidth={1.2}
                    strokeColor="var(--vq-suite-wire)"
                    endShape={wireEnd}
                >
                    <ol
                        className="vq-suite-flow"
                        aria-label={label}
                        style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, columnGap }}
                    >
                        {ids.map((id, index) =>
                            children({ id, index, nextId: ids[index + 1], wraps: (index + 1) % columns === 0 }),
                        )}
                    </ol>
                </ArcherContainer>
            </DndContext>
        </div>
    );
}
export function ResourceFlowCard({
    id,
    nextId,
    wraps,
    index,
    readOnly,
    unavailable,
    instructions,
    edit,
    remove,
    move,
    dragLabel,
    editLabel,
    removeLabel,
    children,
}: FlowCardPosition & {
    readOnly: boolean;
    unavailable: boolean;
    instructions: string;
    edit: () => void;
    remove: () => void;
    move: (to: number) => void;
    dragLabel: string;
    editLabel: string;
    removeLabel: string;
    children: ReactNode;
}) {
    const drag = useDraggable({ id, disabled: unavailable });
    const drop = useDroppable({ id, disabled: unavailable });
    const position = index + 1;
    const relations = nextId
        ? [
              {
                  targetId: nextId,
                  sourceAnchor: wraps ? "bottom" : "right",
                  targetAnchor: wraps ? "top" : "left",
                  className: "vq-suite-wire",
              } as const,
          ]
        : undefined;
    const header = (
        <div className="vq-suite-node-heading">
            <span className="vq-suite-flow-position" aria-hidden="true">
                {position}
            </span>
            {!readOnly && (
                <div className="vq-suite-node-actions">
                    <IconButton
                        ref={drag.setActivatorNodeRef}
                        {...drag.listeners}
                        tone="ghost"
                        className="vq-suite-drag"
                        aria-label={dragLabel}
                        aria-describedby={instructions}
                        aria-keyshortcuts="ArrowUp ArrowDown"
                        tooltip={tx("拖动排序 / Drag to reorder")}
                        disabled={unavailable}
                        onKeyDown={(event) => {
                            if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                            event.preventDefault();
                            move(index + (event.key === "ArrowUp" ? -1 : 1));
                        }}
                    >
                        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
                            <circle cx="6" cy="4" r="1" />
                            <circle cx="10" cy="4" r="1" />
                            <circle cx="6" cy="8" r="1" />
                            <circle cx="10" cy="8" r="1" />
                            <circle cx="6" cy="12" r="1" />
                            <circle cx="10" cy="12" r="1" />
                        </svg>
                    </IconButton>
                    <IconButton
                        tone="ghost"
                        aria-label={editLabel}
                        tooltip={editLabel}
                        disabled={unavailable}
                        onClick={edit}
                    >
                        <svg aria-hidden="true" width="16" height="16">
                            <use href={`${icons}#edit`} />
                        </svg>
                    </IconButton>
                    <IconButton
                        tone="ghost"
                        className="vq-suite-remove"
                        aria-label={removeLabel}
                        tooltip={removeLabel}
                        disabled={unavailable}
                        onClick={remove}
                    >
                        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none">
                            <path
                                d="M4 7h16M9 7V4h6v3m-9 0 1 13h10l1-13M10 11v5m4-5v5"
                                stroke="currentColor"
                                strokeWidth="1.6"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                            />
                        </svg>
                    </IconButton>
                </div>
            )}
        </div>
    );
    return (
        <li
            ref={drop.setNodeRef}
            className="vq-suite-flow-item"
            data-dragging={drag.isDragging || undefined}
            data-drop={drop.isOver && !drag.isDragging ? true : undefined}
        >
            {/* Measure the grid slot so the outgoing edge stays in the gutter until the drop commits. */}
            <ArcherElement id={id} relations={relations}>
                <div className="vq-suite-flow-anchor">
                    <div
                        ref={drag.setNodeRef}
                        className="vq-suite-node"
                        style={
                            drag.transform
                                ? { transform: `translate(${drag.transform.x}px, ${drag.transform.y}px)` }
                                : undefined
                        }
                    >
                        {header}
                        {children}
                    </div>
                </div>
            </ArcherElement>
        </li>
    );
}
