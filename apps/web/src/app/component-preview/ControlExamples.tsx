import { useId, useState } from "react";
import { Avatar, Button, Field, IconButton, Select, SelectItem, Tooltip } from "../../components";
import { Spinner } from "../../components/Spinner";
import { useSampleState } from "./preview-state";
import { SourceDiff, SourceEditor } from "../../components/SourceEditor";
import { StatusTag } from "../../components/StatusTag";
import icons from "../../styles/admin-icons.svg?no-inline";
import { usePreviewCopy } from "./copy";

type ButtonTone = "primary" | "secondary" | "danger" | "ghost" | "disabled";

export function ButtonExample({ tone }: { tone: ButtonTone }) {
    const t = usePreviewCopy();
    const { state } = useSampleState();
    return (
        <div className="vq-preview-stack">
            <Button
                tone={tone === "disabled" ? "primary" : tone}
                disabled={tone === "disabled" || state !== "normal"}
                aria-busy={state === "busy" || undefined}
                size="regular"
            >
                {state === "busy" && <Spinner size="compact" />}
                {t(tone)}
            </Button>
        </div>
    );
}

export function IconButtonExample() {
    const t = usePreviewCopy();
    const { state } = useSampleState();
    return (
        <div className="vq-preview-stack">
            <IconButton disabled={state === "disabled"} aria-label={t("icon")} tooltip={t("icon")}>
                <svg aria-hidden="true" width="16" height="16">
                    <use href={`${icons}#settings`} />
                </svg>
            </IconButton>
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
            <Button tone="secondary" onClick={() => setReady((current) => !current)}>
                {t("changeStatus")}
            </Button>
        </div>
    );
}

export function SelectExample() {
    const t = usePreviewCopy();
    const { state } = useSampleState();
    const id = useId();
    const [status, setStatus] = useState("ready");
    return (
        <Field label={t("select")} htmlFor={id}>
            <Select
                disabled={state === "disabled"}
                placeholder={t("select")}
                id={id}
                value={state === "empty" ? "" : status}
                onValueChange={setStatus}
            >
                <SelectItem value="ready">{t("ready")}</SelectItem>
                <SelectItem value="paused">{t("paused")}</SelectItem>
            </Select>
        </Field>
    );
}

export function AvatarExample() {
    const t = usePreviewCopy();
    const { state } = useSampleState();
    return <Avatar name={state === "empty" ? "" : t("person")} />;
}

export function TooltipExample() {
    const t = usePreviewCopy();
    return (
        <Tooltip content={t("helpHint")}>
            <Button tone="secondary">{t("help")}</Button>
        </Tooltip>
    );
}

export function useOriginalSource() {
    const t = usePreviewCopy();
    return JSON.stringify({ name: t("exampleName"), enabled: true }, null, 2);
}

export function SourceEditorExample({ source, setSource }: { source: string; setSource: (source: string) => void }) {
    const { state } = useSampleState();
    return <SourceEditor readOnly={state === "readOnly"} value={source} onChange={setSource} automaticTabNavigation />;
}

export function SourceDiffExample({ source }: { source: string }) {
    const originalSource = useOriginalSource();
    const { state } = useSampleState();
    return (
        <SourceDiff
            original={originalSource}
            modified={state === "changed" ? originalSource.replace("true", "false") : source}
        />
    );
}
