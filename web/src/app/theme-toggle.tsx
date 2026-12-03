/**
 * The theme toggle button is shared by the post-login header and the authentication pages. Clicking it switches the
 * root node's data-theme and color-scheme and tries to persist the choice to veriq.theme; when storage is blocked by
 * privacy settings, it still takes effect for the current page. The aria-label is fixed to "Dark mode", and
 * aria-pressed reflects the current dark state.
 */

import { useState } from "react";
import { tx } from "../i18n/locale";
import adminIcons from "../styles/admin-icons.svg?no-inline";
/**
 * Theme toggle: in dark mode the button shows a sun icon meaning it can switch back to light, and in light mode it
 * shows a moon icon; toggling does not remount forms or routes.
 */
export function ThemeToggle() {
    const [dark, setDark] = useState(() => document.documentElement.dataset.theme === "dark");
    function toggle() {
        const next = dark ? "light" : "dark";
        document.documentElement.dataset.theme = next;
        document.documentElement.style.colorScheme = next;
        setDark(!dark);
        try {
            localStorage.setItem("veriq.theme", next);
        } catch {
            // When privacy settings forbid writing the preference, the root node still holds the theme for the
            // current page, and the app keeps responding to further toggles.
        }
    }
    return (
        <button
            type="button"
            className="vq-theme-toggle"
            aria-label={tx("Dark mode")}
            aria-pressed={dark}
            onClick={toggle}
        >
            <svg className="vq-nav-icon" aria-hidden="true" width="16" height="16">
                <use href={`${adminIcons}#${dark ? "sun" : "moon"}`} />
            </svg>
        </button>
    );
}
