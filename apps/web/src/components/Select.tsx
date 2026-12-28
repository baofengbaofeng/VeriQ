import { ChoiceTooltip, Tooltip, UuidText, compactUuidText } from "@veriq/ui";
/**
 * The Select component builds on Radix Select to provide accessible dropdown selection: triggers, popovers, and options
 * all preserve keyboard arrow-key, screen reader, and focus management semantics. It is used for form dropdowns and
 * for later migrating native selects such as language switching to the unified component library; style classes
 * uniformly use the vq-select prefix.
 */

import {
    Children,
    useLayoutEffect,
    useRef,
    useState,
    type ReactElement,
    type ReactNode,
    type CSSProperties,
} from "react";
import * as SelectPrimitive from "@radix-ui/react-select";
import { OptionSummary } from "./OptionSummary";
import { OptionGridHeader } from "./OptionGridHeader";
import icons from "../styles/admin-icons.svg?no-inline";

/**
 * The controlled dropdown passes the required requirement to Radix and lets the trigger preserve the caller-provided
 * label, field description, and admin console menu appearance.
 * A menu embedded in a drawer can consume its own exit-key event first, letting the outer dialog keep focus and the
 * unsaved draft.
 */
export function Select({
    value,
    onValueChange,
    placeholder,
    children,
    id,
    "data-testid": testId,
    "aria-label": ariaLabel,
    "aria-describedby": ariaDescribedBy,
    "aria-invalid": ariaInvalid,
    appearance,
    size,
    contentClassName,
    columnHeaders,
    selectedColumns,
    iconTrigger,
    disabled,
    required,
    escapeClosesSelectOnly,
}: {
    value: string;
    onValueChange: (value: string) => void;
    placeholder?: string;
    children: ReactNode;
    id?: string;
    "data-testid"?: string | undefined;
    "aria-label"?: string;
    "aria-describedby"?: string;
    "aria-invalid"?: boolean;
    appearance?: "default-dropdown";
    size?: "compact";
    contentClassName?: string;
    columnHeaders?: readonly string[];
    selectedColumns?: readonly string[];
    /**
     * An icon button with its own accessible name and current selection hint.
     */
    iconTrigger?: ReactElement;
    disabled?: boolean;
    required?: boolean;
    escapeClosesSelectOnly?: boolean;
}) {
    const [open, setOpen] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);
    const content = useRef<HTMLDivElement>(null);
    const columnCount = columnHeaders?.length;
    const gridStyle = columnCount ? ({ "--vq-option-fields": columnCount } as CSSProperties) : undefined;
    useLayoutEffect(() => {
        const button = trigger.current;
        const view = button?.ownerDocument.defaultView;
        if (!escapeClosesSelectOnly || !open || !view) return;
        // Consume the exit key belonging to the current menu before Radix's document capture listener; after closing,
        // Radix still returns focus to the trigger button.
        function closeSelect(event: KeyboardEvent) {
            const target = event.target;
            if (event.key !== "Escape" || !(target instanceof Node)) return;
            if (target !== button && !content.current?.contains(target)) return;
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
        }
        view.addEventListener("keydown", closeSelect, true);
        return () => view.removeEventListener("keydown", closeSelect, true);
    }, [escapeClosesSelectOnly, open]);
    const surfaceClasses = ["vq-select-content", appearance === "default-dropdown" && "vq-dropdown", contentClassName];
    const selectedHint =
        selectedColumns?.filter(Boolean).join(" · ") ?? value.match(/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/i)?.[0];
    const triggerButton = (
        <SelectPrimitive.Trigger
            ref={trigger}
            data-testid={testId}
            asChild={!!iconTrigger}
            className={iconTrigger ? undefined : "vq-select-trigger"}
            data-appearance={appearance}
            data-size={size}
            id={id}
            aria-label={ariaLabel}
            aria-describedby={ariaDescribedBy}
            aria-invalid={ariaInvalid}
        >
            {iconTrigger ?? (
                <>
                    <SelectPrimitive.Value placeholder={placeholder}>
                        {selectedColumns ? <OptionSummary columns={selectedColumns} /> : undefined}
                    </SelectPrimitive.Value>
                    <SelectPrimitive.Icon className="vq-select-icon" aria-hidden="true">
                        ▾
                    </SelectPrimitive.Icon>
                </>
            )}
        </SelectPrimitive.Trigger>
    );
    return (
        <SelectPrimitive.Root
            value={value}
            onValueChange={onValueChange}
            disabled={disabled}
            required={required}
            open={escapeClosesSelectOnly ? open : undefined}
            onOpenChange={escapeClosesSelectOnly ? setOpen : undefined}
        >
            {selectedHint && !iconTrigger ? (
                <Tooltip content={selectedHint} disableHoverableContent>
                    {triggerButton}
                </Tooltip>
            ) : (
                triggerButton
            )}
            <SelectPrimitive.Portal>
                <SelectPrimitive.Content
                    ref={content}
                    className={surfaceClasses.filter(Boolean).join(" ")}
                    data-appearance={appearance}
                    data-size={size}
                    position="popper"
                    sideOffset={4}
                    onCloseAutoFocus={(event) => {
                        // Selecting a value can add or remove the tooltip and replace the original trigger.
                        const button = trigger.current;
                        if (!button?.isConnected) return;
                        event.preventDefault();
                        button.focus({ preventScroll: true });
                    }}
                >
                    <SelectPrimitive.Viewport>
                        {columnHeaders ? (
                            <div data-option-columns={columnCount} style={gridStyle}>
                                <OptionGridHeader labels={columnHeaders} />
                                {children}
                            </div>
                        ) : (
                            children
                        )}
                    </SelectPrimitive.Viewport>
                </SelectPrimitive.Content>
            </SelectPrimitive.Portal>
        </SelectPrimitive.Root>
    );
}

/**
 * A single option follows Radix's selection and disabled semantics; the check mark is independent of the option text,
 * so the trigger copies only the corresponding text when showing the selected value.
 */
export function SelectItem({
    value,
    children,
    disabled,
    tooltip,
}: {
    value: string;
    children: ReactNode;
    disabled?: boolean;
    tooltip?: string;
}) {
    const parts = Children.toArray(children);
    const label = parts.every((part) => typeof part === "string" || typeof part === "number")
        ? parts.join("")
        : undefined;
    const compact = label !== undefined && compactUuidText(label) !== label;
    const item = (
        <SelectPrimitive.Item textValue={label} className="vq-select-item" value={value} disabled={disabled}>
            <SelectPrimitive.ItemText>
                {compact ? <UuidText withTooltip={false}>{label}</UuidText> : children}
            </SelectPrimitive.ItemText>
            <SelectPrimitive.ItemIndicator className="vq-dropdown-check" aria-hidden="true">
                <svg width="16" height="16" aria-hidden="true">
                    <use href={`${icons}#check`} />
                </svg>
            </SelectPrimitive.ItemIndicator>
        </SelectPrimitive.Item>
    );
    if (tooltip)
        return (
            <ChoiceTooltip content={tooltip} className="vq-combobox-tooltip">
                {item}
            </ChoiceTooltip>
        );
    return compact ? <ChoiceTooltip content={label}>{item}</ChoiceTooltip> : item;
}
