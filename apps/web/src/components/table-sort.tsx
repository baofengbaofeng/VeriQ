import type { PlatformComponents } from "@veriq/contracts";
import { createContext, useContext, useState, type ReactNode } from "react";
import { tx, useAppLocale } from "../i18n/locale";
import { TableFilters } from "./TableFilters";

export type SortFields = Record<string, string>;
type TableKey = NonNullable<PlatformComponents["schemas"]["PreferencePatch"]["tableSort"]>["table"];
export type SortSpec = { table: TableKey; fields: SortFields };
export const SortPreferences = createContext<{
    values: Record<string, string>;
    save: (table: TableKey, sort: string) => void;
} | null>(null);

/**
 * Terms use public column keys. Changing direction preserves priority, removing and adding moves a key last.
 */
export function useTableSort(spec?: SortSpec) {
    const preferences = useContext(SortPreferences);
    const [local, setLocal] = useState<Record<string, string>>({});
    const table = spec?.table ?? "";
    const saved = (preferences?.values ?? local)[table];
    const terms = saved?.split(",").filter((term) => spec && Object.hasOwn(spec.fields, term.split(":")[0])) ?? [];
    function update(field: string, direction: string, single = false) {
        const next = single ? [] : [...terms];
        const index = next.findIndex((term) => term.startsWith(field + ":"));
        if (index !== -1) next.splice(index, 1);
        if (direction) next.splice(index === -1 ? next.length : index, 0, field + ":" + direction);
        const value = next.join(",");
        if (preferences && spec) preferences.save(spec.table, value);
        else setLocal({ ...local, [table]: value });
    }
    return { fields: spec?.fields ?? {}, terms, value: terms.join(",") || undefined, update };
}

export type TableSort = ReturnType<typeof useTableSort>;

export function SortMenu({ sort }: { sort: TableSort }) {
    useAppLocale();
    const { fields, terms, update } = sort;
    if (!Object.keys(fields).length) return null;
    return (
        <TableFilters
            sorting
            filters={Object.entries(fields).map(([field, label]) => {
                const index = terms.findIndex((term) => term.startsWith(field + ":"));
                return {
                    label,
                    id: field,
                    disabled: index === -1 && terms.length >= 10,
                    priority: index === -1 ? undefined : index + 1,
                    value: terms[index]?.split(":")[1] ?? "",
                    choices: [
                        ["asc", tx("Ascending")],
                        ["desc", tx("Descending")],
                        ["", tx("No sorting")],
                    ],
                    onChange: (direction: string) => update(field, direction),
                };
            })}
            onReset={() => update("", "", true)}
        />
    );
}

type Scalar = string | number | boolean | null | undefined;
/**
 * For complete, unpaged collections only. Keep source indices and domain order intact.
 */
export function useLocalSort<Row>(
    table: TableKey,
    rows: readonly Row[],
    columns: Record<string, (row: Row) => Scalar>,
) {
    const sort = useTableSort({ table, fields: Object.fromEntries(Object.keys(columns).map((key) => [key, key])) });
    const [key, direction] = sort.terms[0]?.split(":") ?? (columns.createdAt ? ["createdAt", "desc"] : []);
    const value = columns[key];
    const ordered = value
        ? [...rows].sort((left, right) => {
              const a = value(left);
              const b = value(right);
              if (a == null || b == null) return Number(a == null) - Number(b == null);
              return (a < b ? -1 : a > b ? 1 : 0) * (direction === "asc" ? 1 : -1);
          })
        : rows;
    function header(field: string, label: ReactNode, className?: string) {
        const active = key === field ? direction : "";
        const next = !active || (field === "createdAt" && active === "desc") ? "asc" : active === "asc" ? "desc" : "";
        return (
            <th
                key={field}
                scope="col"
                className={
                    className ??
                    (["status", "outcome"].includes(field) ? "vq-table-compact vq-table-center" : "vq-table-compact")
                }
                aria-sort={active === "asc" ? "ascending" : active === "desc" ? "descending" : "none"}
            >
                <button type="button" className="vq-sort-header" onClick={() => sort.update(field, next, true)}>
                    {label}
                    <svg width="14" height="16" viewBox="0 0 14 16" fill="currentColor" aria-hidden="true">
                        <path opacity={active === "asc" ? 1 : 0.4} d="M3 7l4-5 4 5z" />
                        <path opacity={active === "desc" ? 1 : 0.4} d="M3 9l4 5 4-5z" />
                    </svg>
                </button>
            </th>
        );
    }
    return { ordered, header };
}
