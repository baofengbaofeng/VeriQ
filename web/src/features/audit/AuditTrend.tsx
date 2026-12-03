import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { tx, useAppLocale } from "../../i18n/locale";
import type { ReportAuditDTODailyItem } from "../../generated/control-client";

/**
 * 审计趋势直接展示接口返回的逐日汇总，记录列表切换页码时仍使用审计作用域内的完整汇总。
 */
export default function AuditTrend({ daily }: { daily: ReportAuditDTODailyItem[] }) {
    const { language } = useAppLocale();
    const count = new Intl.NumberFormat(language);
    return (
        <>
            <div className="vq-audit-trend" aria-hidden="true">
                <ResponsiveContainer width="100%" height={240}>
                    <BarChart data={daily} accessibilityLayer={false}>
                        <CartesianGrid stroke="var(--vq-border)" vertical={false} />
                        <XAxis dataKey="date" tickFormatter={(day: string) => day.slice(5)} />
                        <YAxis allowDecimals={false} />
                        <Tooltip labelFormatter={(day) => String(day)} />
                        <Bar dataKey="count" name={tx("Operations")} fill="var(--vq-brand)" isAnimationActive={false} />
                    </BarChart>
                </ResponsiveContainer>
            </div>
            <details>
                <summary>{tx("Daily counts")}</summary>
                <dl className="vq-audit-daily-counts">
                    {daily.map(({ date, count: occurrences }) => (
                        <div key={date}>
                            <dt>
                                <time dateTime={date}>{date}</time>
                            </dt>
                            <dd>{count.format(occurrences)}</dd>
                        </div>
                    ))}
                </dl>
            </details>
        </>
    );
}
