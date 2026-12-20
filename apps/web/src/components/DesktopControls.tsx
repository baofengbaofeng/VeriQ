import { useId, type ReactNode } from "react";
import { Button } from "./Button";
import { useAppLocale, type AppLanguage } from "../i18n/locale";
import "./desktop-controls.css";

/** Host callbacks own authorization and local tool navigation. */
export function DesktopLogin({
    busy,
    ready,
    error,
    loading,
    onLogin,
    onTools,
}: {
    busy: boolean;
    ready: boolean;
    error?: string | undefined;
    loading: string;
    onLogin: (trigger: HTMLElement) => void;
    onTools: () => void;
}) {
    const zh = useAppLocale().language === "zh";
    return (
        <div className="desktop-login">
            <p>
                {zh
                    ? "在系统浏览器中完成授权后，桌面端会自动打开你的工作区。"
                    : "Authorize VeriQ in your browser. Your workspace will open here automatically."}
            </p>
            {error && <p role="alert">{error}</p>}
            <Button
                pendingLabel={busy || !ready ? loading : undefined}
                onClick={(event) => onLogin(event.currentTarget)}
            >
                {zh ? "使用浏览器登录" : "Sign in with browser"}
            </Button>
            <Button tone="ghost" disabled={busy} onClick={onTools}>
                {zh ? "本机工具" : "Desktop tools"}
            </Button>
        </div>
    );
}

export function DesktopLanguageSelect({
    labels = { language: "语言 / Language", zh: "简体中文", en: "English" },
    language,
    onChange,
}: {
    labels?: Record<AppLanguage | "language", string>;
    language: string;
    onChange: (language: AppLanguage) => void;
}) {
    return (
        <select
            className="vq-filter-button"
            aria-label={labels.language}
            value={language}
            onChange={(event) => {
                const next = event.target.value;
                if (next === "zh" || next === "en") onChange(next);
            }}
        >
            <option value="zh">{labels.zh}</option>
            <option value="en">{labels.en}</option>
        </select>
    );
}

export function DesktopSettingsSections({
    sections,
    section,
    onChange,
    busy,
    children,
}: {
    sections: readonly [string, string][];
    section: string;
    onChange: (section: string) => void;
    busy?: boolean;
    children?: ReactNode;
}) {
    return (
        <div className="desktop-settings-sections">
            {sections.map(([key, title]) => (
                <Button
                    key={key}
                    tone="ghost"
                    aria-pressed={section === key}
                    disabled={busy}
                    onClick={() => onChange(key)}
                >
                    {title}
                </Button>
            ))}
            {children}
        </div>
    );
}

/** An explicit list limits source builds to the origins supplied by the launcher, even when it is empty. */
export function DesktopOriginField({
    value,
    onChange,
    options,
}: {
    value: string;
    onChange: (origin: string) => void;
    options?: readonly string[] | undefined;
}) {
    const id = useId();
    const zh = useAppLocale().language === "zh";
    return (
        <label htmlFor={id}>
            <span className="field-required" aria-hidden="true">
                *
            </span>
            {zh ? "服务端地址" : "Server origin"}
            {options ? (
                <select id={id} required value={value} onChange={(event) => onChange(event.target.value)}>
                    {options.map((origin) => (
                        <option key={origin} value={origin}>
                            {origin}
                        </option>
                    ))}
                </select>
            ) : (
                <input
                    id={id}
                    required
                    type="url"
                    value={value}
                    placeholder="https://veriq.example.com"
                    onChange={(event) => onChange(event.target.value)}
                />
            )}
        </label>
    );
}

export function DesktopDiagnostics({ entries }: { entries: Record<string, string | undefined> }) {
    return (
        <dl>
            {Object.entries(entries).map(([key, value]) => (
                <div key={key}>
                    <dt>{key}</dt>
                    <dd>{String(value)}</dd>
                </div>
            ))}
        </dl>
    );
}
