import { parseDate, parseDateTime, today, toCalendarDateTime, type DateValue } from "@internationalized/date";
import { useRef, useState, type ComponentProps } from "react";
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
    Label,
    Popover,
} from "react-aria-components";
import { useDisplayTimeZone } from "../i18n/display-time-zone";
import timeZoneRegions from "../i18n/time-zone-regions.json";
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
    granularity = "day",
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
    invalid?: boolean | { start: boolean; end: boolean };
    granularity?: "day" | "minute";
    onFocus?: () => void;
    label?: string;
    startLabel?: string;
    endLabel?: string;
    calendarPlacement?: ComponentProps<typeof Popover>["placement"];
}) {
    const { language } = useAppLocale();
    const parse = granularity === "minute" ? parseDateTime : parseDate;
    return (
        <I18nProvider locale={language === "zh" ? "zh-CN" : "en-US"}>
            <fieldset className="vq-audit-dates" onFocus={onFocus}>
                <legend>{label}</legend>
                <div className="vq-audit-date-inputs">
                    <FilterDatePicker
                        label={startLabel}
                        calendarLabel={tx("Select audit start date")}
                        placement={calendarPlacement}
                        value={startDate ? parse(startDate) : null}
                        granularity={granularity}
                        invalid={typeof invalid === "boolean" ? invalid : invalid.start}
                        onChange={(date) => onStartChange(date?.toString() ?? "")}
                    />
                    <FilterDatePicker
                        label={endLabel}
                        calendarLabel={tx("Select audit end date")}
                        placement={calendarPlacement}
                        value={endDate ? parse(endDate) : null}
                        granularity={granularity}
                        invalid={typeof invalid === "boolean" ? invalid : invalid.end}
                        onChange={(date) => onEndChange(date?.toString() ?? "")}
                    />
                </div>
            </fieldset>
        </I18nProvider>
    );
}

// Public-domain IANA tzdb 2026f zone.tab plus Intl aliases. A UTC offset alone cannot identify a region.
const regions: Record<string, string> = timeZoneRegions;

function dateInputLocale(timeZone: string) {
    const region = regions[timeZone];
    if (!region) return "en-CA-u-hc-h23";
    // Keep the region explicit. Some engines resolve en-Latn-GB to US formatting.
    const { language } = new Intl.Locale(`und-${region}`).maximize();
    return `${language}-${region}-u-ca-gregory-nu-latn`;
}

function segmentText(segment: ComponentProps<typeof DateSegment>["segment"], twelveHour: boolean) {
    if (segment.type === "literal") return segment.text.replace(/[,،]\s*/u, " ");
    if (!segment.isPlaceholder) return segment.text;
    switch (segment.type) {
        case "year":
            return "YYYY";
        case "month":
            return "MM";
        case "day":
            return "DD";
        case "hour":
            return twelveHour ? "hh" : "HH";
        case "minute":
            return "mm";
        default:
            return segment.text;
    }
}

function FilterDatePicker({
    granularity,
    label,
    calendarLabel,
    placement,
    value,
    invalid,
    onChange,
}: {
    granularity: "day" | "minute";
    label: string;
    calendarLabel: string;
    placement: ComponentProps<typeof Popover>["placement"];
    value: DateValue | null;
    invalid: boolean;
    onChange: (date: DateValue | null) => void;
}) {
    const timeZone = useDisplayTimeZone();
    const { language } = useAppLocale();
    const currentDay = today(timeZone);
    const withTime = granularity === "minute";
    const locale = dateInputLocale(timeZone);
    const twelveHour = withTime && new Intl.DateTimeFormat(locale, { hour: "numeric" }).resolvedOptions().hour12;
    const [calendarHost, setCalendarHost] = useState<HTMLDivElement | null>(null);
    const calendarTrigger = useRef<HTMLButtonElement>(null);
    const [calendarPlacement, setCalendarPlacement] = useState(placement);
    return (
        <DatePicker
            className="vq-audit-date-picker"
            onOpenChange={(open) => {
                if (open) {
                    // The focus trap keeps this popover inside the scrollable dialog. The viewport alone
                    // does not describe the visible space around a date picker near the dialog footer.
                    const trigger = calendarTrigger.current;
                    const bounds = trigger?.closest('[role="dialog"]')?.getBoundingClientRect();
                    if (trigger && bounds) {
                        const rect = trigger.getBoundingClientRect();
                        const above = rect.top - Math.max(0, bounds.top);
                        const below = Math.min(window.innerHeight, bounds.bottom) - rect.bottom;
                        setCalendarPlacement(above > below ? "top end" : "bottom end");
                    } else setCalendarPlacement(placement);
                    return;
                }
                // The parent focus trap moves focus to its surface as the calendar unmounts.
                // Keep an explicit selection elsewhere in the form intact.
                const trigger = calendarTrigger.current;
                requestAnimationFrame(() => {
                    if (!trigger?.isConnected || trigger.getAttribute("aria-expanded") === "true") return;
                    const { activeElement, body } = trigger.ownerDocument;
                    if (activeElement === body || activeElement === trigger.closest('[role="dialog"]')) {
                        trigger.focus({ preventScroll: true });
                    }
                });
            }}
            aria-label={withTime ? undefined : label}
            value={value}
            onChange={onChange}
            isInvalid={invalid}
            validationBehavior="aria"
            granularity={granularity}
            shouldForceLeadingZeros
            placeholderValue={withTime ? toCalendarDateTime(currentDay) : currentDay}
        >
            {withTime && <Label>{label}</Label>}
            <Group className="vq-audit-date-control">
                <I18nProvider locale={locale}>
                    <DateInput>
                        {(segment) => (
                            <I18nProvider locale={language === "zh" ? "zh-CN" : "en-US"}>
                                <DateSegment segment={segment}>{segmentText(segment, !!twelveHour)}</DateSegment>
                            </I18nProvider>
                        )}
                    </DateInput>
                </I18nProvider>
                <CalendarButton
                    ref={calendarTrigger}
                    type="button"
                    className="vq-icon-button"
                    aria-label={calendarLabel}
                >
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
                    placement={calendarPlacement}
                    UNSTABLE_portalContainer={calendarHost}
                    offset={4}
                >
                    <Dialog aria-label={calendarLabel}>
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
                            <CalendarGrid>
                                {(date) => (
                                    <CalendarCell
                                        date={date}
                                        render={(props, { isToday }) => {
                                            // React Aria uses the browser zone for date-only cells.
                                            const current = currentDay.compare(date) === 0;
                                            if (current === isToday) return <div {...props} />;
                                            // Keep React Aria's button role, focus and keyboard handlers.
                                            const dayProps = {
                                                ...props,
                                                "data-today": current || undefined,
                                                "aria-current": current ? ("date" as const) : undefined,
                                                "aria-label": date.toDate(timeZone).toLocaleDateString(language, {
                                                    timeZone,
                                                    dateStyle: "full",
                                                }),
                                            };
                                            return <div {...dayProps} />;
                                        }}
                                    />
                                )}
                            </CalendarGrid>
                        </Calendar>
                    </Dialog>
                </Popover>
            )}
        </DatePicker>
    );
}
