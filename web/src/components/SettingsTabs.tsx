/**
 * The settings page's horizontal navigation and the authentication section's vertical navigation share manual
 * activation rules: arrow keys move focus, and only Enter, Space, or a click shows the corresponding panel.
 */
import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import icons from "../styles/admin-icons.svg?no-inline";

/**
 * The tab list keeps a single Tab stop; after leaving the list, focus returns to the currently selected tab; arrow
 * keys only handle movement along this list's orientation.
 * The same prefix associates each button with a panel rendered by the caller, so the outer and inner lists can be
 * navigated independently.
 */
export function SettingsTabList<T extends string>({
    tabs,
    selected,
    prefix,
    activate,
    label,
    className,
    orientation = "horizontal",
}: {
    tabs: ReadonlyArray<{ id: T; label: ReactNode; icon?: string }>;
    selected: T;
    prefix: string;
    activate: (tab: T) => void;
    label: string;
    className: string;
    orientation?: "horizontal" | "vertical";
}) {
    const list = useRef<HTMLDivElement>(null);
    const [focused, setFocused] = useState<T>();
    function move(event: KeyboardEvent<HTMLButtonElement>, index: number) {
        const count = tabs.length;
        const previous = orientation === "vertical" ? "ArrowUp" : "ArrowLeft";
        const following = orientation === "vertical" ? "ArrowDown" : "ArrowRight";
        const next = {
            [previous]: (index + count - 1) % count,
            [following]: (index + 1) % count,
            Home: 0,
            End: count - 1,
        };
        if (!Object.hasOwn(next, event.key)) return;
        event.preventDefault();
        list.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next[event.key]]?.focus();
    }
    return (
        <div
            className={className}
            role="tablist"
            aria-label={label}
            aria-orientation={orientation}
            ref={list}
            onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) setFocused(undefined);
            }}
        >
            {tabs.map(({ id, label, icon }, index) => (
                <button
                    type="button"
                    key={id}
                    role="tab"
                    id={`${prefix}-${id}-tab`}
                    aria-selected={selected === id}
                    aria-controls={`${prefix}-${id}-panel`}
                    tabIndex={(focused ?? selected) === id ? 0 : -1}
                    onFocus={() => setFocused(id)}
                    onKeyDown={(e) => move(e, index)}
                    onClick={() => activate(id)}
                >
                    {icon && (
                        <svg aria-hidden="true" width="16" height="16">
                            <use href={`${icons}#${icon}`} />
                        </svg>
                    )}
                    {label}
                </button>
            ))}
        </div>
    );
}

/**
 * Each tab is associated with a stable panel node; a panel seen by a read-only member may have no buttons, but it can
 * still be entered with Tab to read the first line of content.
 */
export function SettingsPanel({
    tab,
    prefix,
    selected,
    className,
    children,
}: {
    tab: string;
    prefix: string;
    selected: string;
    className?: string;
    children: ReactNode;
}) {
    return (
        <div
            className={className}
            role="tabpanel"
            // biome-ignore lint/a11y/noNoninteractiveTabindex: Read-only panels without controls must be Tab-reachable.
            tabIndex={0}
            hidden={tab !== selected}
            id={`${prefix}-${tab}-panel`}
            aria-labelledby={`${prefix}-${tab}-tab`}
        >
            {children}
        </div>
    );
}
