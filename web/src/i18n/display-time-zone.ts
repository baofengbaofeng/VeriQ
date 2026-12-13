import { createContext, useContext, useMemo } from "react";
import { useAppLocale } from "./locale";

export const localTimeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
export const DisplayTimeZone = createContext(localTimeZone);

export function useDisplayTimeZone() {
    return useContext(DisplayTimeZone);
}

/**
 * Fixed-width Gregorian timestamps for table cells and their exports.
 */
export function createTableTimestampFormatter(timeZone: string) {
    const formatter = new Intl.DateTimeFormat("en", {
        calendar: "gregory",
        numberingSystem: "latn",
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hourCycle: "h23",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
    });
    return (value: string) => {
        const instant = Date.parse(value);
        if (!Number.isFinite(instant)) return value;
        const parts = Object.fromEntries(formatter.formatToParts(instant).map(({ type, value }) => [type, value]));
        return (
            `${parts.year.padStart(4, "0")}-${parts.month}-${parts.day} ` +
            `${parts.hour}:${parts.minute}:${parts.second}`
        );
    };
}

export function useTableTimestamp(zoneOverride?: string) {
    const selectedZone = useDisplayTimeZone();
    const zone = zoneOverride ?? selectedZone;
    return useMemo(() => createTableTimestampFormatter(zone), [zone]);
}

export function useDisplayTimestamp() {
    const { language } = useAppLocale();
    const timeZone = useDisplayTimeZone();
    const formatter = new Intl.DateTimeFormat(language, { timeZone, dateStyle: "short", timeStyle: "medium" });
    return (value: string) => {
        const instant = Date.parse(value);
        return Number.isFinite(instant) ? formatter.format(instant) : value;
    };
}

export function readDisplayTimeZone(accountId: string) {
    try {
        const value = localStorage.getItem(`veriq.time-zone.${accountId}`);
        return value
            ? new Intl.DateTimeFormat(undefined, { timeZone: value }).resolvedOptions().timeZone
            : localTimeZone;
    } catch {
        return localTimeZone;
    }
}

export function saveDisplayTimeZone(accountId: string, timeZone: string) {
    try {
        localStorage.setItem(`veriq.time-zone.${accountId}`, timeZone);
    } catch {
        // The current page still uses the selection when storage is unavailable.
    }
}
