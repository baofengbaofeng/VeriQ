import { useId, type ComponentProps, type ReactNode } from "react";
import { Field, Input, Select } from "../../../components";
import { tx } from "../../../i18n/locale";

export function ConnectionInput({
    label,
    hint,
    ...props
}: ComponentProps<typeof Input> & { label: string; hint: string }) {
    const id = useId();
    return (
        <Field label={tx(label)} htmlFor={id} hint={tx(hint)} required={props.required}>
            <Input {...props} id={id} />
        </Field>
    );
}

export function ConnectionSelect({
    label,
    hint,
    value,
    onChange,
    disabled,
    children,
}: {
    label: string;
    hint: string;
    value: string;
    onChange?: (value: string) => void;
    disabled: boolean;
    children: ReactNode;
}) {
    const id = useId();
    return (
        <Field label={tx(label)} htmlFor={id} hint={tx(hint)} required>
            <Select
                id={id}
                value={value}
                onValueChange={(next) => onChange?.(next)}
                disabled={disabled}
                required
                escapeClosesSelectOnly
            >
                {children}
            </Select>
        </Field>
    );
}
