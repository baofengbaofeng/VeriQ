import { parseDate } from "@internationalized/date";

/**
 * Table calendars use inclusive local dates. The collection uses an exclusive upper instant,
 * including when a day has fewer or more than 24 hours.
 */
export function dateRangeInstants(startDate: string, endDate: string, timeZone: string) {
    return {
        fromAt: startDate ? parseDate(startDate).toDate(timeZone).toISOString() : undefined,
        toAt: endDate ? parseDate(endDate).add({ days: 1 }).toDate(timeZone).toISOString() : undefined,
    };
}
