/**
 * ARIA 角色按固定契约投影到临时查询，Web 服务端或桌面主进程执行中英文搜索；选择只回传原始 role 值。
 */
import { useId, useMemo } from "react";
import { ariaRoles } from "@veriq/contracts";
import { Field } from "../../components/Field";
import { SearchCombobox } from "../../components/SearchCombobox";
import { tx, useAppLocale } from "../../locale";
import { useTemporaryTable, TemporaryTableStatus } from "../../temporary-table";
import { ariaRoleDescriptions } from "./aria-role-labels";

type Role = (typeof ariaRoles)[number];
const rowId = (row: { id: string }) => row.id;
const roleRows = ariaRoles.map((role, index) => ({ id: role, index, terms: [role, ...ariaRoleDescriptions[role]] }));
const roleLabel = (role: Role, language: string) =>
    ariaRoleDescriptions[role][1] + (language === "zh" ? ` — ${ariaRoleDescriptions[role][0]}` : "");

export function AriaRoleCombobox({
    value,
    onValueChange,
    label = "ARIA role",
    disabled = false,
}: {
    value: string;
    onValueChange(value: Role): void;
    label?: string;
    disabled?: boolean;
}) {
    const id = useId();
    const { language } = useAppLocale();
    const table = useTemporaryTable(roleRows, { kind: "FORM_ROWS", rowId, initialPageSize: 100 });
    const supported = ariaRoles.includes(value as Role);
    const selected = supported ? roleLabel(value as Role, language) : `${value} — ${tx("Unsupported ARIA role")}`;
    const options = useMemo(
        () => [
            ...(!supported && !table.view.search ? [{ id: value, label: selected, disabled: true }] : []),
            ...table.view.rows.map((row) => ({ id: row.id, label: roleLabel(row.id as Role, language) })),
        ],
        [supported, value, selected, language, table.view.rows, table.view.search],
    );
    return (
        <Field label={label} htmlFor={id} required hint={supported ? undefined : tx("Unsupported ARIA role")}>
            <SearchCombobox
                id={id}
                value={value}
                label={selected}
                options={table.busy ? [] : options}
                search={table.view.search}
                onSearch={table.view.setSearch}
                onReset={() => table.view.setSearch("")}
                onChange={(role) => {
                    if (ariaRoles.includes(role as Role)) onValueChange(role as Role);
                }}
                busy={table.busy}
                error={table.error}
                errorContent={<TemporaryTableStatus state={table} />}
                placeholder={tx("Search ARIA roles")}
                toggleLabel={tx("Select ARIA role")}
                loadingLabel={tx("Loading…")}
                emptyLabel={tx("No matching ARIA roles.")}
                disabled={disabled}
                required
            />
        </Field>
    );
}
