import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AnalyticsChart } from "../../components/AnalyticsChart";
import { useAppLocale } from "../../i18n/locale";
import type { GenerationUsage, GenerationUsagePeriod } from "./adapters";
import { aiI18n } from "./i18n";

/**
 * The chart gets full filtered totals independently of the history table's current page.
 */
export default function UsageChart({
    period,
    points,
    loading,
    error,
    onPeriodChange,
}: {
    period: GenerationUsagePeriod;
    points: GenerationUsage["points"];
    loading: boolean;
    error?: ReactNode;
    onPeriodChange: (period: GenerationUsagePeriod) => void;
}) {
    const { t } = useTranslation("ai", { i18n: aiI18n });
    const { language } = useAppLocale();
    const usd = new Intl.NumberFormat(language, {
        style: "currency",
        currency: "USD",
        maximumFractionDigits: 6,
    });
    const totalMicros = points.reduce((sum, point) => sum + Math.round(point.costUsd * 1_000_000), 0);
    const total = t("totalCost", { amount: usd.format(totalMicros / 1_000_000) });
    const summary = period === "24H" ? total + " · " + t("hourlyWindow") : total;
    return (
        <AnalyticsChart
            title={t("usageTrend")}
            description={!loading && !error ? summary : undefined}
            periodLabel={t("usagePeriod")}
            period={period}
            onPeriodChange={onPeriodChange}
            points={points}
            unit={period === "24H" ? "hour" : period === "12M" || period === "ALL" ? "month" : "day"}
            emptyMessage={t("noMatchingCalls")}
            loading={loading}
            error={error}
            secondaryFormat={usd.format}
            series={[
                { field: "costUsd", label: t("usageCost"), secondary: true },
                { field: "inputTokens", label: t("tokensIn"), color: "var(--vq-ai-usage-input)" },
                { field: "outputTokens", label: t("tokensOut"), color: "var(--vq-ai-usage-output)" },
            ]}
        />
    );
}
