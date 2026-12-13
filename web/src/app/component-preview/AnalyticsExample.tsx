import { ErrorState } from "../../components/ErrorState";
import { useSampleState } from "./preview-state";
import { useState } from "react";
import { AnalyticsChart } from "../../components/AnalyticsChart";
import type { CollectionPeriod } from "../../components/collection-periods";
import { tx } from "../../i18n/locale";
import { usePreviewCopy } from "./copy";

export function AnalyticsExample() {
    const { state, reset } = useSampleState();
    const t = usePreviewCopy();
    const [period, setPeriod] = useState<CollectionPeriod>("30D");
    const unit = period === "24H" ? "hour" : period === "ALL" || period === "12M" ? "month" : "day";
    const count = { "24H": 24, "7D": 7, "30D": 30, "12M": 12, ALL: 18 }[period];
    const points = Array.from({ length: count }, (_, index) => ({
        at: new Date(
            Date.UTC(2026, unit === "month" ? index : 0, unit === "day" ? index + 1 : 1, unit === "hour" ? index : 0),
        ).toISOString(),
        count: Math.round(12 + 6 * Math.sin(index * 0.7) + index / 2),
    }));
    return (
        <AnalyticsChart
            title={t("activityExample")}
            periodLabel={tx("Statistics period")}
            period={period}
            unit={unit}
            onPeriodChange={setPeriod}
            points={state === "empty" ? [] : points}
            loading={state === "loading"}
            error={state === "error" ? <ErrorState error={new Error(t("queryError"))} retry={reset} /> : null}
            series={[{ field: "count", label: tx("Operations") }]}
            emptyMessage={tx("No matching audit entries.")}
        />
    );
}
