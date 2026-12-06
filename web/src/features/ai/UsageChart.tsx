import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Area, AreaChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Button } from "../../components/Button";
import { useAppLocale } from "../../i18n/locale";
import type { GenerationUsage, GenerationUsagePeriod } from "./adapters";
import { aiI18n } from "./i18n";

const periods = [
    ["ALL", "usageAll"],
    ["12M", "usageYear"],
    ["30D", "usageMonth"],
    ["7D", "usageWeek"],
    ["24H", "usageDay"],
] as const;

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
    error?: string;
    onPeriodChange: (period: GenerationUsagePeriod) => void;
}) {
    const { t } = useTranslation("ai", { i18n: aiI18n });
    const { language } = useAppLocale();
    const heading = useId();
    const months = period === "ALL" || period === "12M";
    const clock = new Intl.DateTimeFormat(language, {
        timeZone: "UTC",
        ...(months
            ? { year: "numeric", month: "short" }
            : period === "24H"
              ? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }
              : { month: "short", day: "numeric" }),
    });
    const count = new Intl.NumberFormat(language);
    const compact = new Intl.NumberFormat(language, { notation: "compact" });
    const usd = new Intl.NumberFormat(language, {
        style: "currency",
        currency: "USD",
        maximumFractionDigits: 6,
    });
    const series = [
        { key: "costUsd", title: t("usageCost"), axis: "cost", color: "var(--vq-ai-usage-cost)" },
        { key: "inputTokens", title: t("tokensIn"), axis: "tokens", color: "var(--vq-ai-usage-input)" },
        { key: "outputTokens", title: t("tokensOut"), axis: "tokens", color: "var(--vq-ai-usage-output)" },
    ];

    return (
        <section className="vq-ai-usage" aria-labelledby={heading}>
            <div className="vq-ai-usage-header">
                <h2 id={heading}>{t("usageTrend")}</h2>
                <fieldset aria-label={t("usagePeriod")} className="vq-ai-usage-periods">
                    {periods.map(([value, label]) => (
                        <Button
                            key={value}
                            tone={value === period ? "primary" : "ghost"}
                            aria-pressed={value === period}
                            onClick={() => onPeriodChange(value)}
                        >
                            {t(label)}
                        </Button>
                    ))}
                </fieldset>
            </div>
            {error ? (
                <p role="alert" className="vq-ai-usage-message">
                    {error}
                </p>
            ) : loading ? (
                <p role="status" className="vq-ai-usage-message">
                    {t("loading")}
                </p>
            ) : (
                <ResponsiveContainer width="100%" height={200}>
                    <AreaChart data={points} margin={{ top: 8, right: 8, bottom: 0, left: 8 }}>
                        <CartesianGrid stroke="var(--vq-border)" vertical={false} />
                        <XAxis
                            dataKey="at"
                            tickFormatter={(at: string) => clock.format(new Date(at))}
                            tickLine={false}
                            axisLine={false}
                            tickMargin={8}
                            minTickGap={24}
                        />
                        <YAxis
                            yAxisId="tokens"
                            width={55}
                            tickFormatter={compact.format}
                            tickLine={false}
                            axisLine={false}
                            allowDecimals={false}
                        />
                        <YAxis
                            yAxisId="cost"
                            orientation="right"
                            width={76}
                            tickFormatter={usd.format}
                            tickLine={false}
                            axisLine={false}
                        />
                        <Tooltip
                            labelFormatter={(value) => `${String(value).replace("T", " ").slice(0, 16)} UTC`}
                            formatter={(value, _, point) =>
                                (point.dataKey === "costUsd" ? usd : count).format(Number(value))
                            }
                            cursor={{ stroke: "var(--vq-border)" }}
                            contentStyle={{
                                background: "var(--vq-surface)",
                                border: "1px solid var(--vq-border)",
                                borderRadius: 8,
                            }}
                        />
                        <Legend />
                        {series.map(({ key, title, axis, color }) => (
                            <Area
                                key={key}
                                yAxisId={axis}
                                type="monotone"
                                name={title}
                                dataKey={key}
                                stroke={color}
                                strokeWidth={2}
                                fill={color}
                                fillOpacity={0.08}
                                dot={points.length === 1}
                                isAnimationActive={false}
                            />
                        ))}
                    </AreaChart>
                </ResponsiveContainer>
            )}
        </section>
    );
}
