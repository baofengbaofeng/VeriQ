import type { DataFieldV2 } from "@veriq/contracts";
import { tx } from "../../../i18n/locale";

export function rowSortFields(tree: boolean, columns: readonly [string, DataFieldV2][]) {
    const fields: Record<string, string> = { position: tx("Original order") };
    if (tree) fields.order = tx("Sibling order");
    for (const [key, field] of columns) {
        if (["number", "integer", "boolean"].includes(field.type)) fields["value." + key] = key;
    }
    return fields;
}
