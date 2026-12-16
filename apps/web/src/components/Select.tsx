import { Tooltip, UuidText, compactUuidText } from "@veriq/ui";
/**
 * The Select component builds on Radix Select to provide accessible dropdown selection: triggers, popovers, and options
 * all preserve keyboard arrow-key, screen reader, and focus management semantics. It is used for form dropdowns and
 * for later migrating native selects such as language switching to the unified component library; style classes
 * uniformly use the vq-select prefix.
 */

import { Children, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import * as SelectPrimitive from "@radix-ui/react-select";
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
    disabled?: boolean;
    required?: boolean;
    escapeClosesSelectOnly?: boolean;
}) {
    const [open, setOpen] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);
    const content = useRef<HTMLDivElement>(null);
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
    const selectedUuid = value.match(/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/i)?.[0];
    const triggerButton = (
        <SelectPrimitive.Trigger
            ref={trigger}
            data-testid={testId}
            className="vq-select-trigger"
            data-appearance={appearance}
            data-size={size}
            id={id}
            aria-label={ariaLabel}
            aria-describedby={ariaDescribedBy}
            aria-invalid={ariaInvalid}
        >
            <SelectPrimitive.Value placeholder={placeholder} />
            <SelectPrimitive.Icon className="vq-select-icon" aria-hidden="true">
                ▾
            </SelectPrimitive.Icon>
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
            {selectedUuid ? <Tooltip content={selectedUuid}>{triggerButton}</Tooltip> : triggerButton}
            <SelectPrimitive.Portal>
                <SelectPrimitive.Content
                    ref={content}
                    className={surfaceClasses.filter(Boolean).join(" ")}
                    data-appearance={appearance}
                    data-size={size}
                    position="popper"
                    sideOffset={4}
                >
                    <SelectPrimitive.Viewport>{children}</SelectPrimitive.Viewport>
                </SelectPrimitive.Content>
            </SelectPrimitive.Portal>
        </SelectPrimitive.Root>
    );
}

/**
 * A single option follows Radix's selection and disabled semantics; the check mark is independent of the option text,
 * so the trigger copies only the corresponding text when showing the selected value.
 */
export function SelectItem({ value, children, disabled }: { value: string; children: ReactNode; disabled?: boolean }) {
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
    return compact ? <Tooltip content={label}>{item}</Tooltip> : item;
}
