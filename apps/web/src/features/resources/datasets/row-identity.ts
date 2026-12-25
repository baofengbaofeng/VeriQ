/**
 * Raw JSON arrays and string arrays have no domain identifiers, so the editor assigns a private marker to each row at
 * mount and maintains them through explicit add/remove operations; these markers enter only React keys or private
 * temporary queries, never the persisted resource document.
 */
import { useRef, useState } from "react";

/**
 * This hook accepts only the row count at first mount and must not infer replacements from later lengths or text; on
 * import, reset, and array-kind switches, the caller must remount the owning editor so the new document gets a full
 * new row lifecycle.
 */
export function usePrimitiveRows(initialLength: number) {
    // Duplicate values, empty strings, and ongoing input do not participate in identity decisions, so editing text
    // does not replace input nodes; the initializer runs only when the array editor is created, not on every map, and
    // must not generate random keys.
    // Markers only need to be unique within the current array and its private query; a monotonic sequence does not
    // reuse deleted markers and needs no per-row UUID.
    const [keys, setKeys] = useState(() => Array.from({ length: initialLength }, (_, index) => String(index)));
    const nextKey = useRef(initialLength);
    const insert = (index?: number) => {
        const key = String(nextKey.current++);
        setKeys((previous) => {
            const next = [...previous];
            next.splice(index ?? next.length, 0, key);
            return next;
        });
    };
    const remove = (index: number) => setKeys((previous) => previous.filter((_, position) => position !== index));
    return { keys, append: () => insert(), insert, remove };
}
