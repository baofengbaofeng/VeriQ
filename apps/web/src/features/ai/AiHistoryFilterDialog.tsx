import { DialogActions } from "@veriq/ui";
import { validateSchema } from "@veriq/contracts";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Field, Input } from "../../components";
import { FilterDateRange, FilterMultiSelect } from "../../components/CollectionFilterFields";
import { FormDialog } from "../../components/FormDialog";
import { PagedSearchCombobox } from "../../components/PagedSearchCombobox";
import { tx } from "../../i18n/locale";
import { workspaceApi } from "../workspaces/adapters";
import type { Generation } from "./adapters";
import { aiI18n } from "./i18n";

const purposes = [
    "CASE_DRAFT",
    "BOUNDARY_SUGGESTION",
    "FAILURE_ANALYSIS",
    "CONNECTION_TEST",
    "AGENT_CHAT",
    "AGENT_TASK",
    "REQUIREMENT_PARSE",
] as const;
const statuses = ["RUNNING", "SUCCEEDED", "FAILED", "REVIEWED", "REJECTED", "CANCELLED"] as const;
const costPattern = "[0-9]{1,13}(?:\\.[0-9]{1,6})?";
const costLimit = "9223372036854.775807";
const maxCostMicros = costMicros(costLimit);

export type AiHistoryFilters = {
    purpose: (typeof purposes)[number][];
    status: Generation["status"][];
    actorId: string;
    startDate: string;
    endDate: string;
    costMin: string;
    costMax: string;
};

export const emptyAiHistoryFilters: AiHistoryFilters = {
    purpose: [],
    status: [],
    actorId: "",
    startDate: "",
    endDate: "",
    costMin: "",
    costMax: "",
};

function costMicros(amount: string) {
    const [units, fraction = ""] = amount.split(".");
    return BigInt(units) * 1_000_000n + BigInt(fraction.padEnd(6, "0"));
}

export function AiHistoryFilterDialog({
    value,
    workspaceId,
    signal,
    onApply,
    onClose,
}: {
    value: AiHistoryFilters;
    workspaceId: string;
    signal: AbortSignal;
    onApply: (value: AiHistoryFilters) => void;
    onClose: () => void;
}) {
    const { t } = useTranslation("ai", { i18n: aiI18n });
    const [draft, setDraft] = useState(value);
    const [invalidDates, setInvalidDates] = useState(false);
    const [costError, setCostError] = useState<{
        field: "costMin" | "costMax";
        reason: "costOrder" | "costLimit";
    }>();
    const id = useId();
    function set<Key extends keyof AiHistoryFilters>(key: Key, value: AiHistoryFilters[Key]) {
        setDraft((current) => ({ ...current, [key]: value }));
    }

    return (
        <FormDialog
            open
            onOpenChange={(open) => !open && onClose()}
            title={t("filterCalls")}
            description={tx("Narrow the call history by caller, purpose, status, date or cost.")}
            size="large"
        >
            <form
                className="vq-collection-filter-form"
                onSubmit={(event) => {
                    event.preventDefault();
                    const dates = Boolean(draft.startDate && draft.endDate && draft.startDate > draft.endDate);
                    const min = draft.costMin ? costMicros(draft.costMin) : 0n;
                    const max = draft.costMax ? costMicros(draft.costMax) : maxCostMicros;
                    setInvalidDates(dates);
                    if (min > max || max > maxCostMicros) {
                        const field = min > maxCostMicros ? "costMin" : "costMax";
                        const overflow = min > maxCostMicros || max > maxCostMicros;
                        setCostError({ field, reason: overflow ? "costLimit" : "costOrder" });
                        const input = event.currentTarget.elements.namedItem(`${id}-${field}`);
                        if (!dates && input instanceof HTMLInputElement) input.focus();
                        return;
                    }
                    if (!dates) onApply(draft);
                }}
            >
                <div className="vq-collection-filter-row">
                    <Field label={t("purpose")} htmlFor={`${id}-purpose`}>
                        <FilterMultiSelect
                            id={`${id}-purpose`}
                            label={t("purpose")}
                            value={draft.purpose}
                            choices={purposes.map((purpose) => [purpose, t(purpose)])}
                            onChange={(values) => set("purpose", values)}
                        />
                    </Field>
                    <Field label={t("status")} htmlFor={`${id}-status`}>
                        <FilterMultiSelect
                            id={`${id}-status`}
                            label={t("status")}
                            value={draft.status}
                            choices={statuses.map((status) => [status, t(status)])}
                            onChange={(values) => set("status", values)}
                        />
                    </Field>
                </div>
                <Field label={t("caller")} htmlFor={`${id}-caller`}>
                    <PagedSearchCombobox
                        id={`${id}-caller`}
                        value={draft.actorId}
                        fallbackLabel={draft.actorId || t("all")}
                        placeholder={t("searchCaller")}
                        toggleLabel={t("caller")}
                        emptyLabel={t("noCallers")}
                        loadingLabel={t("loading")}
                        emptyOption={{ label: t("all"), when: "unfiltered" }}
                        queryKey={["workspace", workspaceId, "ai-history-callers"]}
                        read={({ q, ...page }, request) =>
                            q && validateSchema("Id", q).length === 0
                                ? workspaceApi.members(workspaceId, { ...page, userId: q }, request)
                                : workspaceApi.members(workspaceId, { ...page, q }, request)
                        }
                        readSelected={async (userId, request) =>
                            (await workspaceApi.members(workspaceId, { userId, size: 1 }, request)).items[0]
                        }
                        rowId={(row) => row.userId}
                        singleLineOptions
                        columnHeaders={[tx("Display name"), tx("Email"), tx("Status")]}
                        rowColumns={(row) => [
                            row.displayName && row.displayName !== row.email ? row.displayName : "",
                            row.email,
                            row.userDisabled || row.status !== "ACTIVE" ? t("disabled") : "",
                        ]}
                        onChange={(actorId) => set("actorId", actorId)}
                        signal={signal}
                        portal
                    />
                </Field>
                <FilterDateRange
                    label={t("callDateRange")}
                    startDate={draft.startDate}
                    endDate={draft.endDate}
                    onStartChange={(date) => set("startDate", date)}
                    onEndChange={(date) => set("endDate", date)}
                    invalid={invalidDates}
                    onFocus={() => setInvalidDates(false)}
                />
                <fieldset className="vq-collection-cost">
                    <legend>{t("callCostRange")}</legend>
                    <div className="vq-collection-filter-row">
                        {(["costMin", "costMax"] as const).map((field) => (
                            <Field
                                key={field}
                                label={t(field)}
                                htmlFor={`${id}-${field}`}
                                invalid={costError?.field === field}
                                hint={
                                    costError?.field === field ? t(costError.reason, { limit: costLimit }) : undefined
                                }
                            >
                                <Input
                                    id={`${id}-${field}`}
                                    inputMode="decimal"
                                    maxLength={20}
                                    pattern={costPattern}
                                    value={draft[field]}
                                    onChange={(event) => {
                                        setCostError(undefined);
                                        set(field, event.currentTarget.value);
                                    }}
                                />
                            </Field>
                        ))}
                    </div>
                </fieldset>
                <DialogActions>
                    <Button tone="secondary" onClick={onClose}>
                        {tx("Cancel")}
                    </Button>
                    <Button type="submit">{tx("Apply filters")}</Button>
                </DialogActions>
            </form>
        </FormDialog>
    );
}
