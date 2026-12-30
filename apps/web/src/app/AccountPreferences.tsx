import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { PlatformComponents } from "@veriq/contracts";
import { SortPreferences } from "../components/table-sort";
import { request } from "../transport/api";
import { setAppLanguage, tx, useAppLocale } from "../i18n/locale";
import { DisplayTimeZone, readDisplayTimeZone, saveDisplayTimeZone } from "../i18n/display-time-zone";
import { useThemePreference } from "./theme-toggle";
import { Button } from "../components/Button";
import { Spinner } from "../components/Spinner";

type Preferences = PlatformComponents["schemas"]["AccountPreferences"];
type Change = PlatformComponents["schemas"]["PreferencePatch"];
const endpoint = "/account/preferences";
const SavePreference = createContext<(change: Change) => void>(() => {});
export const useSavePreference = () => useContext(SavePreference);
const Notice = createContext<ReactNode>(null);

/**
 * Keep sync errors inside the active pane so the header and account controls stay in the viewport.
 */
export function PreferenceNotice() {
    return useContext(Notice);
}

/**
 * Hydrate before mounting the first table. Serialize patches and cancel pending work on account changes.
 */
export function AccountPreferences({ owner, children }: { owner: string; children: ReactNode }) {
    useAppLocale();
    const [sorts, setSorts] = useState<Preferences["sorts"]>();
    const [zone, setZone] = useState(() => readDisplayTimeZone(owner));
    const [readFailure, setReadFailure] = useState<"preferences" | "timeZone">();
    const [failed, setFailed] = useState(() => new Map<string, Change>());
    const [pending, setPending] = useState(0);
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
                        setReadFailure("timeZone");
                    }
                }
                setSorts(saved.sorts ?? {});
            })
            .catch(() => {
                if (signal.aborted) return;
                setReadFailure("preferences");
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
        // Each control writes one preference. Retrying a stale sort must never replace a later choice.
        const key = change.tableSort ? `sort:${change.tableSort.table}` : Object.keys(change)[0];
        setPending((count) => count + 1);
        queue.current = queue.current.then(async () => {
            if (signal.aborted) return;
            try {
                await request<Preferences>(endpoint, "PATCH", change, signal);
                if (signal.aborted) return;
                if (change.timeZone) setReadFailure((issue) => (issue === "timeZone" ? undefined : issue));
                setFailed((previous) => {
                    if (!previous.has(key)) return previous;
                    const next = new Map(previous);
                    next.delete(key);
                    return next;
                });
            } catch {
                if (!signal.aborted) setFailed((previous) => new Map(previous).set(key, change));
            } finally {
                if (!signal.aborted) setPending((count) => count - 1);
            }
        });
    }
    if (!owner) return <>{children}</>;
    if (!sorts) return <Spinner label={tx("Loading page")} />;
    const notice = (readFailure || failed.size > 0) && (
        <div role="alert" className="vq-query-error">
            <span>{tx(failed.size ? "Preference sync failed" : "Preference load failed")}</span>
            {failed.size > 0 && (
                <Button
                    tone="secondary"
                    disabled={pending > 0}
                    onClick={(event) => {
                        event.currentTarget
                            .closest<HTMLElement>("main, .vq-desktop-chat")
                            ?.focus({ preventScroll: true });
                        for (const change of failed.values()) save(change);
                    }}
                >
                    {tx("重试 / Retry")}
                </Button>
            )}
        </div>
    );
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
                <DisplayTimeZone.Provider value={zone}>
                    <Notice.Provider value={notice}>{children}</Notice.Provider>
                </DisplayTimeZone.Provider>
            </SortPreferences.Provider>
        </SavePreference.Provider>
    );
}
