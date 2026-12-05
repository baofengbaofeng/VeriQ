import type { PlatformComponents } from "@veriq/contracts";
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { tx, useAppLocale } from "../../../i18n/locale";

type Trend = PlatformComponents["schemas"]["QualityDashboardDTO"]["trend"];
const series = [
    { field: "runs", label: "Dashboard total", color: "--vq-brand", dash: undefined },
    { field: "passed", label: "Dashboard passed", color: "--vq-quality-chart-passed", dash: "5 3" },
    { field: "failed", label: "Dashboard failed", color: "--vq-quality-chart-failed", dash: "2 3" },
    { field: "unstable", label: "Dashboard unstable", color: "--vq-quality-chart-unstable", dash: "8 3 2 3" },
] as const;

export default function QualityTrend({ trend }: { trend: Trend }) {
    const { language } = useAppLocale();
    const count = new Intl.NumberFormat(language);
    return (
        <ResponsiveContainer width="100%" height={240}>
            <LineChart data={trend} accessibilityLayer title={tx("Automated run trend (UTC)")}>
                <CartesianGrid stroke="var(--vq-border)" vertical={false} />
                <XAxis
                    dataKey="day"
                    tickFormatter={(day: string) => day.slice(5)}
                    interval="preserveStartEnd"
                    minTickGap={20}
                    tick={{ fill: "var(--vq-muted)" }}
                />
                <YAxis allowDecimals={false} tick={{ fill: "var(--vq-muted)" }} />
                <Tooltip
                    contentStyle={{ backgroundColor: "var(--vq-surface)", borderColor: "var(--vq-border)" }}
                    labelFormatter={(day) => `${day} UTC`}
                    formatter={(value) => (typeof value === "number" ? count.format(value) : value)}
                />
                <Legend />
                {series.map(({ field, label, color, dash }) => (
                    <Line
                        key={field}
                        name={tx(label)}
                        dataKey={field}
                        stroke={`var(${color})`}
                        strokeDasharray={dash}
                        strokeWidth={2}
                        dot={false}
                        isAnimationActive={false}
                    />
                ))}
            </LineChart>
        </ResponsiveContainer>
    );
}
