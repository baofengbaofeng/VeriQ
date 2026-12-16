/**
 * The resource value control reuses the admin dropdown styling and keyboard interaction; clearing still returns the
 * original empty value to the draft or form, without changing the contract field's value range.
 */

import { useId, type ComponentProps, type ReactNode } from "react";
import { Field, Select, SelectItem } from "../../components";

const optionPrefix = "value:";

/**
 * All options are encoded in one namespace, and even the empty option has a selectable internal value, avoiding
 * collisions with arbitrary resource identifiers entered by users.
 */
export function ResourceSelect({
    value,
    onValueChange,
    placeholder,
    ...props
}: Omit<ComponentProps<typeof Select>, "appearance" | "escapeClosesSelectOnly">) {
    return (
        <Select
            {...props}
            appearance="default-dropdown"
            escapeClosesSelectOnly
            value={value || !placeholder ? optionPrefix + value : ""}
            placeholder={placeholder}
            onValueChange={(selection) => onValueChange(selection.slice(optionPrefix.length))}
        />
    );
}

/**
 * Options pass only the internal prefix to Radix, preserving the original display label and disabled semantics
 * separately, so missing references can still echo by their old value.
 */
export function ResourceSelectItem({ value, ...props }: ComponentProps<typeof SelectItem>) {
    return <SelectItem {...props} value={optionPrefix + value} />;
}

/**
 * Editable resource forms explicitly associate labels with menu triggers; independent repeated items have their own
 * IDs while sharing the required and hint presentation.
 */
export function ResourceSelectField({
    label,
    hideLabel,
    hint,
    invalid,
    ...props
}: ComponentProps<typeof ResourceSelect> & {
    label: ReactNode;
    hideLabel?: boolean;
    hint?: string;
    invalid?: boolean;
}) {
    const id = useId();
    return (
        <Field label={label} htmlFor={id} hideLabel={hideLabel} required={props.required} hint={hint} invalid={invalid}>
            <ResourceSelect {...props} id={id} />
        </Field>
    );
}
