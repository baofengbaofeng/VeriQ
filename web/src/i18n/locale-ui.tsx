/**
 * The app locale and keyboard navigation components render real React controls directly and preserve native interaction
 * semantics, and the language preference updates through a shared instance; route focus changes only with the page path
 * and must not steal the user's current cursor because of field editing, report refresh, or language switching.
 */
import { useLayoutEffect, useId, useRef, type ComponentProps, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { I18nextProvider } from "react-i18next";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { ConfirmDialog as SharedConfirmDialog } from "@veriq/ui";
import { appI18n, tx, useAppLocale } from "./locale";
import { OperationFeedbackProvider } from "../components/operation-feedback";
import { useInlineFormValidation } from "../components/inline-form-validation";

/**
 * The global Provider explicitly binds the app instance, and when embedded in a host it can still reuse the same state
 * and cleanup boundary; it does not put the language into the subtree key, nor does switching languages trigger the
 * unmount and remount of routes, Workspace, or the resource editor.
 */
export function AppLocaleProvider({ children }: { children: ReactNode }) {
    useAppLocale();
    useInlineFormValidation();
    return (
        <I18nextProvider i18n={appI18n}>
            <OperationFeedbackProvider>{children}</OperationFeedbackProvider>
        </I18nextProvider>
    );
}

/**
 * The shared language control uses a real label association and a native select; keyboard arrow keys, screen readers,
 * and form focus all follow browser behavior; the Chinese and English options use each language's native name and
 * accept only the two supported persisted language values.
 */
export function LanguageControl() {
    const { language, setLanguage } = useAppLocale();
    const id = useId();
    return (
        <label htmlFor={id} className="veriq-language">
            {tx("Language")}
            <select id={id} value={language} onChange={(event) => setLanguage(event.target.value)}>
                <option value="zh">中文</option>
                <option value="en">English</option>
            </select>
        </label>
    );
}

/**
 * The language dropdown switch reuses the TailAdmin Default Dropdown appearance, replacing the native select with a
 * button plus a radio menu; the trigger shows only the current language name and a dropdown arrow, and once opened the
 * RadioGroup makes a mutually exclusive choice between the two persisted language values.
 */
export function LanguageDropdown() {
    const { language, setLanguage } = useAppLocale();
    const active = language === "zh" ? "中文" : "English";
    return (
        <DropdownMenu.Root>
            <DropdownMenu.Trigger className="vq-filter-button">
                {active}
                <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none">
                    <path
                        d="m3 4.5 3 3 3-3"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                    />
                </svg>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
                <DropdownMenu.Content className="vq-dropdown" align="start" sideOffset={4} collisionPadding={8}>
                    <DropdownMenu.RadioGroup value={language} onValueChange={setLanguage}>
                        <DropdownMenu.RadioItem value="zh" className="vq-dropdown-item">
                            中文
                            <DropdownMenu.ItemIndicator className="vq-dropdown-check">
                                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 14 14" fill="none">
                                    <path
                                        d="m3 7.5 2.5 2.5L11 4.5"
                                        stroke="currentColor"
                                        strokeWidth="1.5"
                                        strokeLinecap="round"
                                        strokeLinejoin="round"
                                    />
                                </svg>
                            </DropdownMenu.ItemIndicator>
                        </DropdownMenu.RadioItem>
                        <DropdownMenu.RadioItem value="en" className="vq-dropdown-item">
                            English
                            <DropdownMenu.ItemIndicator className="vq-dropdown-check">
                                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 14 14" fill="none">
                                    <path
                                        d="m3 7.5 2.5 2.5L11 4.5"
                                        stroke="currentColor"
                                        strokeWidth="1.5"
                                        strokeLinecap="round"
                                        strokeLinejoin="round"
                                    />
                                </svg>
                            </DropdownMenu.ItemIndicator>
                        </DropdownMenu.RadioItem>
                    </DropdownMenu.RadioGroup>
                </DropdownMenu.Content>
            </DropdownMenu.Portal>
        </DropdownMenu.Root>
    );
}

/**
 * Path navigation focuses the heading when the layout commits; when an employee has already started operating a menu
 * entry or expanded a selector, the newer focus intent is preserved.
 * Query parameters and language changes do not reset focus, and the first open does not steal input focus already
 * owned by the browser or autofill.
 */
export function AccessibilityNavigation() {
    useAppLocale();
    const { pathname } = useLocation();
    const previous = useRef(pathname);
    useLayoutEffect(() => {
        if (previous.current === pathname) return;
        previous.current = pathname;
        const active = document.activeElement;
        if (
            active instanceof Element &&
            (active.closest('[role="menu"][data-state="open"]') ||
                active.matches('[aria-haspopup="menu"], [role="combobox"][aria-expanded="true"]'))
        )
            return;
        const main = document.getElementById("main-content");
        const heading = main?.querySelector<HTMLElement>("h1[tabindex='-1']");
        (heading ?? main)?.focus({ preventScroll: true });
    }, [pathname]);
    return (
        <a href="#main-content" className="veriq-skip-link">
            {tx("Skip to main content")}
        </a>
    );
}

/**
 * The Web confirmation dialog reuses the existing Radix capabilities for focus trapping, Escape closing, and trigger
 * focus restoration, passing only the confirmation and cancel copy for the current language; the shared package's
 * default behavior, execution callbacks, and dialog permissions are not reimplemented here.
 */
export function ConfirmDialog(props: ComponentProps<typeof SharedConfirmDialog>) {
    useAppLocale();
    return (
        <SharedConfirmDialog
            {...props}
            title={tx(props.title)}
            trigger={typeof props.trigger === "string" ? tx(props.trigger) : props.trigger}
            cancelLabel={props.cancelLabel ?? tx("Cancel")}
            confirmLabel={props.confirmLabel ?? tx("Confirm")}
        />
    );
}
