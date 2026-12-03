/**
 * Language preference accepts only Chinese or English for which entries are provided, and falls back to the browser's
 * preferred language when reading fails without blocking app startup; this module has no React, business instance, or
 * event listener dependency, so each independent translation instance can obtain a consistent language on first
 * initialization.
 */
export type AppLanguage = "zh" | "en";
/**
 * The browser may report regional variants such as zh-CN, but the app persists only the exact zh or en; other browser
 * languages uniformly use English resources, and arbitrary input is never accepted as a dynamic namespace or local
 * file path.
 */
export function normalizeLanguage(value: string): AppLanguage {
    return /^zh(?:-|$)/i.test(value) ? "zh" : "en";
}
/**
 * Only a validated preference can override the browser language, and the in-memory experience is retained when
 * privacy mode blocks localStorage; reading the language does not access the server, account credentials, or cookies,
 * nor does it write arbitrary unsupported language values.
 */
export function initialLanguage(): AppLanguage {
    if (typeof window !== "undefined") {
        try {
            const saved = window.localStorage.getItem("veriq.language");
            if (saved === "zh" || saved === "en") return saved;
        } catch {
            // Non-sensitive preference storage blocked by browser policy only affects the ability to remember across
            // refresh; it does not change any identity or authorization state. Falling back to the current browser
            // language still ensures the whole app and every editor instance use the same set of entries on first
            // paint.
        }
    }
    return normalizeLanguage(typeof navigator === "undefined" ? "en" : navigator.language);
}
