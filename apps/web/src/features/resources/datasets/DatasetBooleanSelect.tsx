import { Select, SelectItem } from "../../../components/Select";

export function DatasetBooleanSelect({
    id,
    "aria-describedby": describedBy,
    label,
    value,
    disabled,
    onChange,
}: {
    id?: string;
    "aria-describedby"?: string;
    label: string;
    value: boolean;
    disabled: boolean;
    onChange: (value: boolean) => void;
}) {
    return (
        <Select
            id={id}
            aria-describedby={describedBy}
            aria-label={label}
            appearance="default-dropdown"
            escapeClosesSelectOnly
            disabled={disabled}
            value={String(value)}
            onValueChange={(next) => onChange(next === "true")}
        >
            <SelectItem value="true">True</SelectItem>
            <SelectItem value="false">False</SelectItem>
        </Select>
    );
}
