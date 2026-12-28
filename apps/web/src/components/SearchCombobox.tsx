import { ChoiceTooltip, UuidText, compactUuidText } from "@veriq/ui";
/**
 * The searchable selector shares the workspace combobox's appearance and keyboard interaction; queries, authorization,
 * and incremental loading are maintained by the caller.
 */
import {
    useCallback,
    useEffect,
    useId,
    useLayoutEffect,
    useRef,
    useState,
    type ReactNode,
    type CSSProperties,
    type FocusEventHandler,
    type KeyboardEvent as ReactKeyboardEvent,
    type RefObject,
} from "react";
import { createPortal } from "react-dom";
import icons from "../styles/admin-icons.svg?no-inline";
import { tx } from "../i18n/locale";
import { defaultSearchLength, limitSearchText } from "../lib/page-query";
import { Tooltip } from "./Tooltip";
import { ButtonLabel } from "./Button";
import { Spinner } from "./Spinner";
import { OptionSummary, type SelectionSummary } from "./OptionSummary";
import { OptionGridHeader } from "./OptionGridHeader";
import "./search-combobox.css";

type Option = {
    id: string;
    label: string;
    columns?: readonly string[];
    renderColumn?: (column: number) => ReactNode;
    tooltip?: string | false;
    disabled?: boolean;
};
type MultipleSelection = {
    label: string;
    selected: readonly (Pick<Option, "id" | "label" | "columns"> & { removeLabel: string })[];
    onRemove: (id: string) => void;
};

function SelectionTags({
    selection,
    disabled,
    expanded,
    onRemove,
    onShowSelected,
    selectionSummary,
}: {
    selection: MultipleSelection;
    disabled: boolean;
    expanded: boolean;
    onRemove: (id: string) => void;
    onShowSelected: () => void;
    selectionSummary?: SelectionSummary;
}) {
    const tags = useRef<HTMLUListElement>(null);
    const counter = useRef<HTMLLIElement>(null);
    const [visibleCount, setVisibleCount] = useState(selection.selected.length);
    const hiddenCount = Math.max(0, selection.selected.length - visibleCount);
    // biome-ignore lint/correctness/useExhaustiveDependencies: Selection replaces the observed tags.
    useLayoutEffect(() => {
        const list = tags.current;
        const summary = counter.current;
        const content = list?.parentElement;
        const search = content?.querySelector("input");
        if (!list || !summary || !content || !search) return;
        const chips = [...list.querySelectorAll<HTMLElement>("[data-vq-selection-tag]")];
        // Size from the whole content frame so hidden tags can remain measurable outside the visible row.
        const measure = () => {
            const gap = Number.parseFloat(getComputedStyle(list).columnGap);
            const available = Math.max(
                0,
                content.getBoundingClientRect().width -
                    Number.parseFloat(getComputedStyle(search).minInlineSize) -
                    Number.parseFloat(getComputedStyle(content).columnGap),
            );
            list.style.setProperty("--vq-combobox-tags-space", `${available}px`);
            const widths = chips.map((chip) => chip.getBoundingClientRect().width + gap);
            if (widths.reduce((total, width) => total + width, 0) - gap <= available) {
                setVisibleCount(chips.length);
                return;
            }
            const budget = available - summary.getBoundingClientRect().width;
            let used = 0;
            let count = 0;
            for (const width of widths) {
                used += width;
                if (used > budget) break;
                count += 1;
            }
            setVisibleCount(count);
        };
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(content);
        for (const chip of chips) observer.observe(chip);
        return () => observer.disconnect();
    }, [selection.selected]);

    return (
        // biome-ignore lint/a11y/noRedundantRoles: WebKit can drop list semantics when CSS removes list markers.
        <ul ref={tags} className="vq-combobox-tags" role="list" aria-label={selection.label}>
            {selection.selected.map((item, index) => (
                <li data-vq-selection-tag key={item.id} aria-hidden={index >= visibleCount || undefined}>
                    <ChoiceTooltip
                        content={item.label}
                        focusable={!disabled && index < visibleCount && compactUuidText(item.label) !== item.label}
                    >
                        <span>
                            {item.columns ? (
                                <OptionSummary columns={item.columns} format={selectionSummary} />
                            ) : (
                                <UuidText withTooltip={false}>{item.label}</UuidText>
                            )}
                        </span>
                    </ChoiceTooltip>
                    <button
                        type="button"
                        data-vq-icon-only
                        aria-label={item.removeLabel}
                        disabled={disabled}
                        tabIndex={index >= visibleCount ? -1 : undefined}
                        onClick={() => onRemove(item.id)}
                    >
                        <svg aria-hidden="true" viewBox="0 0 24 24">
                            <use href={`${icons}#close`} />
                        </svg>
                    </button>
                </li>
            ))}
            <li
                ref={counter}
                className="vq-combobox-tag-overflow"
                role="presentation"
                aria-hidden={!hiddenCount || undefined}
            >
                <button
                    type="button"
                    aria-label={`${selection.label} (+${hiddenCount})`}
                    aria-haspopup="listbox"
                    aria-expanded={expanded}
                    disabled={disabled}
                    onClick={onShowSelected}
                >
                    +{hiddenCount}
                </button>
            </li>
        </ul>
    );
}

function OptionFields({
    columns,
    renderColumn,
}: {
    columns: readonly string[];
    renderColumn?: Option["renderColumn"];
}) {
    return columns.map((value, column) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: Fields have fixed column positions.
        <span key={column}>{renderColumn?.(column) ?? <UuidText withTooltip={false}>{value}</UuidText>}</span>
    ));
}

// A literal draft value can contain private input. Only search fields send their text to the options query.
type ComboboxInput =
    | { onSearch: (value: string) => void; onInputChange?: never }
    | { onInputChange: (value: string) => void; onSearch?: never };

export function SearchCombobox({
    id,
    value,
    label,
    labelTooltip,
    options: results,
    search,
    onSearch,
    onInputChange,
    onReset,
    onOpenChange,
    portal = false,
    minPopupWidth = 240,
    fitPopupToContent = false,
    popupBoundary,
    singleLineOptions = false,
    columnHeaders,
    selectedColumns,
    selectionSummary,
    onChange,
    more,
    loadingMore = false,
    less,
    onMore,
    onLess,
    busy,
    error,
    errorContent,
    emptyLabel,
    placeholder,
    toggleLabel,
    loadingLabel,
    disabled = false,
    required,
    multiple,
    "aria-describedby": describedBy,
    "aria-invalid": invalid,
    onFocus,
}: ComboboxInput & {
    id: string;
    value: string;
    label: string;
    labelTooltip?: string | false;
    options: Option[];
    search: string;
    onReset: () => void;
    onOpenChange?: (open: boolean) => void;
    portal?: boolean;
    minPopupWidth?: number;
    /**
     * Size a portalled menu to its options and align its right edge with the trigger.
     */
    fitPopupToContent?: boolean;
    /**
     * Optional horizontal boundary for a portalled popup.
     */
    popupBoundary?: RefObject<HTMLElement>;
    singleLineOptions?: boolean;
    columnHeaders?: readonly string[];
    selectedColumns?: readonly string[];
    selectionSummary?: SelectionSummary;
    onChange: (value: string) => void;
    more?: boolean;
    loadingMore?: boolean;
    less?: boolean;
    onMore?: () => void;
    onLess?: () => void;
    busy: boolean;
    error: unknown;
    errorContent?: ReactNode;
    emptyLabel: string;
    placeholder: string;
    toggleLabel: string;
    loadingLabel: string;
    disabled?: boolean;
    required?: boolean;
    multiple?: MultipleSelection;
    "aria-describedby"?: string;
    "aria-invalid"?: boolean;
    onFocus?: FocusEventHandler<HTMLInputElement>;
}) {
    const host = useRef<HTMLDivElement>(null);
    const input = useRef<HTMLInputElement>(null);
    const popup = useRef<HTMLDivElement>(null);
    const listId = useId();
    const [open, setOpen] = useState(false);
    const [showSelected, setShowSelected] = useState(false);
    const [active, setActive] = useState(-1);
    const [keyboard, setKeyboard] = useState(false);
    const [showLabelHint, setShowLabelHint] = useState(false);
    const [hoverHint, setHoverHint] = useState<string>();
    const [bounds, setBounds] = useState({ top: false, height: 256, left: 0, edge: 0, width: 240, maxWidth: 0 });
    const callbacks = useRef({ onOpenChange, onReset });
    callbacks.current = { onOpenChange, onReset };
    const changeOpen = useCallback((next: boolean) => {
        if (next) setShowLabelHint(false);
        setOpen(next);
        callbacks.current.onOpenChange?.(next);
    }, []);
    const options: readonly Option[] = showSelected && multiple ? multiple.selected : results;
    const columnCount = options.find((item) => item.columns)?.columns?.length;
    const fields =
        !open && !multiple && !onInputChange && value
            ? (selectedColumns ?? results.find((item) => item.id === value)?.columns)
            : undefined;
    const labelHint =
        labelTooltip === false && (onInputChange || compactUuidText(label) === label)
            ? null
            : labelTooltip || fields?.filter(Boolean).join(" · ") || label || null;
    const option = options[active];
    const isMultiple = multiple !== undefined;
    const selectedIds = new Set(multiple ? multiple.selected.map((item) => item.id) : [value]);
    const closeMenu = useCallback(() => {
        changeOpen(false);
        callbacks.current.onReset();
        setActive(-1);
        setKeyboard(false);
        setHoverHint(undefined);
        setShowSelected(false);
    }, [changeOpen]);
    function choose(item: Option) {
        if (disabled || item.disabled) return;
        if (multiple && selectedIds.has(item.id)) multiple.onRemove(item.id);
        else onChange(item.id);
        if (!isMultiple) closeMenu();
        input.current?.focus({ preventScroll: true });
    }
    useEffect(() => {
        if (!open) return;
        function outside(event: Event) {
            if (
                event.target instanceof Node &&
                !host.current?.contains(event.target) &&
                !popup.current?.contains(event.target)
            )
                closeMenu();
        }
        document.addEventListener("pointerdown", outside, true);
        document.addEventListener("focusin", outside);
        return () => {
            document.removeEventListener("pointerdown", outside, true);
            document.removeEventListener("focusin", outside);
        };
    }, [open, closeMenu]);
    // Keep the dropdown within the settings dialog's scrollable boundary, expanding upward when there is little space,
    // so the option list scrolls while the bottom incremental loading entry stays visible.
    useLayoutEffect(() => {
        if (!open || !host.current) return;
        function position() {
            if (!host.current) return;
            const anchor = host.current.getBoundingClientRect();
            const dialogNode = host.current.closest<HTMLElement>('[role="dialog"]');
            const dialog = dialogNode?.getBoundingClientRect();
            // When the dialog transform changes the fixed positioning reference, compute the popover coordinates
            // against that dialog's bounds so positioning stays consistent with its focus scope.
            const reference =
                portal && dialogNode && getComputedStyle(dialogNode).transform !== "none" ? dialog : undefined;
            const above = anchor.top - (dialog?.top ?? 0) - 12;
            const below = (dialog?.bottom ?? window.innerHeight) - anchor.bottom - 12;
            const top = above > below && below < 200;
            const boundary = popupBoundary?.current?.getBoundingClientRect();
            const leftEdge = Math.max(12, boundary?.left ?? 12);
            const viewportRight = window.innerWidth - 12;
            const rightEdge = Math.min(viewportRight, boundary?.right ?? viewportRight);
            const end = Math.min(anchor.right, rightEdge);
            const maxWidth = Math.max(0, (fitPopupToContent ? end : rightEdge) - leftEdge);
            const width = Math.min(fitPopupToContent ? anchor.width : Math.max(anchor.width, minPopupWidth), maxWidth);
            setBounds({
                top,
                height: Math.max(80, Math.min(360, top ? above : below)),
                width,
                maxWidth,
                left:
                    (fitPopupToContent ? end : Math.max(leftEdge, Math.min(anchor.left, rightEdge - width))) -
                    (reference?.left ?? 0),
                edge: top
                    ? (reference?.bottom ?? window.innerHeight) - anchor.top + 6
                    : anchor.bottom - (reference?.top ?? 0) + 6,
            });
        }
        position();
        const observer = isMultiple || popupBoundary ? new ResizeObserver(position) : undefined;
        observer?.observe(host.current);
        if (popupBoundary?.current) observer?.observe(popupBoundary.current);
        if (portal) {
            window.addEventListener("scroll", position, true);
            window.addEventListener("resize", position);
        }
        function handleEscape(event: KeyboardEvent) {
            if (
                event.key !== "Escape" ||
                !(event.target instanceof Node) ||
                (!host.current?.contains(event.target) && !popup.current?.contains(event.target))
            )
                return;
            event.preventDefault();
            event.stopPropagation();
            closeMenu();
            input.current?.focus({ preventScroll: true });
        }
        window.addEventListener("keydown", handleEscape, true);
        return () => {
            observer?.disconnect();
            window.removeEventListener("keydown", handleEscape, true);
            window.removeEventListener("scroll", position, true);
            window.removeEventListener("resize", position);
        };
    }, [open, portal, minPopupWidth, fitPopupToContent, popupBoundary, isMultiple, closeMenu]);
    useEffect(() => {
        if (open && keyboard && option)
            document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: "nearest" });
    }, [open, keyboard, option, active, listId]);
    function navigate(event: ReactKeyboardEvent<HTMLInputElement>) {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            changeOpen(true);
            setKeyboard(true);
            setHoverHint(undefined);
            const step = event.key === "ArrowDown" ? 1 : -1;
            let next = active < 0 ? (step > 0 ? 0 : options.length - 1) : active + step;
            while (options[next]?.disabled) next += step;
            if (options[next]) setActive(next);
        } else if (event.key === "Enter") {
            event.preventDefault();
            if (!open) changeOpen(true);
            else if (option) choose(option);
        }
    }
    const menu = open && (
        <div
            ref={popup}
            className="vq-workspace-menu vq-workspace-combobox-popup"
            onClickCapture={(event) => {
                // A retry can remove its own button. Return focus now, before the user moves elsewhere.
                if (showSelected || !error || !(event.target instanceof Element)) return;
                const button = event.target.closest("button");
                if (button && button === document.activeElement) input.current?.focus({ preventScroll: true });
            }}
            data-side={bounds.top ? "top" : "bottom"}
            data-single-line-options={singleLineOptions || undefined}
            style={{ maxHeight: bounds.height }}
        >
            <div
                id={listId}
                role="listbox"
                aria-label={showSelected ? multiple?.label : toggleLabel}
                aria-multiselectable={isMultiple || undefined}
                aria-busy={!showSelected && busy}
                data-option-columns={columnCount ?? undefined}
                style={columnCount ? ({ "--vq-option-fields": columnCount } as CSSProperties) : undefined}
            >
                {columnCount && columnHeaders && <OptionGridHeader labels={columnHeaders} />}
                {options.map((item, index) => {
                    const fullLabel = item.columns?.filter(Boolean).join(" · ") ?? item.label;
                    const showsUuid = compactUuidText(fullLabel) !== fullLabel;
                    const tooltip = item.tooltip || (showsUuid ? fullLabel : item.label);
                    const hasIdentifier = showsUuid || compactUuidText(tooltip) !== tooltip;
                    const highlighted = keyboard && active === index;
                    const optionRow = (
                        <div
                            key={item.id}
                            id={`${listId}-${index}`}
                            role="option"
                            tabIndex={-1}
                            data-keyboard-active={highlighted || undefined}
                            data-option-fields={item.columns ? "" : undefined}
                            aria-label={item.columns ? item.label : undefined}
                            aria-selected={selectedIds.has(item.id)}
                            aria-disabled={item.disabled || undefined}
                            className="vq-workspace-combobox-option"
                            onMouseDown={(event) => event.preventDefault()}
                            onPointerMove={() => {
                                if (!item.disabled) {
                                    setKeyboard(false);
                                    setActive(index);
                                }
                            }}
                            onClick={() => choose(item)}
                            onKeyDown={(event) => {
                                if (event.key === "Enter" || event.key === " ") {
                                    event.preventDefault();
                                    choose(item);
                                }
                            }}
                        >
                            {item.columns ? (
                                <OptionFields columns={item.columns} renderColumn={item.renderColumn} />
                            ) : (
                                <span className="vq-combobox-option-label">
                                    <UuidText withTooltip={false}>{item.label}</UuidText>
                                </span>
                            )}
                            {selectedIds.has(item.id) && (
                                <svg aria-hidden="true" width="14" height="14">
                                    <use href={`${icons}#check`} />
                                </svg>
                            )}
                        </div>
                    );
                    return item.tooltip === false && !showsUuid ? (
                        optionRow
                    ) : (
                        <Tooltip
                            key={item.id}
                            content={tooltip}
                            open={keyboard ? highlighted && hasIdentifier : hoverHint === item.id}
                            onOpenChange={(next) =>
                                setHoverHint((previous) =>
                                    next ? item.id : previous === item.id ? undefined : previous,
                                )
                            }
                            className="vq-combobox-tooltip"
                            disableHoverableContent
                        >
                            {optionRow}
                        </Tooltip>
                    );
                })}
            </div>
            {(showSelected || (!busy && !error)) && options.length === 0 && (
                <div className="vq-workspace-combobox-status">{emptyLabel}</div>
            )}
            {!showSelected && busy && !options.length && <Spinner label={loadingLabel} size="compact" />}
            {!showSelected && errorContent}
            {!showSelected && (more || less) && (
                <div className="vq-workspace-combobox-actions">
                    {less && (
                        <button
                            type="button"
                            disabled={busy}
                            onClick={() => {
                                onLess?.();
                                setActive(-1);
                                input.current?.focus({ preventScroll: true });
                            }}
                        >
                            {tx("Load less")}
                        </button>
                    )}
                    {more && (
                        <button
                            type="button"
                            aria-busy={loadingMore || undefined}
                            disabled={busy || !!error}
                            onClick={() => {
                                onMore?.();
                                input.current?.focus({ preventScroll: true });
                            }}
                        >
                            <ButtonLabel pending={loadingMore}>{tx("Load more")}</ButtonLabel>
                        </button>
                    )}
                </div>
            )}
        </div>
    );
    const searchInput = (
        <input
            ref={input}
            id={id}
            role="combobox"
            aria-label={required ? undefined : toggleLabel}
            aria-required={required || undefined}
            aria-describedby={describedBy}
            aria-invalid={invalid}
            aria-haspopup="listbox"
            aria-expanded={open}
            aria-controls={open ? listId : undefined}
            aria-autocomplete="list"
            aria-activedescendant={open && option ? `${listId}-${active}` : undefined}
            disabled={disabled}
            data-vq-identifier={(!open && !onInputChange && compactUuidText(label) !== label) || undefined}
            value={onInputChange ? label : !open ? compactUuidText(label) : showSelected ? "" : search}
            placeholder={!open && multiple?.selected.length ? undefined : placeholder}
            autoComplete="off"
            maxLength={onInputChange ? undefined : defaultSearchLength * 2}
            onFocus={(event) => {
                if (!open && !onInputChange) event.currentTarget.select();
                // Returning from a menu control should reveal the option Enter would select.
                if (open && option && !option.disabled) setKeyboard(true);
                onFocus?.(event);
            }}
            onClick={() => changeOpen(true)}
            onBlur={() => setKeyboard(false)}
            onChange={(event) => {
                setShowSelected(false);
                if (onInputChange) onInputChange(event.target.value);
                else onSearch(limitSearchText(event.target.value, defaultSearchLength));
                setActive(-1);
                changeOpen(true);
            }}
            onKeyDown={navigate}
        />
    );
    return (
        <div ref={host} className="vq-workspace-combobox vq-agent-combobox" data-vq-combobox-open={open || undefined}>
            <div
                className="vq-workspace-picker"
                data-state={open ? "open" : "closed"}
                data-vq-multiple={isMultiple || undefined}
                onPointerDown={(event) => {
                    const target = event.target;
                    if (!isMultiple || disabled || event.button !== 0 || !(target instanceof Element)) return;
                    if (target.closest("input, button")) return;
                    event.preventDefault();
                    changeOpen(true);
                    input.current?.focus({ preventScroll: true });
                }}
            >
                {multiple ? (
                    <div className="vq-combobox-multiple-content">
                        {multiple.selected.length > 0 && (
                            <SelectionTags
                                selectionSummary={selectionSummary}
                                selection={multiple}
                                disabled={disabled}
                                expanded={showSelected}
                                onRemove={(id) => {
                                    multiple.onRemove(id);
                                    input.current?.focus({ preventScroll: true });
                                }}
                                onShowSelected={() => {
                                    if (showSelected) closeMenu();
                                    else {
                                        setShowSelected(true);
                                        setActive(-1);
                                        changeOpen(true);
                                    }
                                    input.current?.focus({ preventScroll: true });
                                }}
                            />
                        )}
                        {searchInput}
                    </div>
                ) : (
                    <Tooltip
                        content={labelHint}
                        open={!open && !!labelHint && showLabelHint}
                        onOpenChange={(next) => setShowLabelHint(next && !open && !!labelHint)}
                        className="vq-combobox-tooltip"
                        disableHoverableContent
                    >
                        {searchInput}
                    </Tooltip>
                )}
                {fields && <OptionSummary columns={fields} format={selectionSummary} hiddenFromReader />}
                <button
                    type="button"
                    data-vq-icon-only=""
                    aria-label={toggleLabel}
                    disabled={disabled}
                    onClick={() => {
                        if (open) closeMenu();
                        else changeOpen(true);
                        input.current?.focus({ preventScroll: true });
                    }}
                >
                    <svg aria-hidden="true" width="16" height="16">
                        <use href={`${icons}#account-chevron`} />
                    </svg>
                </button>
            </div>
            {open &&
                (portal
                    ? createPortal(
                          <div
                              className="vq-workspace-combobox vq-agent-combobox vq-combobox-portal"
                              data-fit-content={fitPopupToContent || undefined}
                              style={{
                                  position: "fixed",
                                  left: bounds.left,
                                  width: fitPopupToContent ? "max-content" : bounds.width,
                                  minWidth: fitPopupToContent ? bounds.width : undefined,
                                  maxWidth: fitPopupToContent ? bounds.maxWidth : undefined,
                                  [bounds.top ? "bottom" : "top"]: bounds.edge,
                              }}
                          >
                              {menu}
                          </div>,
                          host.current?.closest('[role="dialog"]') ?? document.body,
                      )
                    : menu)}
        </div>
    );
}
