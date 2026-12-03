/**
 * ARIA 角色按固定契约投影到临时查询，Web 服务端或桌面主进程执行中英文搜索；选择只回传原始 role 值。
 */
import { useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import {
    Button,
    ComboBox,
    ComboBoxStateContext,
    Group,
    Input,
    ListBox,
    ListBoxItem,
    Popover,
} from "react-aria-components";
import { ariaRoles } from "@veriq/contracts";
import { Field } from "../../../components/Field";
import icons from "../../../styles/admin-icons.svg?no-inline";
import { tx, useAppLocale } from "../../../i18n/locale";
import { useTemporaryTable, TemporaryTableStatus } from "../../temporary-tables/temporary-table";
import { ariaRoleDescriptions } from "./aria-role-labels";
import "../../../components/search-combobox.css";

type Role = (typeof ariaRoles)[number];
const rowId = (row: { id: string }) => row.id;
const roleRows = ariaRoles.map((role, index) => ({ id: role, index, terms: [role, ...ariaRoleDescriptions[role]] }));
const roleLabel = (role: Role, language: string) =>
    ariaRoleDescriptions[role][1] + (language === "zh" ? ` — ${ariaRoleDescriptions[role][0]}` : "");

function RolePickerInput({
    id,
    selected,
    label,
    onSearch,
}: {
    id: string;
    selected: string;
    label: string;
    onSearch(text: string): void;
}) {
    const state = useContext(ComboBoxStateContext);
    const input = useRef<HTMLInputElement>(null);
    useEffect(() => {
        if (!state?.isOpen) return;
        // 抽屉在 document 捕获 Escape。组合框先关闭自己的选项，并保持原有焦点。
        function closeOptions(event: KeyboardEvent) {
            if (
                event.key !== "Escape" ||
                !(event.target instanceof Node) ||
                !input.current?.parentElement?.contains(event.target)
            )
                return;
            event.preventDefault();
            event.stopPropagation();
            state?.revert();
            input.current?.focus({ preventScroll: true });
        }
        window.addEventListener("keydown", closeOptions, true);
        return () => window.removeEventListener("keydown", closeOptions, true);
    }, [state]);
    return (
        <Group className="vq-workspace-picker" data-state={state?.isOpen ? "open" : "closed"}>
            <Input
                ref={input}
                id={id}
                aria-label={label}
                title={selected}
                placeholder={tx("Search ARIA roles")}
                maxLength={254}
                onFocus={(event) => {
                    if (!state?.isOpen) event.currentTarget.select();
                }}
                onClick={() => state?.open(null, "manual")}
                onChange={(event) => {
                    onSearch(event.currentTarget.value);
                    if (!state?.isOpen) state?.open(null, "input");
                }}
                onKeyDown={(event) => {
                    if (event.key === "Enter" && !state?.isOpen && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        state?.open(null, "manual");
                    }
                }}
            />
            <Button aria-label={tx("Select ARIA role")}>
                <svg aria-hidden="true" width="16" height="16">
                    <use href={`${icons}#account-chevron`} />
                </svg>
            </Button>
        </Group>
    );
}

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
    const host = useRef<HTMLDivElement>(null);
    const [open, setOpen] = useState(false);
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
    // 选中选项后以对应角色替换输入框显示值，菜单只响应用户输入和显式打开，避免选定后再次展开。
    return (
        <Field label={label} htmlFor={id} required hint={supported ? undefined : tx("Unsupported ARIA role")}>
            <ComboBox
                ref={host}
                className="vq-workspace-combobox vq-agent-combobox"
                data-vq-combobox-open={open || undefined}
                aria-label={label}
                allowsEmptyCollection
                isRequired
                isDisabled={disabled}
                menuTrigger="manual"
                validationBehavior="aria"
                selectedKey={value}
                inputValue={open ? table.view.search : selected}
                items={table.busy ? [] : options}
                onOpenChange={(next) => {
                    setOpen(next);
                    if (!next) table.view.setSearch("");
                }}
                onSelectionChange={(role) => {
                    if (typeof role === "string" && ariaRoles.includes(role as Role)) onValueChange(role as Role);
                }}
            >
                <RolePickerInput id={id} selected={selected} label={label} onSearch={table.view.setSearch} />
                <Popover
                    className="vq-workspace-menu vq-aria-role-popup"
                    offset={6}
                    maxHeight={360}
                    UNSTABLE_portalContainer={host.current?.closest('[role="dialog"]') ?? undefined}
                >
                    <ListBox<(typeof options)[number]>
                        className="vq-aria-role-list"
                        aria-busy={table.busy}
                        autoFocus={false}
                    >
                        {(item) => (
                            <ListBoxItem
                                id={item.id}
                                textValue={item.label}
                                isDisabled={"disabled" in item && item.disabled}
                                className="vq-workspace-combobox-option"
                            >
                                <span title={item.label}>{item.label}</span>
                                {item.id === value && (
                                    <svg aria-hidden="true" width="14" height="14">
                                        <use href={`${icons}#check`} />
                                    </svg>
                                )}
                            </ListBoxItem>
                        )}
                    </ListBox>
                    {!table.busy && !table.error && options.length === 0 && (
                        <div className="vq-workspace-combobox-status">{tx("No matching ARIA roles.")}</div>
                    )}
                    {table.busy && (
                        <div className="vq-workspace-combobox-status" role="status">
                            {tx("Loading…")}
                        </div>
                    )}
                    <TemporaryTableStatus state={table} />
                </Popover>
            </ComboBox>
        </Field>
    );
}
