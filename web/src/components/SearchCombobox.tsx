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
    type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import icons from "../styles/admin-icons.svg?no-inline";
import { tx } from "../i18n/locale";
import "./search-combobox.css";

type Option = { id: string; label: string; disabled?: boolean };
export function SearchCombobox({
    id,
    value,
    label,
    options,
    search,
    onSearch,
    onReset,
    onOpenChange,
    portal = false,
    onChange,
    more,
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
    "aria-describedby": describedBy,
}: {
    id: string;
    value: string;
    label: string;
    options: Option[];
    search: string;
    onSearch: (value: string) => void;
    onReset: () => void;
    onOpenChange?: (open: boolean) => void;
    portal?: boolean;
    onChange: (value: string) => void;
    more?: boolean;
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
    "aria-describedby"?: string;
}) {
    const host = useRef<HTMLDivElement>(null);
    const input = useRef<HTMLInputElement>(null);
    const popup = useRef<HTMLDivElement>(null);
    const listId = useId();
    const [open, setOpen] = useState(false);
    const [active, setActive] = useState(-1);
    const [keyboard, setKeyboard] = useState(false);
    const [bounds, setBounds] = useState({ top: false, height: 256, left: 0, edge: 0, width: 240 });
    const callbacks = useRef({ onOpenChange, onReset });
    callbacks.current = { onOpenChange, onReset };
    const changeOpen = useCallback((next: boolean) => {
        setOpen(next);
        callbacks.current.onOpenChange?.(next);
    }, []);
    const option = options[active];
    const closeMenu = useCallback(() => {
        changeOpen(false);
        callbacks.current.onReset();
        setActive(-1);
    }, [changeOpen]);
    function choose(item: (typeof options)[number]) {
        if (disabled || item.disabled) return;
        onChange(item.id);
        closeMenu();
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
            const width = Math.min(Math.max(anchor.width, 240), window.innerWidth - 24);
            setBounds({
                top,
                height: Math.max(80, Math.min(360, top ? above : below)),
                width,
                left: Math.max(12, Math.min(anchor.left, window.innerWidth - width - 12)) - (reference?.left ?? 0),
                edge: top
                    ? (reference?.bottom ?? window.innerHeight) - anchor.top + 6
                    : anchor.bottom - (reference?.top ?? 0) + 6,
            });
        }
        position();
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
            window.removeEventListener("keydown", handleEscape, true);
            window.removeEventListener("scroll", position, true);
            window.removeEventListener("resize", position);
        };
    }, [open, portal, closeMenu]);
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
            data-side={bounds.top ? "top" : "bottom"}
            style={{ maxHeight: bounds.height }}
        >
            <div id={listId} role="listbox" aria-labelledby={id} aria-busy={busy}>
                {options.map((item, index) => (
                    <div
                        key={item.id}
                        id={`${listId}-${index}`}
                        role="option"
                        tabIndex={-1}
                        aria-selected={item.id === value}
                        aria-disabled={item.disabled || undefined}
                        data-highlighted={index === active || undefined}
                        data-keyboard={keyboard || undefined}
                        className="vq-workspace-combobox-option"
                        title={item.label}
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
                        <span>{item.label}</span>
                        {item.id === value && (
                            <svg aria-hidden="true" width="14" height="14">
                                <use href={`${icons}#check`} />
                            </svg>
                        )}
                    </div>
                ))}
            </div>
            {!busy && !error && options.length === 0 && (
                <div className="vq-workspace-combobox-status">{emptyLabel}</div>
            )}
            {busy && (
                <div className="vq-workspace-combobox-status" role="status">
                    {loadingLabel}
                </div>
            )}
            {errorContent}
            {(more || less) && (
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
                            disabled={busy || !!error}
                            onClick={() => {
                                onMore?.();
                                input.current?.focus({ preventScroll: true });
                            }}
                        >
                            {tx("Load more")}
                        </button>
                    )}
                </div>
            )}
        </div>
    );
    return (
        <div ref={host} className="vq-workspace-combobox vq-agent-combobox" data-vq-combobox-open={open || undefined}>
            <div className="vq-workspace-picker" data-state={open ? "open" : "closed"}>
                <input
                    ref={input}
                    id={id}
                    role="combobox"
                    aria-label={required ? undefined : toggleLabel}
                    aria-required={required || undefined}
                    aria-describedby={describedBy}
                    aria-haspopup="listbox"
                    aria-expanded={open}
                    aria-controls={open ? listId : undefined}
                    aria-autocomplete="list"
                    aria-activedescendant={open && option ? `${listId}-${active}` : undefined}
                    disabled={disabled}
                    value={open ? search : label}
                    title={label}
                    placeholder={placeholder}
                    autoComplete="off"
                    maxLength={254}
                    onFocus={(event) => {
                        if (!open) event.currentTarget.select();
                    }}
                    onClick={() => changeOpen(true)}
                    onChange={(event) => {
                        onSearch(event.target.value);
                        setActive(-1);
                        changeOpen(true);
                    }}
                    onKeyDown={navigate}
                />
                <button
                    type="button"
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
                              style={{
                                  position: "fixed",
                                  left: bounds.left,
                                  width: bounds.width,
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
