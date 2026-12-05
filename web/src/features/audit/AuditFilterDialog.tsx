import { useId, useState, type ComponentProps } from "react";
import { DialogActions } from "@veriq/ui";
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
import { Button, Field, Select, SelectItem } from "../../components";
import { FormDialog } from "../../components/FormDialog";
import { PagedSearchCombobox } from "../../components/PagedSearchCombobox";
import {
    getSystemAuditOptions,
    getWorkspaceAuditOptions,
    type GetWorkspaceAuditOutcome,
    type GetWorkspaceAuditSource,
} from "../../generated/control-client";
import { tx, useAppLocale } from "../../i18n/locale";
import type { PageQuery } from "../../lib/page-query";

export const auditSources = [
    ["domain", "Business operation"],
    ["cookie", "Web session"],
    ["oauth", "OAuth client"],
    ["device", "Runtime device"],
    ["service", "Service account"],
    ["mcp", "MCP"],
    ["anonymous", "Unauthenticated"],
    ["desktop", "Desktop local"],
    ["ui", "Browser interface"],
    ["cli", "CLI"],
] as const;
export const auditOutcomes = [
    ["success", "Succeeded"],
    ["failure", "Failed"],
    ["denied", "Denied"],
    ["aborted", "Aborted"],
] as const;

type AuditDate = Parameters<NonNullable<ComponentProps<typeof DatePicker>["onChange"]>>[0];
type OptionField = "workspace" | "actor";
export type AuditFilters = {
    workspaceId: string;
    actorId: string;
    startDate: AuditDate;
    endDate: AuditDate;
    source: GetWorkspaceAuditSource | "";
    outcome: GetWorkspaceAuditOutcome | "";
};
export const emptyAuditFilters: AuditFilters = {
    workspaceId: "",
    actorId: "",
    startDate: null,
    endDate: null,
    source: "",
    outcome: "",
};

export function AuditFilterDialog({
    identity,
    workspaceId,
    workspaceName,
    value,
    signal,
    onApply,
    onClose,
}: {
    identity: string;
    workspaceId?: string;
    workspaceName?: string;
    value: AuditFilters;
    signal?: AbortSignal;
    onApply: (value: AuditFilters) => void;
    onClose: () => void;
}) {
    const [draft, setDraft] = useState(value);
    const [invalidDates, setInvalidDates] = useState(false);
    const { language } = useAppLocale();
    const id = useId();
    function options(field: OptionField) {
        const selectedWorkspace = field === "actor" ? draft.workspaceId || undefined : undefined;
        function read(page: PageQuery, signal: AbortSignal) {
            return workspaceId
                ? getWorkspaceAuditOptions(workspaceId, { ...page, field }, { signal })
                : getSystemAuditOptions({ ...page, field, workspaceId: selectedWorkspace }, { signal });
        }
        return {
            queryKey: ["audit-options", identity, workspaceId, selectedWorkspace, field],
            read,
            readSelected: async (identifier: string, signal: AbortSignal) =>
                (await read({ q: identifier, size: 1 }, signal)).items.find((row) => row.id === identifier),
            signal,
            rowId: (row: { id: string }) => row.id,
            rowLabel: (row: { id: string; name: string | null }) => row.name || row.id,
            emptyOption: { label: tx("All"), when: "unfiltered" as const },
            loadingLabel: tx("Loading VeriQ…"),
            emptyLabel: tx("No matching audit options"),
        };
    }
    const workspaceOptions = options("workspace");
    function changeDate(field: "startDate" | "endDate", date: AuditDate) {
        setDraft((current) => ({ ...current, [field]: date }));
        setInvalidDates(false);
    }

    return (
        <FormDialog open onOpenChange={(open) => !open && onClose()} title={tx("Filter audit records")} size="large">
            <form
                className="vq-audit-filter-form"
                onSubmit={(event) => {
                    event.preventDefault();
                    if (draft.startDate && draft.endDate && draft.startDate.compare(draft.endDate) >= 0) {
                        setInvalidDates(true);
                        return;
                    }
                    onApply(draft);
                }}
            >
                <div className="vq-audit-filter-row">
                    <Field label={tx("Audit workspace")} htmlFor={`${id}-workspace`}>
                        <PagedSearchCombobox
                            {...workspaceOptions}
                            id={`${id}-workspace`}
                            value={workspaceId ?? draft.workspaceId}
                            disabled={Boolean(workspaceId)}
                            enabled={!workspaceId}
                            readSelected={workspaceName ? undefined : workspaceOptions.readSelected}
                            fallbackLabel={workspaceName || workspaceId || draft.workspaceId || tx("All")}
                            placeholder={tx("Search Workspaces")}
                            toggleLabel={tx("Select Workspace")}
                            onChange={(workspaceId) =>
                                setDraft((current) =>
                                    current.workspaceId === workspaceId
                                        ? current
                                        : { ...current, workspaceId, actorId: "" },
                                )
                            }
                        />
                    </Field>
                    <Field label={tx("Audit filter actor")} htmlFor={`${id}-actor`}>
                        <PagedSearchCombobox
                            {...options("actor")}
                            key={draft.workspaceId}
                            id={`${id}-actor`}
                            value={draft.actorId}
                            fallbackLabel={draft.actorId || tx("All")}
                            placeholder={tx("Search audit actors")}
                            toggleLabel={tx("Select audit actor")}
                            onChange={(actorId) => setDraft((current) => ({ ...current, actorId }))}
                        />
                    </Field>
                </div>
                <I18nProvider locale={language === "zh" ? "zh-CN" : "en-US"}>
                    <fieldset className="vq-audit-dates" onFocus={() => setInvalidDates(false)}>
                        <legend>{tx("Audit date range (UTC)")}</legend>
                        <div className="vq-audit-date-inputs">
                            <AuditDatePicker
                                label={tx("Audit start date")}
                                calendarLabel={tx("Select audit start date")}
                                value={draft.startDate}
                                invalid={invalidDates}
                                onChange={(date) => changeDate("startDate", date)}
                            />
                            <AuditDatePicker
                                label={tx("Audit end date")}
                                calendarLabel={tx("Select audit end date")}
                                value={draft.endDate}
                                invalid={invalidDates}
                                onChange={(date) => changeDate("endDate", date)}
                            />
                        </div>
                    </fieldset>
                </I18nProvider>
                <div className="vq-audit-filter-row">
                    <Field label={tx("Source")} htmlFor={`${id}-source`}>
                        <Select
                            id={`${id}-source`}
                            value={draft.source || "all"}
                            appearance="default-dropdown"
                            escapeClosesSelectOnly
                            onValueChange={(source) =>
                                setDraft((current) => ({
                                    ...current,
                                    source: source === "all" ? "" : (source as AuditFilters["source"]),
                                }))
                            }
                        >
                            <SelectItem value="all">{tx("All")}</SelectItem>
                            {auditSources.map(([code, label]) => (
                                <SelectItem key={code} value={code}>
                                    {tx(label)}
                                </SelectItem>
                            ))}
                        </Select>
                    </Field>
                    <Field label={tx("Outcome")} htmlFor={`${id}-outcome`}>
                        <Select
                            id={`${id}-outcome`}
                            value={draft.outcome || "all"}
                            appearance="default-dropdown"
                            escapeClosesSelectOnly
                            onValueChange={(outcome) =>
                                setDraft((current) => ({
                                    ...current,
                                    outcome: outcome === "all" ? "" : (outcome as AuditFilters["outcome"]),
                                }))
                            }
                        >
                            <SelectItem value="all">{tx("All")}</SelectItem>
                            {auditOutcomes.map(([code, label]) => (
                                <SelectItem key={code} value={code}>
                                    {tx(label)}
                                </SelectItem>
                            ))}
                        </Select>
                    </Field>
                </div>
                <DialogActions>
                    {(draft.startDate || draft.endDate) && (
                        <Button
                            tone="ghost"
                            onClick={() => {
                                setDraft((current) => ({ ...current, startDate: null, endDate: null }));
                                setInvalidDates(false);
                            }}
                        >
                            {tx("Clear dates")}
                        </Button>
                    )}
                    <Button tone="secondary" onClick={onClose}>
                        {tx("Cancel")}
                    </Button>
                    <Button type="submit">{tx("Apply filters")}</Button>
                </DialogActions>
            </form>
        </FormDialog>
    );
}

function AuditDatePicker({
    label,
    calendarLabel,
    value,
    invalid,
    onChange,
}: {
    label: string;
    calendarLabel: string;
    value: AuditDate;
    invalid: boolean;
    onChange: (date: AuditDate) => void;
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
                    placement="bottom end"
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
