import { useId } from "react";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { tx, useAppLocale } from "../../i18n/locale";
import type { ReportAuditDTODailyItem } from "../../generated/control-client";

/**
 * Daily totals use the same authorized and filtered result as the paginated list.
 */
export default function AuditTrend({ daily }: { daily: ReportAuditDTODailyItem[] }) {
    const { language } = useAppLocale();
    const gradient = useId();
    const heading = useId();
    const count = new Intl.NumberFormat(language);
    return (
        <section className="vq-audit-trend" aria-labelledby={heading}>
            <h2 id={heading}>{tx("Audit activity by day")}</h2>
            <ResponsiveContainer width="100%" height={200}>
                <AreaChart data={daily} margin={{ top: 8, right: 12, bottom: 0, left: 0 }}>
                    <defs>
                        <linearGradient id={gradient} x1="0" x2="0" y1="0" y2="1">
                            <stop offset="0%" stopColor="var(--vq-brand)" stopOpacity={0.3} />
                            <stop offset="100%" stopColor="var(--vq-brand)" stopOpacity={0.02} />
                        </linearGradient>
                    </defs>
                    <CartesianGrid stroke="var(--vq-border)" vertical={false} />
                    <XAxis
                        dataKey="date"
                        tickFormatter={(day: string) => day.slice(5)}
                        tickLine={false}
                        axisLine={false}
                        tickMargin={8}
                    />
                    <YAxis
                        allowDecimals={false}
                        tickFormatter={(value: number) => count.format(value)}
                        tickLine={false}
                        axisLine={false}
                        width={48}
                    />
                    <Tooltip
                        labelFormatter={(day) => `${day} UTC`}
                        formatter={(value) => (value === undefined ? "—" : count.format(Number(value)))}
                        cursor={{ stroke: "var(--vq-border)" }}
                        contentStyle={{
                            background: "var(--vq-surface)",
                            border: "1px solid var(--vq-border)",
                            borderRadius: 8,
                        }}
                    />
                    <Area
                        type="monotone"
                        dataKey="count"
                        name={tx("Operations")}
                        stroke="var(--vq-brand)"
                        strokeWidth={2}
                        fill={`url(#${gradient})`}
                        dot={daily.length === 1}
                        isAnimationActive={false}
                    />
                </AreaChart>
            </ResponsiveContainer>
        </section>
    );
}
