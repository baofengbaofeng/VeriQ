import { useState } from "react";
import {
    DndContext,
    KeyboardSensor,
    useSensor,
    useSensors,
    useDraggable,
    useDroppable,
    type DragEndEvent,
} from "@dnd-kit/core";

/**
 * Order item identifiers must come from stable business ids; the UI order is saved by the parent application and read
 * back from the server. The same record may change position, but data-record-key and the drag id must not change with
 * the visual index.
 */
export interface OrderItem {
    id: string;
    title: string;
}

function Row({ item, pending }: { item: OrderItem; pending: boolean }) {
    // The drag handle uses a native button to host dnd-kit's keyboard listeners and ref; the drop target uses the same
    // business id, and the record container keeps a stable identity, so keyboard Space, the arrow keys, and Escape
    // perform normal user operations. The drag transform changes only the visual position, and the final order is
    // submitted to the parent application for persistence by onDragEnd. No order writes are issued while pending;
    // failures are left to the parent component to display and restore the original server order.
    // No test-only ordering interface is provided; the DSL can act on the normal drag button through press.
    const drag = useDraggable({ id: item.id, disabled: pending });
    const drop = useDroppable({ id: item.id });
    return (
        <li ref={drop.setNodeRef} veriq-id="order.row" data-record-key={item.id}>
            <button
                type="button"
                ref={drag.setNodeRef}
                {...drag.listeners}
                {...drag.attributes}
                veriq-id="order.handle"
                disabled={pending}
                aria-label={`Move ${item.title}`}
                style={{
                    transform: drag.transform
                        ? `translate(${drag.transform.x}px, ${drag.transform.y}px)`
                        : undefined,
                }}
            >
                {item.title}
            </button>
        </li>
    );
}

/**
 * This component reorders through normal keyboard dragging and calls the real persistence callback; it does not treat
 * the drag animation as a successful save. The parent application must update items only after the write and the
 * read-only query both complete, and keep the original order and show an error to the user on failure.
 * dnd-kit core is already declared in the repository baseline, so no new sortable dependency is required.
 * The keyboard sensor supports starting and ending with Space/Enter and cancelling with Escape by default.
 * A production page should also provide action labels through the translation system; this example defaults to English.
 */
export function KeyboardOrder({
    items,
    persist,
}: {
    items: OrderItem[];
    persist: (ids: string[]) => Promise<void>;
}) {
    const [pending, setPending] = useState(false);
    const [failed, setFailed] = useState(false);
    const sensors = useSensors(useSensor(KeyboardSensor));
    async function end(event: DragEndEvent) {
        if (!event.over || event.active.id === event.over.id || pending) return;
        const ids = items.map((item) => item.id);
        const from = ids.indexOf(String(event.active.id));
        const to = ids.indexOf(String(event.over.id));
        if (from < 0 || to < 0) return;
        const [id] = ids.splice(from, 1);
        ids.splice(to, 0, id!);
        setPending(true);
        setFailed(false);
        try {
            await persist(ids);
        } catch {
            setFailed(true);
        } finally {
            setPending(false);
        }
    }
    return (
        <>
            {failed && (
                <p role="alert" veriq-id="order.error">
                    Order save failed
                </p>
            )}
            <DndContext sensors={sensors} onDragEnd={end}>
                <ul veriq-id="order.list" aria-busy={pending}>
                    {items.map((item) => (
                        <Row key={item.id} item={item} pending={pending} />
                    ))}
                </ul>
            </DndContext>
        </>
    );
}
