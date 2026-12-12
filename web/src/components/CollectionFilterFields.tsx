import { parseDate, type DateValue } from "@internationalized/date";
import { useState, type ComponentProps } from "react";
import {
    Button as CalendarButton,
    Calendar,
    CalendarCell,
    CalendarGrid,
    DateInput,
    DatePicker,
    DateSegment,
    Dialog,
    Group,
    Heading,
    I18nProvider,
    Popover,
} from "react-aria-components";
import { tx, useAppLocale } from "../i18n/locale";
import { SearchCombobox } from "./SearchCombobox";
import "./collection-filter-fields.css";

export function FilterMultiSelect<Value extends string>({
    id,
    label,
    value,
    choices,
    onChange,
    placeholder = tx("All"),
    ...control
}: {
    id: string;
    label: string;
    value: readonly Value[];
    choices: readonly (readonly [Value, string])[];
    onChange: (values: Value[]) => void;
    placeholder?: string;
} & Pick<
    ComponentProps<typeof SearchCombobox>,
    "aria-describedby" | "aria-invalid" | "disabled" | "onFocus" | "portal" | "required"
>) {
    const { language } = useAppLocale();
    const [search, setSearch] = useState("");
    const term = search.trim().toLocaleLowerCase(language);
    const options = choices
        .filter(([, text]) => text.toLocaleLowerCase(language).includes(term))
        .map(([id, label]) => ({ id, label }));
    return (
        <SearchCombobox
            {...control}
            id={id}
            value=""
            label={value.length ? "" : placeholder}
            placeholder={placeholder}
            toggleLabel={label}
            options={options}
            search={search}
            onSearch={setSearch}
            onReset={() => setSearch("")}
            onChange={(id) => {
                const choice = choices.find(([value]) => value === id);
                if (choice && !value.includes(choice[0])) onChange([...value, choice[0]]);
            }}
            multiple={{
                label,
                selected: choices
                    .filter(([id]) => value.includes(id))
                    .map(([id, label]) => ({ id, label, removeLabel: tx("Remove {{name}}", { name: label }) })),
                onRemove: (id) => onChange(value.filter((chosen) => chosen !== id)),
            }}
            busy={false}
            error={undefined}
            emptyLabel={tx("No matching options")}
            loadingLabel={tx("Loading VeriQ…")}
        />
    );
}

export function FilterDateRange({
    startDate,
    endDate,
    onStartChange,
    onEndChange,
    invalid = false,
    onFocus,
    label = tx("Date range"),
    startLabel = tx("Audit start date"),
    endLabel = tx("Audit end date"),
    calendarPlacement = "bottom end",
}: {
    startDate: string;
    endDate: string;
    onStartChange: (value: string) => void;
    onEndChange: (value: string) => void;
    invalid?: boolean;
    onFocus?: () => void;
    label?: string;
    startLabel?: string;
    endLabel?: string;
    calendarPlacement?: ComponentProps<typeof Popover>["placement"];
}) {
    const { language } = useAppLocale();
    return (
        <I18nProvider locale={language === "zh" ? "zh-CN" : "en-US"}>
            <fieldset className="vq-audit-dates" onFocus={onFocus}>
                <legend>{label}</legend>
                <div className="vq-audit-date-inputs">
                    <FilterDatePicker
                        label={startLabel}
                        calendarLabel={tx("Select audit start date")}
                        placement={calendarPlacement}
                        value={startDate ? parseDate(startDate) : null}
                        invalid={invalid}
                        onChange={(date) => onStartChange(date?.toString() ?? "")}
                    />
                    <FilterDatePicker
                        label={endLabel}
                        calendarLabel={tx("Select audit end date")}
                        placement={calendarPlacement}
                        value={endDate ? parseDate(endDate) : null}
                        invalid={invalid}
                        onChange={(date) => onEndChange(date?.toString() ?? "")}
                    />
                </div>
            </fieldset>
        </I18nProvider>
    );
}

function FilterDatePicker({
    label,
    calendarLabel,
    placement,
    value,
    invalid,
    onChange,
}: {
    label: string;
    calendarLabel: string;
    placement: ComponentProps<typeof Popover>["placement"];
    value: DateValue | null;
    invalid: boolean;
    onChange: (date: DateValue | null) => void;
}) {
    const [calendarHost, setCalendarHost] = useState<HTMLDivElement | null>(null);
    return (
        <DatePicker
            className="vq-audit-date-picker"
            aria-label={label}
            value={value}
            onChange={onChange}
            isInvalid={invalid}
            validationBehavior="aria"
            granularity="day"
        >
            <Group className="vq-audit-date-control">
                <DateInput>{(segment) => <DateSegment segment={segment} />}</DateInput>
                <CalendarButton type="button" className="vq-icon-button" aria-label={calendarLabel}>
                    <svg
                        aria-hidden="true"
                        width="16"
                        height="16"
                        viewBox="0 0 20 20"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                    >
                        <rect x="2.5" y="4.5" width="15" height="13" rx="2" />
                        <path d="M2.5 8.5h15M6.5 2.5v4m7-4v4" />
                    </svg>
                </CalendarButton>
            </Group>
            <div ref={setCalendarHost} />
            {calendarHost && (
                <Popover
                    className="vq-audit-calendar"
                    placement={placement}
                    UNSTABLE_portalContainer={calendarHost}
                    offset={4}
                >
                    <Dialog>
                        <Calendar>
                            <header>
                                <CalendarButton
                                    slot="previous"
                                    className="vq-icon-button"
                                    aria-label={tx("Previous month")}
                                >
                                    ‹
                                </CalendarButton>
                                <Heading />
                                <CalendarButton slot="next" className="vq-icon-button" aria-label={tx("Next month")}>
                                    ›
                                </CalendarButton>
                            </header>
                            <CalendarGrid>{(date) => <CalendarCell date={date} />}</CalendarGrid>
                        </Calendar>
                    </Dialog>
                </Popover>
            )}
        </DatePicker>
    );
}
