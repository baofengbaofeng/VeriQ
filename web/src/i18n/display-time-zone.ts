import { createContext, useContext } from "react";
import { useAppLocale } from "./locale";

export const localTimeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
export const DisplayTimeZone = createContext(localTimeZone);

export function useDisplayTimeZone() {
    return useContext(DisplayTimeZone);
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
