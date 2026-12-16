/**
 * The site-wide language owns its display state through an independent i18next instance; the preference allows only
 * Chinese or English and falls back to the browser language; the lifecycle bridge reuses the existing resources and AI
 * instances, and switching languages does not remount Workspace, forms, Monaco, or request controllers.
 */
import i18next, { type i18n } from "i18next";
import { createContext, useContext, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { commonMessages } from "./locales/common";
import { interactionMessages } from "./locales/interaction";
import { initialLanguage, normalizeLanguage as language, type AppLanguage } from "./locales/preference";
export type { AppLanguage } from "./locales/preference";

const preferenceKey = "veriq.language";
const aliases = new Map<string, string>();
let languageInstances: readonly i18n[];

/**
 * The standalone app message instance does not depend on the last-initialized global react-i18next singleton, and all
 * shared pages explicitly reference it; source text keys forbid dot and colon separators so URLs, hint sentences, or
 * technical names are not parsed as nested paths.
 */
export const appI18n: i18n = i18next.createInstance();
void appI18n.init({
    resources: { zh: { app: {} }, en: { app: {} } },
    lng: initialLanguage(),
    fallbackLng: "en",
    supportedLngs: ["zh", "en"],
    ns: ["app"],
    defaultNS: "app",
    interpolation: { escapeValue: false },
    initImmediate: false,
});

languageInstances = [appI18n];

/**
 * Page assembly registers the Chinese and English entries and their aliases before the first render, and also
 * registers the namespace instances that need to sync with the app language.
 */
export function registerAppLocale(
    messages: Readonly<Record<string, readonly [string, string]>>,
    instances: readonly i18n[] = [],
): void {
    const zh: Record<string, string> = {};
    const en: Record<string, string> = {};
    aliases.clear();
    for (const [key, [chinese, english]] of Object.entries(messages)) {
        zh[key] = chinese;
        en[key] = english;
        aliases.set(key, key);
        aliases.set(chinese, key);
        aliases.set(english, key);
    }
    appI18n.addResourceBundle("zh", "app", zh, true, true);
    appI18n.addResourceBundle("en", "app", en, true, true);
    languageInstances = [appI18n, ...instances];
}

registerAppLocale({ ...commonMessages, ...interactionMessages });

// Embedded examples own a document and an i18n instance, but never participate in preference storage.
export const PersistAppLocale = createContext(true);

let consumers = 0;
let unsubscribe: (() => void) | undefined;
let synchronizing = false;
function synchronize(next: AppLanguage): void {
    if (synchronizing) return;
    synchronizing = true;
    try {
        // The three instances only synchronize the language code; each one's namespace, entries, and component
        // subscriptions stay independent; the same value does not call changeLanguage again, and event feedback is
        // blocked by the synchronization lock, so two instances cannot overwrite each other or loop infinitely.
        for (const instance of languageInstances) {
            if (instance.language !== next) void instance.changeLanguage(next);
        }
        if (typeof document !== "undefined") document.documentElement.lang = next === "zh" ? "zh-CN" : "en";
        if (typeof window !== "undefined") {
            try {
                window.localStorage.setItem(preferenceKey, next);
            } catch {
                // Account synchronization and the in-memory locale work independently of this cache.
            }
        }
    } finally {
        synchronizing = false;
    }
}
function acquireBridge(): () => void {
    consumers += 1;
    if (consumers === 1) {
        synchronize(language(appI18n.language));
        const changed = (next: string) => synchronize(language(next));
        for (const instance of languageInstances) instance.on("languageChanged", changed);
        const stored = (event: StorageEvent) => {
            if (event.key === preferenceKey && (event.newValue === "zh" || event.newValue === "en"))
                synchronize(event.newValue);
        };
        if (typeof window !== "undefined") window.addEventListener("storage", stored);
        unsubscribe = () => {
            for (const instance of languageInstances) instance.off("languageChanged", changed);
            if (typeof window !== "undefined") window.removeEventListener("storage", stored);
        };
    }
    let active = true;
    return () => {
        if (!active) return;
        active = false;
        consumers -= 1;
        if (consumers === 0) {
            unsubscribe?.();
            unsubscribe = undefined;
        }
    };
}

/**
 * User language switching accepts only supported values and synchronizes the new value to the existing namespaces and
 * the restricted persisted preference; this entry does not reload the page, change component keys, or clear forms and
 * queries, so unsubmitted fields and report subscriptions keep their original ownership.
 */
export function setAppLanguage(next: string): void {
    if (next === "zh" || next === "en") synchronize(next);
}

/**
 * Each actual translation component subscribes to the app instance and owns the language bridge by reference count; a
 * desktop embedding shared pages on its own likewise gets full initialization and unmount cleanup, without importing
 * the Web route entry or retaining module-level event listeners permanently.
 */
export function useAppLocale() {
    const translation = useTranslation("app", { i18n: appI18n });
    const persist = useContext(PersistAppLocale);
    useEffect(() => (persist ? acquireBridge() : undefined), [persist]);
    return { language: language(translation.i18n.language), setLanguage: setAppLanguage };
}

/**
 * Format compact status labels while preserving a trailing ellipsis and whitespace.
 */
export function withoutFinalPeriod(text: string): string {
    return text.replace(/(?<!\.)[.。](\s*)$/u, "$1");
}

/**
 * Text conversion queries only explicitly registered display entries and preserves meaningful spaces at both ends of
 * JSX text and dynamic interpolation; unknown content is returned as-is, existing feedback messages can be converted
 * again via the Chinese or English alias, and user resource identifiers and request bodies do not pass through this
 * function.
 */
export function tx(source: string, values?: Record<string, unknown>): string {
    const key = source.trim();
    const canonical = aliases.get(key);
    if (!canonical) return source;
    const text = String(
        appI18n.t(canonical, {
            ...values,
            ns: "app",
            keySeparator: false,
            nsSeparator: false,
            returnObjects: false,
        }),
    );
    return (source.match(/^\s*/)?.[0] ?? "") + text + (source.match(/\s*$/)?.[0] ?? "");
}
