import { parseAbsolute, toCalendarDate } from "@internationalized/date";
import type { CollectionPeriod } from "../../components/collection-periods";

export function auditPeriodRange(period: CollectionPeriod, observedAt: string, timeZone: string) {
    if (period === "ALL") return undefined;
    const end = parseAbsolute(observedAt, timeZone);
    const start = end.subtract(
        period === "12M" ? { months: 12 } : period === "24H" ? { hours: 24 } : { days: period === "7D" ? 7 : 30 },
    );
    return {
        fromAt: start.toAbsoluteString(),
        toAt: end.toAbsoluteString(),
        startDate: toCalendarDate(start).toString(),
        endDate: toCalendarDate(end).toString(),
    };
}
