import { useId, type ReactNode } from "react";
import { NavigationIcon as Icon } from "./NavigationIcon";

/**
 * The owner supplies authorized destinations and controls disclosure independently of routing.
 */
export function NavigationGroup({
    label,
    icon,
    current,
    collapsed = false,
    open,
    onToggle,
    children,
}: {
    label: string;
    icon: string;
    current: boolean;
    collapsed?: boolean;
    open: boolean;
    onToggle: () => void;
    children: ReactNode;
}) {
    const id = useId();
    return (
        <div className="vq-nav-group">
            {!collapsed && (
                <button
                    type="button"
                    className="vq-nav-item"
                    data-current={current || undefined}
                    aria-label={label}
                    aria-expanded={open}
                    aria-controls={id}
                    onClick={onToggle}
                >
                    <Icon name={icon} />
                    <span>{label}</span>
                    <Icon name="chevron" />
                </button>
            )}
            <div className="vq-nav-children" id={id} hidden={!open && !collapsed}>
                {children}
            </div>
        </div>
    );
}
