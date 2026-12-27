import { keyedItems } from "../../components/keyed-items";
import { useLocalSort } from "../../components/table-sort";
import { UuidText } from "@veriq/ui";
import { createContext, memo, useContext, useLayoutEffect, useState } from "react";
import { Button, Dialog, DialogTrigger, Heading, OverlayArrow, Popover } from "react-aria-components";
import { useTranslation } from "react-i18next";
import { StatusTag, type StatusTone } from "../../components/StatusTag";
import { DetailTable } from "../../components/DetailTable";
import { TableActionCell } from "../../components/TableActions";
import { Tooltip } from "../../components/Tooltip";
import { DataTable, Table, TableBody, TableStateCell, TableViewport } from "../../components/table-view";
import { useTableTimestamp } from "../../i18n/display-time-zone";
import { tx } from "../../i18n/locale";
import icons from "../../styles/admin-icons.svg?no-inline";
import type { ReportDisplay, ReportEvent } from "./adapters";
import { reportI18n } from "./i18n";

function eventObject(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
}

const eventTones: Readonly<Record<string, StatusTone | undefined>> = {
    PASSED: "success",
    FAILED: "danger",
    ERROR: "danger",
    WARN: "warning",
};
const severityTones: Readonly<Record<string, StatusTone | undefined>> = {
    BLOCK: "danger",
    CONTINUE_FAIL: "danger",
    WARN: "warning",
};
const fieldColumns = ["duration", "severity", "basis", "expected", "actual", "eventErrorCode"] as const;
const columnCount = 6 + fieldColumns.length;
const requestFields = [
    ["method", "observerRequestMethod"],
    ["status", "observerRequestStatus"],
    ["path", "observerRequestPath"],
    ["requestId", "observerRequestId"],
] as const;

export const AttemptDrawerDismissal = createContext<(() => void) | undefined>(undefined);

function RequestCorrelation({
    payload,
    redacted,
    rule,
}: {
    payload: Record<string, unknown>;
    redacted: boolean;
    rule?: string;
}) {
    const { t } = useTranslation("reports", { i18n: reportI18n });
    // Keep the popover inside the attempt drawer's focus scope so Escape only dismisses the topmost dialog.
    const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
    const drawer = trigger?.closest<HTMLElement>("[data-vq-dialog]") ?? undefined;
    const dismissAttempt = useContext(AttemptDrawerDismissal);
    const [focused, setFocused] = useState(false);
    const [hint, setHint] = useState(false);
    useLayoutEffect(() => {
        if (!focused || !trigger || !dismissAttempt) return;
        // During focus restoration Radix can still be switching the active Escape listener
        // between the sheet and the tooltip. Resolve each press against the visible layer.
        const onEscape = (event: KeyboardEvent) => {
            if (event.key !== "Escape" || event.defaultPrevented || event.target !== trigger) return;
            if (trigger.getAttribute("aria-expanded") === "true") return;
            if (!hint && document.querySelector('[role="tooltip"]')) return;
            event.stopPropagation();
            if (event.repeat || event.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            if (hint) setHint(false);
            else if (event.isTrusted) dismissAttempt();
        };
        window.addEventListener("keydown", onEscape, true);
        return () => window.removeEventListener("keydown", onEscape, true);
    }, [focused, trigger, dismissAttempt, hint]);
    const requests = (Array.isArray(payload.requests) ? payload.requests : [])
        .map((item) => {
            const request = eventObject(item);
            const details = requestFields.flatMap(([key, label]) => {
                const value = request[key];
                return (typeof value === "string" && value.trim()) ||
                    (key === "status" && typeof value === "number" && Number.isFinite(value))
                    ? [{ key, label, value: String(value) }]
                    : [];
            });
            return { id: typeof request.requestId === "string" ? request.requestId : "", details };
        })
        .filter(({ details }) => details.length > 0);
    const { matchedCount, windowMode, ambiguous } = payload;
    const fields = (
        [
            ["observerRule", rule],
            ["observerCount", typeof matchedCount === "number" ? matchedCount : undefined],
            [
                "observerWindow",
                typeof windowMode === "string"
                    ? t(`observerWindows.${windowMode}`, { defaultValue: windowMode })
                    : undefined,
            ],
            [
                "observerMatch",
                typeof ambiguous === "boolean" ? t(ambiguous ? "observerAmbiguous" : "observerClear") : undefined,
            ],
        ] as const
    ).filter(([, value]) => value !== undefined);
    return (
        <DialogTrigger
            onOpenChange={(open) => {
                if (open || !drawer || !trigger) return;
                requestAnimationFrame(() => {
                    if (trigger.isConnected && document.activeElement === drawer)
                        trigger.focus({ preventScroll: true });
                });
            }}
        >
            <Tooltip content={t("viewObserver")} open={hint} onOpenChange={setHint}>
                <Button
                    ref={setTrigger}
                    onFocusChange={setFocused}
                    aria-label={t("viewObserver")}
                    className="vq-btn vq-btn-secondary vq-icon-button"
                >
                    <svg aria-hidden="true" width="16" height="16">
                        <use href={`${icons}#view`} />
                    </svg>
                </Button>
            </Tooltip>
            <Popover
                className="report-request-popover"
                placement={drawer ? "top end" : "top"}
                offset={8}
                UNSTABLE_portalContainer={drawer}
            >
                <OverlayArrow className="report-request-arrow" />
                <Dialog className="report-request-dialog">
                    <Heading level={2} slot="title">
                        {t("requests")}
                    </Heading>
                    {fields.length > 0 && (
                        <DetailTable
                            label={t("requests")}
                            fields={fields.map(([field, value]) => ({ label: t(field), value }))}
                        />
                    )}
                    {requests.length > 0 && (
                        <section className="report-matched-requests" aria-label={t("observerRequests")}>
                            <h3>{t("observerRequests")}</h3>
                            <ol>
                                {keyedItems(requests, ({ id, details }) => id || JSON.stringify(details)).map(
                                    ({ item: { details }, key }) => (
                                        <li key={key}>
                                            <dl className="report-matched-request">
                                                {details.map(({ key, label, value }) => (
                                                    <div key={key} data-request-field={key}>
                                                        <dt>{t(label)}</dt>
                                                        <dd>
                                                            <code>{value}</code>
                                                        </dd>
                                                    </div>
                                                ))}
                                            </dl>
                                        </li>
                                    ),
                                )}
                            </ol>
                        </section>
                    )}
                    {redacted && <span>{t("withheld")}</span>}
                    {!fields.length && !requests.length && !redacted && <p>{t("noResult")}</p>}
                </Dialog>
            </Popover>
        </DialogTrigger>
    );
}

/**
 * Opening a sibling evidence drawer must not rebuild an unchanged timeline of thousands of rows.
 */
export const DiagnosticAttemptEvents = memo(function DiagnosticAttemptEvents({
    events,
    display,
    busy,
}: {
    events: readonly ReportEvent[];
    display?: ReportDisplay["display"];
    busy: boolean;
}) {
    const { t } = useTranslation("reports", { i18n: reportI18n });
    const timestamp = useTableTimestamp();
    const steps = new Map(display?.steps.map((step) => [step.id, step]));
    const local = useLocalSort("events", events, {
        sequence: (event) => event.sequence,
        time: (event) => Date.parse(event.timestamp),
        type: (event) => event.type,
        status: (event) => {
            const value = eventObject(event.payload);
            return String(value.status ?? value.outcome ?? value.phase ?? value.cleanupStatus ?? "");
        },
        severity: (event) => {
            const value = eventObject(event.payload).severity;
            return typeof value === "string" ? value : undefined;
        },
        duration: (event) => {
            const value = eventObject(event.payload).durationMs;
            return typeof value === "number" ? value : undefined;
        },
    });
    const table = (
        <TableViewport pinEdges={false}>
            <Table
                appearance="standard"
                numberRows={false}
                className="report-event-table"
                aria-label={t("steps")}
                aria-busy={busy}
            >
                <thead>
                    <tr>
                        {local.header("sequence", t("eventSequence"), "vq-table-sequence")}
                        {local.header("time", t("eventTime"))}
                        {local.header("type", t("eventType"), "vq-table-compact vq-table-start")}
                        <th scope="col">{t("eventTarget")}</th>
                        {local.header("status", tx("Status"))}
                        {fieldColumns.map((column) =>
                            column === "duration" || column === "severity" ? (
                                local.header(
                                    column,
                                    t(column),
                                    column === "duration"
                                        ? "vq-table-center report-event-duration"
                                        : "vq-table-center vq-table-compact",
                                )
                            ) : (
                                <th key={column} scope="col">
                                    {t(column)}
                                </th>
                            ),
                        )}
                        <th scope="col" className="vq-table-action-column">
                            {t("requests")}
                        </th>
                    </tr>
                </thead>
                <TableBody columns={columnCount} loading={busy && !events.length}>
                    {local.ordered.map((event) => {
                        const payload = eventObject(event.payload);
                        const step = event.stepId ? steps.get(event.stepId) : undefined;
                        const assertion = step?.assertions.find(({ id }) => id === event.assertionId);
                        const observer = step?.observers.find(({ id }) => id === payload.observerId);
                        const path = step?.sourcePath.split("/");
                        const phase =
                            path?.[1] === "prepare"
                                ? t("setupPhase")
                                : path?.[1] === "steps"
                                  ? t("mainPhase")
                                  : path?.[1] === "cleanup"
                                    ? [t("cleanup"), path[2]].join(" ")
                                    : undefined;
                        const stage = assertion?.sourcePath.split("/").at(-2);
                        const target = [
                            phase,
                            step?.parentId,
                            step?.sourceId ?? event.stepId,
                            event.type === "STEP_STARTED" || event.type === "STEP_FINISHED" ? step?.action : undefined,
                            stage === "before"
                                ? t("beforeCheck")
                                : stage === "after"
                                  ? t("afterCheck")
                                  : stage === "responseAssertions"
                                    ? t("responseCheck")
                                    : undefined,
                            assertion
                                ? [assertion.sourceId, assertion.type, assertion.operator].filter(Boolean).join(" ")
                                : event.assertionId,
                            observer?.id ?? payload.observerId,
                        ].filter((value): value is string => typeof value === "string");
                        const state = payload.status ?? payload.outcome ?? payload.phase ?? payload.cleanupStatus;
                        const isAssertion = event.type === "ASSERTION_RESULT";
                        const isObserver = event.type === "OBSERVER_RESULT";
                        const redacted = !event.valuesAvailable || payload.withheld === true;
                        const actual = eventObject(payload.actual);
                        const sample = eventObject(payload.sample);
                        const expected = "expected" in payload ? <pre>{JSON.stringify(payload.expected)}</pre> : null;
                        const observed =
                            actual.present === false ? (
                                t("missing")
                            ) : "value" in actual ? (
                                <pre>{JSON.stringify(actual.value)}</pre>
                            ) : null;
                        return (
                            <tr key={event.sequence}>
                                <td className="vq-table-sequence">{event.sequence}</td>
                                <td>
                                    <time dateTime={event.timestamp}>{timestamp(event.timestamp)}</time>
                                </td>
                                <td>{t(`eventTypes.${event.type}`, { defaultValue: t("unknownEvent") })}</td>
                                <td>
                                    <span data-vq-identifier>
                                        <UuidText>{target.join(" · ")}</UuidText>
                                    </span>
                                    {redacted && !isAssertion && !isObserver && (
                                        <small className="report-event-note">
                                            {target.length > 0 && " · "}
                                            {t("withheld")}
                                        </small>
                                    )}
                                </td>
                                <td>
                                    {typeof state === "string" ? (
                                        <StatusTag tone={eventTones[state]}>
                                            {t(`status.${state}`, { defaultValue: state })}
                                        </StatusTag>
                                    ) : null}
                                </td>
                                <td>
                                    {typeof payload.durationMs === "number" && (
                                        <span className="report-duration-pill">
                                            <span>{payload.durationMs}</span>{" "}
                                            <span className="report-duration-unit">ms</span>
                                        </span>
                                    )}
                                </td>
                                <td>
                                    {typeof payload.severity === "string" && (
                                        <StatusTag tone={severityTones[payload.severity]}>
                                            {t(`severityLabel.${payload.severity}`, {
                                                defaultValue: payload.severity,
                                            })}
                                        </StatusTag>
                                    )}
                                </td>
                                <td>
                                    {typeof payload.expectedSource === "string" && payload.expectedSource}
                                    {sample.policy === "LIVE_PER_PHASE" && sample.replayable === false && (
                                        <small className="report-event-note">
                                            {t("liveDataset")}
                                            {typeof sample.responseSha256 === "string" &&
                                            /^[a-f0-9]{64}$/.test(sample.responseSha256) ? (
                                                <code> SHA-256 {sample.responseSha256}</code>
                                            ) : (
                                                t("unconfirmedRead")
                                            )}
                                        </small>
                                    )}
                                    {typeof sample.fetchedAt === "string" &&
                                        typeof sample.sourceVersionId === "string" && (
                                            <small className="report-event-note">
                                                {typeof payload.expectedSource === "string" && " · "}
                                                {tx("采样时间 / Sampled at")}{" "}
                                                <time dateTime={sample.fetchedAt}>{timestamp(sample.fetchedAt)}</time>
                                            </small>
                                        )}
                                </td>
                                <td className="report-event-value">
                                    {isAssertion && (redacted ? t("withheld") : expected)}
                                </td>
                                <td className="report-event-value">
                                    {isAssertion && (redacted ? t("withheld") : observed)}
                                </td>
                                <td>{typeof payload.errorCode === "string" && payload.errorCode}</td>
                                <TableActionCell>
                                    {isObserver && (
                                        <RequestCorrelation
                                            payload={payload}
                                            redacted={redacted}
                                            rule={
                                                observer
                                                    ? [observer.method ?? observer.kind, observer.path]
                                                          .filter(Boolean)
                                                          .join(" ")
                                                    : undefined
                                            }
                                        />
                                    )}
                                </TableActionCell>
                            </tr>
                        );
                    })}
                    {!events.length && (
                        <tr>
                            <TableStateCell colSpan={columnCount}>{t("noEvents")}</TableStateCell>
                        </tr>
                    )}
                </TableBody>
            </Table>
        </TableViewport>
    );
    return <DataTable label={t("steps")}>{table}</DataTable>;
});
