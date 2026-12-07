import { useId } from "react";
import { Area, AreaChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { useDisplayTimeZone } from "../i18n/display-time-zone";
import { useAppLocale } from "../i18n/locale";

export type AnalyticsPlotProps = {
    points: { at: string; [key: string]: number | string }[];
    unit: "hour" | "day" | "month";
    series: readonly { field: string; label: string; color?: string; secondary?: boolean }[];
    secondaryFormat?: (value: number) => string;
};

export default function AnalyticsPlot({ points, unit, series, secondaryFormat }: AnalyticsPlotProps) {
    const id = useId();
    const { language } = useAppLocale();
    const timeZone = useDisplayTimeZone();
    const axisTime = new Intl.DateTimeFormat(
        language,
        unit === "hour"
            ? { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }
            : unit === "day"
              ? { timeZone: "UTC", month: "short", day: "numeric" }
              : { timeZone: "UTC", month: "short", year: "numeric" },
    );
    const exactTime = new Intl.DateTimeFormat(language, { timeZone, dateStyle: "medium", timeStyle: "short" });
    const number = new Intl.NumberFormat(language);
    const compact = new Intl.NumberFormat(language, { notation: "compact" });
    const axis = { tickLine: false, axisLine: false, tick: { fill: "var(--vq-analytics-axis)" } } as const;
    const single = points.length === 1;
    return (
        <ResponsiveContainer width="100%" height="100%" minWidth={0}>
            <AreaChart data={points} margin={{ top: 8, right: 12, bottom: 0, left: 0 }} accessibilityLayer>
                <defs>
                    {series.map(({ field, color = "var(--vq-analytics-primary)" }) => (
                        <linearGradient key={field} id={id + field} x1="0" y1="0" x2="0" y2="1">
                            <stop offset="0%" stopColor={color} stopOpacity={0.24} />
                            <stop offset="100%" stopColor={color} stopOpacity={0} />
                        </linearGradient>
                    ))}
                </defs>
                <CartesianGrid stroke="var(--vq-analytics-grid)" vertical={false} />
                <XAxis
                    {...axis}
                    dataKey="at"
                    tickMargin={8}
                    minTickGap={24}
                    interval="preserveStartEnd"
                    tickFormatter={(value: string) => axisTime.format(new Date(value))}
                />
                <YAxis
                    {...axis}
                    yAxisId="primary"
                    width={48}
                    allowDecimals={false}
                    tickFormatter={compact.format}
                    domain={points.length ? [0, "auto"] : [0, 1]}
                />
                {secondaryFormat && (
                    <YAxis
                        {...axis}
                        yAxisId="secondary"
                        orientation="right"
                        width={74}
                        tickFormatter={secondaryFormat}
                    />
                )}
                <Tooltip
                    labelFormatter={(value) => exactTime.format(new Date(String(value)))}
                    formatter={(value, _name, item) =>
                        series.find(({ field }) => field === item.dataKey)?.secondary && secondaryFormat
                            ? secondaryFormat(Number(value))
                            : number.format(Number(value))
                    }
                    cursor={{ stroke: "#9cb9ff" }}
                    contentStyle={{
                        background: "var(--vq-surface)",
                        border: "1px solid var(--vq-border)",
                        borderRadius: 8,
                    }}
                />
                {series.length > 1 && <Legend iconType="plainline" />}
                {series.map(({ field, label, color = "var(--vq-analytics-primary)", secondary }) => (
                    <Area
                        key={field}
                        type="monotone"
                        yAxisId={secondary ? "secondary" : "primary"}
                        name={label}
                        dataKey={field}
                        stroke={color}
                        strokeWidth={1.5}
                        fill={`url(#${id + field})`}
                        dot={single ? { r: 4, fill: color } : false}
                        activeDot={{ r: 4, fill: "var(--vq-surface)", stroke: color, strokeWidth: 1.5 }}
                        isAnimationActive={false}
                    />
                ))}
            </AreaChart>
        </ResponsiveContainer>
    );
}
