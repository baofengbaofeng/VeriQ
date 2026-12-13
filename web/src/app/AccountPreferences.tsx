import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { PlatformComponents } from "@veriq/contracts";
import { SortPreferences } from "../components/table-sort";
import { request } from "../transport/api";
import { setAppLanguage, tx, useAppLocale } from "../i18n/locale";
import { DisplayTimeZone, readDisplayTimeZone, saveDisplayTimeZone } from "../i18n/display-time-zone";
import { useThemePreference } from "./theme-toggle";
import { Spinner } from "../components/Spinner";

type Preferences = PlatformComponents["schemas"]["AccountPreferences"];
type Change = PlatformComponents["schemas"]["PreferencePatch"];
const endpoint = "/account/preferences";
const SavePreference = createContext<(change: Change) => void>(() => {});
export const useSavePreference = () => useContext(SavePreference);

/**
 * Hydrate before mounting the first table. Serialize patches and cancel pending work on account changes.
 */
export function AccountPreferences({ owner, children }: { owner: string; children: ReactNode }) {
    useAppLocale();
    const [sorts, setSorts] = useState<Preferences["sorts"]>();
    const [zone, setZone] = useState(() => readDisplayTimeZone(owner));
    const [failed, setFailed] = useState(false);
    const queue = useRef(Promise.resolve());
    const active = useRef<AbortController>();
    const { changeTheme } = useThemePreference();
    useEffect(() => {
        if (!owner) return;
        const controller = new AbortController();
        active.current = controller;
        const signal = controller.signal;
        void request<Preferences>(endpoint, "GET", undefined, signal)
            .then((saved) => {
                if (signal.aborted) return;
                if (saved.language) setAppLanguage(saved.language);
                if (saved.theme) changeTheme(saved.theme);
                if (saved.timeZone) {
                    try {
                        new Intl.DateTimeFormat("en", { timeZone: saved.timeZone });
                        setZone(saved.timeZone);
                        saveDisplayTimeZone(owner, saved.timeZone);
                    } catch {
                        // This browser may have an older IANA database. Keep the remaining preferences.
                        setFailed(true);
                    }
                }
                setSorts(saved.sorts ?? {});
            })
            .catch(() => {
                if (signal.aborted) return;
                setFailed(true);
                setSorts({});
            });
        return () => controller.abort();
    }, [owner, changeTheme]);

    function save(change: Change) {
        if (change.timeZone) {
            saveDisplayTimeZone(owner, change.timeZone);
            setZone(change.timeZone);
        }
        const signal = active.current?.signal;
        if (!signal || signal.aborted) return;
        queue.current = queue.current
            .then(async () => {
                if (signal.aborted) return;
                await request<Preferences>(endpoint, "PATCH", change, signal);
            })
            .catch(() => {
                if (!signal.aborted) setFailed(true);
            });
    }
    if (!owner) return <>{children}</>;
    if (!sorts) return <Spinner label={tx("Loading page")} />;
    return (
        <SavePreference.Provider value={save}>
            <SortPreferences.Provider
                value={{
                    values: sorts,
                    save: (table, sort) => {
                        setSorts((previous) => ({ ...previous, [table]: sort }));
                        save({ tableSort: { table, sort } });
                    },
                }}
            >
                {failed && <div role="alert">{tx("Preference sync failed")}</div>}
                <DisplayTimeZone.Provider value={zone}>{children}</DisplayTimeZone.Provider>
            </SortPreferences.Provider>
        </SavePreference.Provider>
    );
}
