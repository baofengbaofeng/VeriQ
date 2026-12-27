/**
 * The app locale and keyboard navigation components preserve native interaction semantics.
 */
import { useId, type ComponentProps, type ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { ConfirmDialog as SharedConfirmDialog } from "@veriq/ui";
import { appI18n, tx, useAppLocale, type AppLanguage } from "./locale";
import { OperationFeedbackProvider } from "../components/operation-feedback";
import { useInlineFormValidation } from "../components/inline-form-validation";
import adminIcons from "../styles/admin-icons.svg?no-inline";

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
 * button plus a radio menu; the default trigger shows the current language name and a dropdown arrow, while the
 * iconOnly trigger is a round icon button matching the theme toggle on authentication pages.
 */
export function LanguageDropdown({ iconOnly = false }: { iconOnly?: boolean }) {
    const { language, setLanguage } = useAppLocale();
    return <LanguageMenu language={language} onChange={setLanguage} iconOnly={iconOnly} />;
}

/**
 * The desktop host also persists the choice when an account owns the window.
 */
export function LanguageMenu({
    language,
    onChange,
    iconOnly = false,
    labels,
}: {
    language: AppLanguage;
    onChange: (next: AppLanguage) => void;
    iconOnly?: boolean;
    labels?: Record<AppLanguage | "language", string>;
}) {
    const names = labels ?? { zh: "中文", en: "English" };
    const active = names[language];
    return (
        <DropdownMenu.Root>
            <DropdownMenu.Trigger
                className={iconOnly ? "vq-language-toggle" : "vq-filter-button"}
                aria-label={iconOnly ? active : labels?.language}
            >
                {iconOnly ? (
                    <svg className="vq-nav-icon" aria-hidden="true" width="16" height="16">
                        <use href={`${adminIcons}#globe`} />
                    </svg>
                ) : (
                    <>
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
                    </>
                )}
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
                <DropdownMenu.Content className="vq-dropdown" align="start" sideOffset={4} collisionPadding={8}>
                    <DropdownMenu.RadioGroup
                        value={language}
                        onValueChange={(next) => {
                            if (next === "en" || next === "zh") onChange(next);
                        }}
                    >
                        <DropdownMenu.RadioItem value="zh" className="vq-dropdown-item">
                            {names.zh}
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
                            {names.en}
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
 * Let the employee explicitly skip navigation and enter the main content.
 */
export function AccessibilityNavigation() {
    useAppLocale();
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
