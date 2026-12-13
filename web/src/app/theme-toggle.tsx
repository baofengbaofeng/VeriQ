/**
 * The sidebar account menu and authentication pages share the theme preference. A change updates
 * the document theme and color scheme and persists locally when storage is available.
 */

import { useCallback, useState } from "react";
import { tx } from "../i18n/locale";
import adminIcons from "../styles/admin-icons.svg?no-inline";
export function useThemePreference() {
    const [dark, setDark] = useState(() => document.documentElement.dataset.theme === "dark");
    const changeTheme = useCallback((next: "light" | "dark") => {
        document.documentElement.dataset.theme = next;
        document.documentElement.style.colorScheme = next;
        setDark(next === "dark");
        try {
            localStorage.setItem("veriq.theme", next);
        } catch {
            // When privacy settings forbid writing the preference, the root node still holds the theme for the
            // current page, and the app keeps responding to further toggles.
        }
    }, []);
    return { dark, changeTheme, toggle: () => changeTheme(dark ? "light" : "dark") };
}

export function ThemeToggle({ onChange }: { onChange?: (dark: boolean) => void }) {
    const { dark, toggle } = useThemePreference();
    return (
        <button
            type="button"
            className="vq-theme-toggle"
            aria-label={tx("Dark mode")}
            aria-pressed={dark}
            onClick={() => {
                toggle();
                onChange?.(!dark);
            }}
        >
            <svg className="vq-nav-icon" aria-hidden="true" width="16" height="16">
                <use href={`${adminIcons}#${dark ? "sun" : "moon"}`} />
            </svg>
        </button>
    );
}
