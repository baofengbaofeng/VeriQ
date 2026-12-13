import { Tooltip } from "./Tooltip";
/**
 * Tables group filters into one keyboard menu, while the caller owns the
 * selected conditions, query scope, and page-reset behavior.
 */
import {
    useCallback,
    useId,
    useLayoutEffect,
    useRef,
    useState,
    type MutableRefObject,
    type ReactNode,
    type RefObject,
} from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import icons from "../styles/admin-icons.svg?no-inline";
import { Button } from "./Button";
import { tx, useAppLocale } from "../i18n/locale";

/**
 * Single-select and multi-select store conditions separately; the business page provides current-language labels
 * and the option values used by real queries, while the menu only presents and selects them.
 */
type Choices = readonly (readonly [string, string])[];
type TableFilter = { label: string; priority?: number; id?: string; disabled?: boolean } & (
    | { multiple: true; value: readonly string[]; choices: Choices; onChange: (values: string[]) => void }
    // Paged submenus load their own choices only while open.
    | { multiple: true; value: readonly string[]; choices?: never; options: ReactNode }
    | { multiple?: false; value: string; choices: Choices; onChange: (value: string) => void }
);

const menuGap = 4;
const viewportPadding = 8;

/**
 * One table shows only one filter group and one see-all entry; downloads are still controlled by the shared table
 * according to the current visible range and permissions, unaffected by the popup menu.
 */
export function TableFilters({
    filters,
    action,
    onReset,
    sorting = false,
}: {
    sorting?: boolean;
    filters: readonly TableFilter[];
    action?: { label: string; summary?: string; onSelect: () => void };
    onReset: () => void;
}) {
    useAppLocale();
    const [open, setOpen] = useState(false);
    const [section, setSection] = useState<string>();
    const trigger = useRef<HTMLButtonElement>(null);
    const content = useRef<HTMLDivElement>(null);
    const sectionTrigger = useRef<HTMLDivElement>(null);
    const sectionContent = useRef<HTMLDivElement | null>(null);
    const actionSelected = useRef(false);
    const updateOpen = (next: boolean) => {
        setOpen(next);
        if (!next) setSection(undefined);
    };

    useLayoutEffect(() => {
        const button = trigger.current;
        const view = button?.ownerDocument.defaultView;
        if (!open || !view) return;
        /**
         * Handle the Escape key for this menu tree before Radix's document listener, closing one level and
         * restoring focus. Keys from other panes keep their existing behavior.
         */
        function closeLevel(event: KeyboardEvent) {
            const { target } = event;
            if (event.key !== "Escape" || !(target instanceof Node)) return;
            const withinMenu = content.current?.contains(target) || sectionContent.current?.contains(target);
            if (target !== button && !withinMenu) return;
            event.preventDefault();
            event.stopPropagation();
            if (section) {
                setSection(undefined);
                sectionTrigger.current?.focus();
            } else {
                setOpen(false);
            }
        }
        view.addEventListener("keydown", closeLevel, true);
        return () => view.removeEventListener("keydown", closeLevel, true);
    }, [open, section]);

    return (
        <>
            <DropdownMenu.Root open={open} onOpenChange={updateOpen}>
                <DropdownMenu.Trigger asChild>
                    <Button ref={trigger} size="regular" tone="secondary" className="vq-table-filter-button">
                        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
                            <path
                                d={sorting ? "M5 13V3L2 6M5 3l3 3m3-3v10l-3-3m3 3 3-3" : "M2 4.5h12M4.5 8h7M6.5 11.5h3"}
                                stroke="currentColor"
                                strokeWidth="1.5"
                                strokeLinecap="round"
                            />
                        </svg>
                        {tx(sorting ? "Sort" : "Filter")}
                    </Button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                    <DropdownMenu.Content
                        ref={content}
                        align="end"
                        sideOffset={menuGap}
                        collisionPadding={viewportPadding}
                        className="vq-dropdown vq-table-filter-menu"
                        onCloseAutoFocus={(event) => {
                            if (!actionSelected.current) return;
                            actionSelected.current = false;
                            event.preventDefault();
                            trigger.current?.focus({ preventScroll: true });
                            action?.onSelect();
                        }}
                    >
                        {filters.map((filter) => {
                            const id = filter.id ?? filter.label;
                            const active = section === id;
                            return (
                                <FilterSection
                                    key={id}
                                    filter={filter}
                                    open={active}
                                    onOpenChange={(next) =>
                                        setSection((current) => (next ? id : current === id ? undefined : current))
                                    }
                                    triggerRef={active ? sectionTrigger : undefined}
                                    contentRef={active ? sectionContent : undefined}
                                />
                            );
                        })}
                        {sorting && (
                            <DropdownMenu.Item className="vq-dropdown-item" onSelect={onReset}>
                                {tx("Default sorting")}
                            </DropdownMenu.Item>
                        )}
                        {action && (
                            <DropdownMenu.Item
                                className="vq-dropdown-item vq-table-filter-category"
                                onSelect={() => {
                                    actionSelected.current = true;
                                }}
                            >
                                <span>{action.label}</span>
                                {action.summary && (
                                    <Tooltip content={action.summary}>
                                        <span className="vq-table-filter-value">{action.summary}</span>
                                    </Tooltip>
                                )}
                            </DropdownMenu.Item>
                        )}
                    </DropdownMenu.Content>
                </DropdownMenu.Portal>
            </DropdownMenu.Root>
            {!sorting && <TableResetButton onReset={onReset} />}
        </>
    );
}

/**
 * A list with its own filters can still use the common toolbar reset.
 */
export function TableResetButton({ onReset }: { onReset: () => void }) {
    useAppLocale();
    return (
        <Button size="regular" tone="secondary" className="vq-table-filter-button" onClick={onReset}>
            {tx("Table show all")}
        </Button>
    );
}

/**
 * The category label, selected summary, and submenu share one filter state; role options and single-select options
 * continue to use their corresponding menu semantics.
 */
function FilterSection({
    filter,
    open,
    onOpenChange,
    triggerRef,
    contentRef,
}: {
    filter: TableFilter;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    triggerRef?: RefObject<HTMLDivElement>;
    contentRef?: MutableRefObject<HTMLDivElement | null>;
}) {
    const summaryId = useId();
    const [submenu, setSubmenu] = useState<HTMLDivElement | null>(null);
    const [sideOffset, setSideOffset] = useState(menuGap);
    const bindContent = useCallback(
        (element: HTMLDivElement | null) => {
            setSubmenu(element);
            if (contentRef) contentRef.current = element;
        },
        [contentRef],
    );
    useLayoutEffect(() => {
        const trigger = triggerRef?.current;
        const view = trigger?.ownerDocument.defaultView;
        if (!open || !trigger || !submenu || !view) return;
        // Keep the intrinsic width. Overlap the parent when even the roomier side is too narrow.
        const measure = () => {
            const { left, right } = trigger.getBoundingClientRect();
            const width = trigger.ownerDocument.documentElement.clientWidth;
            const available = Math.max(left, width - right) - viewportPadding;
            setSideOffset(Math.min(menuGap, Math.floor(available - submenu.getBoundingClientRect().width)));
        };
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(trigger);
        observer.observe(submenu);
        view.addEventListener("resize", measure);
        view.addEventListener("scroll", measure, true);
        return () => {
            observer.disconnect();
            view.removeEventListener("resize", measure);
            view.removeEventListener("scroll", measure, true);
        };
    }, [open, submenu, triggerRef]);
    const selected = filter.choices
        ?.filter(([value]) => value && (filter.multiple ? filter.value.includes(value) : filter.value === value))
        .map(([, label]) => label)
        .join(", ");
    return (
        <DropdownMenu.Sub open={open} onOpenChange={onOpenChange}>
            <DropdownMenu.SubTrigger
                ref={triggerRef}
                disabled={filter.disabled ?? false}
                className="vq-dropdown-item vq-table-filter-category"
                aria-label={filter.label}
                aria-describedby={selected ? summaryId : undefined}
            >
                <span>
                    {filter.priority && `${filter.priority}. `}
                    {filter.label}
                </span>
                {filter.multiple ? (
                    <>
                        <span className="vq-table-filter-value vq-table-filter-count" aria-hidden="true">
                            {filter.value.length || ""}
                        </span>
                        {selected && (
                            <span id={summaryId} className="vq-visually-hidden">
                                {selected}
                            </span>
                        )}
                    </>
                ) : (
                    selected && (
                        <Tooltip content={selected}>
                            <span id={summaryId} className="vq-table-filter-value">
                                {selected}
                            </span>
                        </Tooltip>
                    )
                )}
                <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none">
                    <path d="m4.5 3 3 3-3 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
            </DropdownMenu.SubTrigger>
            <DropdownMenu.Portal>
                <DropdownMenu.SubContent
                    className="vq-dropdown vq-table-filter-menu vq-table-filter-submenu"
                    ref={bindContent}
                    sideOffset={sideOffset}
                    collisionPadding={viewportPadding}
                    onFocusOutside={(event) => {
                        // Radix can briefly focus the parent menu surface while the pointer crosses the submenu gap.
                        if (filter.multiple && event.target instanceof HTMLElement && event.target.role === "menu") {
                            event.preventDefault();
                        }
                    }}
                >
                    <FilterOptions filter={filter} />
                </DropdownMenu.SubContent>
            </DropdownMenu.Portal>
        </DropdownMenu.Sub>
    );
}

/**
 * Selecting an option keeps the popup open so multiple conditions can be combined in succession. Roles can be
 * toggled independently, while single-select groups are mutually exclusive and allow returning to all.
 */
function FilterOptions({ filter }: { filter: TableFilter }) {
    if (filter.multiple) {
        if ("options" in filter) return filter.options;
        return filter.choices.map(([value, label]) => (
            <TableFilterCheckbox
                key={value}
                value={value}
                label={label}
                selected={filter.value}
                onChange={filter.onChange}
            />
        ));
    }
    return (
        <DropdownMenu.RadioGroup value={filter.value} onValueChange={filter.onChange}>
            {filter.choices.map(([value, label]) => (
                <DropdownMenu.RadioItem
                    key={value}
                    value={value}
                    onSelect={(event) => event.preventDefault()}
                    className="vq-dropdown-item"
                >
                    <span>{label}</span>
                    <FilterCheck />
                </DropdownMenu.RadioItem>
            ))}
        </DropdownMenu.RadioGroup>
    );
}

function FilterCheck() {
    return (
        <DropdownMenu.ItemIndicator className="vq-dropdown-check">
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24">
                <use href={`${icons}#check`} />
            </svg>
        </DropdownMenu.ItemIndicator>
    );
}

export function TableFilterCheckbox({
    value,
    label,
    selected,
    onChange,
    tooltip,
    disabled,
}: {
    value: string;
    label: string;
    selected: readonly string[];
    onChange: (values: string[]) => void;
    tooltip?: string;
    disabled?: boolean;
}) {
    const item = (
        <DropdownMenu.CheckboxItem
            className="vq-dropdown-item"
            disabled={disabled}
            checked={selected.includes(value)}
            onCheckedChange={(checked) =>
                onChange(checked ? [...selected, value] : selected.filter((current) => current !== value))
            }
            onSelect={(event) => event.preventDefault()}
        >
            <span>{label}</span>
            <FilterCheck />
        </DropdownMenu.CheckboxItem>
    );
    return tooltip ? (
        <Tooltip content={tooltip} disableHoverableContent>
            {item}
        </Tooltip>
    ) : (
        item
    );
}
