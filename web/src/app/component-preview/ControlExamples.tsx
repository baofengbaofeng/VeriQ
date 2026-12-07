import { useId, useState } from "react";
import { Avatar, Button, Field, IconButton, Select, SelectItem, Tooltip } from "../../components";
import { SettingsPanel, SettingsTabList } from "../../components/SettingsTabs";
import { SourceDiff, SourceEditor } from "../../components/SourceEditor";
import { StatusTag } from "../../components/StatusTag";
import { Notice } from "../../components/ui";
import icons from "../../styles/admin-icons.svg?no-inline";
import { type PreviewCopy, usePreviewCopy } from "./copy";

const buttonStyles = [
    { label: "primary", tone: "primary" },
    { label: "secondary", tone: "secondary" },
    { label: "danger", tone: "danger" },
    { label: "ghost", tone: "ghost" },
] as const;

export function ButtonExample() {
    const t = usePreviewCopy();
    const [last, setLast] = useState<PreviewCopy>();
    return (
        <div className="vq-preview-stack">
            <div className="vq-preview-controls">
                {buttonStyles.map(({ label, tone }) => (
                    <Button key={label} tone={tone} size="regular" onClick={() => setLast(label)}>
                        {t(label)}
                    </Button>
                ))}
                <Button size="regular" disabled>
                    {t("disabled")}
                </Button>
            </div>
            {last && <Notice message={t("lastAction") + t(last)} />}
        </div>
    );
}

export function IconButtonExample() {
    const t = usePreviewCopy();
    const [clicked, setClicked] = useState(false);
    return (
        <div className="vq-preview-stack">
            <IconButton aria-label={t("icon")} tooltip={t("icon")} onClick={() => setClicked(true)}>
                <svg aria-hidden="true" width="16" height="16">
                    <use href={`${icons}#settings`} />
                </svg>
            </IconButton>
            {clicked && <Notice message={t("lastAction") + t("icon")} />}
        </div>
    );
}

export function StatusExample() {
    const t = usePreviewCopy();
    const [ready, setReady] = useState(true);
    return (
        <div className="vq-preview-controls">
            <span aria-live="polite">
                <StatusTag tone={ready ? "success" : "warning"}>{t(ready ? "ready" : "paused")}</StatusTag>
            </span>
            <StatusTag tone="neutral">{t("neutral")}</StatusTag>
            <StatusTag tone="accent">{t("activeStatus")}</StatusTag>
            <StatusTag tone="warning">{t("warning")}</StatusTag>
            <StatusTag tone="danger">{t("failedStatus")}</StatusTag>
            <Button tone="secondary" onClick={() => setReady((current) => !current)}>
                {t("changeStatus")}
            </Button>
        </div>
    );
}

export function SelectExample() {
    const t = usePreviewCopy();
    const id = useId();
    const [status, setStatus] = useState("ready");
    return (
        <Field label={t("select")} htmlFor={id}>
            <Select id={id} value={status} onValueChange={setStatus}>
                <SelectItem value="ready">{t("ready")}</SelectItem>
                <SelectItem value="paused">{t("paused")}</SelectItem>
            </Select>
        </Field>
    );
}

export function TabsExample() {
    const t = usePreviewCopy();
    const id = useId();
    const [tab, setTab] = useState<"overview" | "details">("overview");
    return (
        <>
            <SettingsTabList
                tabs={[
                    { id: "overview", label: t("overview") },
                    { id: "details", label: t("details") },
                ]}
                selected={tab}
                activate={setTab}
                prefix={id}
                label={t("tabs")}
                className="vq-settings-tabs"
            />
            <SettingsPanel prefix={id} selected={tab} tab="overview">
                {t("aboutOverview")}
            </SettingsPanel>
            <SettingsPanel prefix={id} selected={tab} tab="details">
                {t("aboutDetails")}
            </SettingsPanel>
        </>
    );
}

export function AvatarExample() {
    return <Avatar name="VeriQ" />;
}

export function TooltipExample() {
    const t = usePreviewCopy();
    return (
        <Tooltip content={t("helpHint")}>
            <Button tone="secondary">{t("help")}</Button>
        </Tooltip>
    );
}

export const originalSource = '{\n  "name": "Example",\n  "enabled": true\n}';

export function SourceEditorExample({ source, setSource }: { source: string; setSource: (source: string) => void }) {
    return <SourceEditor value={source} onChange={setSource} automaticTabNavigation />;
}

export function SourceDiffExample({ source }: { source: string }) {
    return <SourceDiff original={originalSource} modified={source} />;
}
