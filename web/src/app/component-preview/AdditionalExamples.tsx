import { Spinner } from "../../components/Spinner";
import { ErrorState } from "../../components/ErrorState";
import { useSampleState } from "./preview-state";
import { useId, useState } from "react";
import { Checkbox, Radio, UuidText } from "@veriq/ui";
import { Field, Input, Textarea, ToggleSwitch } from "../../components";
import { OneTimeTokenField } from "../../components/OneTimeTokenField";
import { StatusTag } from "../../components/StatusTag";
import {
    DesktopDiagnostics,
    DesktopLanguageSelect,
    DesktopLogin,
    DesktopOriginField,
    DesktopSettingsSections,
} from "../../components/DesktopControls";
import { useAppLocale } from "../../i18n/locale";
import { usePreviewCopy } from "./copy";

const tagLabels = { neutral: "neutral", accent: "activeStatus", warning: "warning", danger: "failedStatus" } as const;
export function TagExample({ tone }: { tone: keyof typeof tagLabels }) {
    const t = usePreviewCopy();
    return <StatusTag tone={tone}>{t(tagLabels[tone])}</StatusTag>;
}

export function InputExample() {
    const { state } = useSampleState();
    const t = usePreviewCopy();
    return (
        <Field
            label={t("name")}
            required
            invalid={state === "invalid"}
            hint={t(state === "invalid" ? "invalidName" : "nameHint")}
        >
            <Input
                disabled={state === "disabled"}
                readOnly={state === "readOnly"}
                required
                maxLength={80}
                placeholder={t("person")}
            />
        </Field>
    );
}

export function NumberExample() {
    const { state } = useSampleState();
    const t = usePreviewCopy();
    return (
        <Field label={t("count")} invalid={state === "invalid"} hint={t("countHint")} required>
            <Input
                disabled={state === "disabled"}
                readOnly={state === "readOnly"}
                type="number"
                required
                key={state}
                defaultValue={state === "invalid" ? 4 : 1}
                min={0}
                max={3}
                step={1}
            />
        </Field>
    );
}

export function TextareaExample() {
    const { state } = useSampleState();
    const t = usePreviewCopy();
    return (
        <Field label={t("draft")} invalid={state === "invalid"} hint={state === "invalid" ? t("invalidNote") : ""}>
            <Textarea
                disabled={state === "disabled"}
                readOnly={state === "readOnly"}
                key={state}
                defaultValue={state === "invalid" ? t("draft").repeat(25) : ""}
                rows={3}
            />
        </Field>
    );
}

export function CheckboxExample() {
    const { state } = useSampleState();
    const t = usePreviewCopy();
    return (
        <div className="vq-preview-controls">
            <label className="check">
                <Checkbox disabled={state === "disabled"} defaultChecked />
                {t("sampleProduction")}
            </label>
            <label className="check">
                <Checkbox disabled={state === "disabled"} />
                {t("sampleStaging")}
            </label>
        </div>
    );
}

export function RadioExample() {
    const { state } = useSampleState();
    const t = usePreviewCopy();
    const name = useId();
    return (
        <div role="radiogroup" aria-label={t("status")} className="vq-preview-controls">
            <label className="check">
                <Radio disabled={state === "disabled"} name={name} value="ready" defaultChecked />
                {t("ready")}
            </label>
            <label className="check">
                <Radio disabled={state === "disabled"} name={name} value="paused" />
                {t("paused")}
            </label>
        </div>
    );
}

export function SwitchExample() {
    const { state } = useSampleState();
    const t = usePreviewCopy();
    const [checked, setChecked] = useState(true);
    return (
        <div className="vq-preview-controls">
            <ToggleSwitch
                disabled={state === "disabled"}
                label={t("status")}
                checked={checked}
                onClick={() => setChecked(!checked)}
            />
            {t(checked ? "ready" : "paused")}
        </div>
    );
}

export function CopyFieldExample() {
    const t = usePreviewCopy();
    return (
        <OneTimeTokenField
            token="VQ-DEMO-12345"
            label={t("token")}
            copyLabel={t("copy")}
            copiedLabel={t("copied")}
            copyError={t("valueCopyFailed")}
        />
    );
}

export function UuidExample() {
    const t = usePreviewCopy();
    return (
        <div className="vq-preview-controls">
            {t("sampleEnvironment")} <UuidText>85fcbe93-efb2-49ae-b905-2fd31a1eb349</UuidText>
        </div>
    );
}

export function DesktopLoginExample() {
    const { state } = useSampleState();
    const t = usePreviewCopy();
    return (
        <div className="vq-preview-stack">
            <DesktopLogin
                ready={state !== "loading"}
                busy={state === "busy"}
                error={state === "error" ? t("loginError") : undefined}
                loading={t("loadingState")}
                onLogin={() => undefined}
                onTools={() => undefined}
            />
        </div>
    );
}

export function DesktopLanguageExample() {
    const t = usePreviewCopy();
    const { language } = useAppLocale();
    const [choice, setChoice] = useState<typeof language>();
    return (
        <DesktopLanguageSelect
            labels={{ language: t("languageLabel"), zh: t("simplifiedChinese"), en: t("englishLanguage") }}
            language={choice ?? language}
            onChange={setChoice}
        />
    );
}

export function DesktopNavigationExample() {
    const { state } = useSampleState();
    const t = usePreviewCopy();
    const [section, setSection] = useState("connection");
    return (
        <div>
            <DesktopSettingsSections
                busy={state === "busy"}
                section={section}
                onChange={setSection}
                sections={[
                    ["connection", t("connection")],
                    ["diagnostics", t("diagnosticsTab")],
                ]}
            />
        </div>
    );
}

const localServers = ["http://127.0.0.1:8888", "http://127.0.0.1:8889"];
export function DesktopOriginExample({ local }: { local: boolean }) {
    const { state, reset } = useSampleState();
    const t = usePreviewCopy();
    const [origin, setOrigin] = useState(local ? localServers[0] : "https://veriq.example.com");
    return (
        <div className="desktop-settings-content">
            <DesktopOriginField
                value={state === "invalid" ? "https://" : origin}
                onChange={(value) => {
                    setOrigin(value);
                    if (state === "invalid") reset();
                }}
                options={local ? (state === "empty" ? [] : localServers) : undefined}
            />
            {state === "invalid" && <p role="alert">{t("invalidOrigin")}</p>}
            {state === "empty" && <p role="status">{t("empty")}</p>}
        </div>
    );
}

export function DesktopDiagnosticsExample() {
    const { state, reset } = useSampleState();
    const { language } = useAppLocale();
    const t = usePreviewCopy();
    if (state === "loading") return <Spinner label={t("loadingState")} />;
    if (state === "empty") return <p role="status">{t("empty")}</p>;
    if (state === "error") return <ErrorState error={new Error(t("queryError"))} retry={reset} />;
    return (
        <div className="desktop-settings-content">
            <DesktopDiagnostics
                entries={{
                    [language === "zh" ? "平台" : "Platform"]: "macOS",
                    [language === "zh" ? "架构" : "Architecture"]: "arm64",
                }}
            />
        </div>
    );
}
