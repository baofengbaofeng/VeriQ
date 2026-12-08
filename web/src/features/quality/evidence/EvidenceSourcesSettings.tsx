import type { PlatformComponents } from "@veriq/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState, type FormEvent } from "react";
import { Button, Field, Input, Select, SelectItem } from "../../../components";
import { ErrorState } from "../../../components/ErrorState";
import { Spinner } from "../../../components/Spinner";
import { useAction } from "../../../components/ui";
import { tx, useAppLocale } from "../../../i18n/locale";
import { request } from "../../../transport/api";
import { useRequestLifetime } from "../../../transport/request-lifetime";
import { EvidenceConnections } from "./EvidenceConnections";
import "./quality-evidence.css";

type EvidenceSources = PlatformComponents["schemas"]["EvidenceSourcesEnvelope"]["data"];
type Repository = NonNullable<EvidenceSources["sourceRepository"]>;
type Change = PlatformComponents["schemas"]["EvidenceSourcesWrite"];
const noSource = "__none__";

export function EvidenceSourcesSettings({
    workspaceId,
    archived,
    signal,
}: {
    workspaceId: string;
    archived: boolean;
    signal?: AbortSignal;
}) {
    useAppLocale();
    const [opened, setOpened] = useState(false);
    return (
        <>
            <EvidenceConnections workspaceId={workspaceId} archived={archived} signal={signal} />
            <details className="vq-evidence-legacy" onToggle={(event) => event.currentTarget.open && setOpened(true)}>
                <summary>{tx("Legacy evidence settings")}</summary>
                {opened && (
                    <LegacyEvidenceSourcesSettings workspaceId={workspaceId} archived={archived} signal={signal} />
                )}
            </details>
        </>
    );
}

function LegacyEvidenceSourcesSettings({
    workspaceId,
    archived,
    signal,
}: {
    workspaceId: string;
    archived: boolean;
    signal?: AbortSignal;
}) {
    useAppLocale();
    const scope = useRequestLifetime(signal)?.signal;
    const client = useQueryClient();
    const action = useAction();
    const key = ["workspace", workspaceId, "evidence-sources"] as const;
    const path = `/workspaces/${encodeURIComponent(workspaceId)}/quality/evidence-sources`;
    const settings = useQuery({
        queryKey: key,
        enabled: !!scope,
        queryFn: ({ signal: current }) =>
            request<EvidenceSources>(path, "GET", undefined, scope ? AbortSignal.any([scope, current]) : current),
    });
    const data = settings.isSuccess && settings.isFetchedAfterMount ? settings.data : undefined;
    const save = (change: Change, trigger: HTMLElement | null) => {
        if (archived || action.busy || !scope) return;
        void action.submit(
            async (complete) => {
                const saved = await request<EvidenceSources>(path, "PUT", change, scope);
                client.setQueryData(key, saved);
                complete(tx("Evidence sources saved."));
            },
            { signal: scope, waitingFrom: trigger, dismissible: false },
        );
    };
    if (settings.error) return <ErrorState error={settings.error} retry={() => void settings.refetch()} />;
    if (!data) return <Spinner label={tx("Loading VeriQ…")} />;
    return <EvidenceSourcesForm key={data.revision} data={data} archived={archived} busy={action.busy} onSave={save} />;
}

function EvidenceSourcesForm({
    data,
    archived,
    busy,
    onSave,
}: {
    data: EvidenceSources;
    archived: boolean;
    busy: boolean;
    onSave: (change: Change, trigger: HTMLElement | null) => void;
}) {
    const [source, setSource] = useState<Repository>(data.sourceRepository ?? { url: "", ref: "" });
    const [knowledge, setKnowledge] = useState<Repository>(data.knowledgeRepository ?? { url: "", ref: "" });
    const [logSource, setLogSource] = useState(data.logSource ? `source:${data.logSource.key}` : noSource);
    const id = useId();
    function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        const trigger = (event.nativeEvent as SubmitEvent).submitter;
        const value = ({ url, ref }: Repository) => (url.trim() ? { url: url.trim(), ref: ref.trim() } : null);
        onSave(
            {
                revision: data.revision,
                sourceRepository: value(source),
                knowledgeRepository: value(knowledge),
                logSourceKey: logSource === noSource ? null : logSource.slice("source:".length),
            },
            trigger instanceof HTMLElement ? trigger : null,
        );
    }
    const disabled = archived || busy;
    return (
        <form className="vq-evidence-form" onSubmit={submit} aria-label={tx("Evidence sources")}>
            <RepositoryFields title="Source code repository" value={source} setValue={setSource} disabled={disabled} />
            <RepositoryFields
                title="Knowledge repository"
                value={knowledge}
                setValue={setKnowledge}
                disabled={disabled}
            />
            <Field label={tx("Log source")} htmlFor={id}>
                <Select
                    value={logSource}
                    onValueChange={setLogSource}
                    id={id}
                    disabled={disabled}
                    appearance="default-dropdown"
                >
                    <SelectItem value={noSource}>{tx("No log source")}</SelectItem>
                    {data.availableLogSources.map(({ key, kind, address }) => (
                        <SelectItem key={key} value={`source:${key}`}>
                            {kind} · {key} · {address}
                        </SelectItem>
                    ))}
                </Select>
            </Field>
            {!archived && (
                <div className="vq-actions">
                    <Button type="submit" disabled={busy}>
                        {tx("Save evidence sources")}
                    </Button>
                </div>
            )}
        </form>
    );
}

function RepositoryFields({
    title,
    value,
    setValue,
    disabled,
}: {
    title: string;
    value: Repository;
    setValue: (value: Repository) => void;
    disabled: boolean;
}) {
    const id = useId();
    const required = !!(value.url || value.ref);
    return (
        <fieldset className="vq-evidence-repository" disabled={disabled}>
            <legend>{tx(title)}</legend>
            <Field
                label={tx("Repository URL")}
                htmlFor={`${id}-url`}
                required={required}
                hint={tx("Evidence repository URL hint")}
            >
                <Input
                    id={`${id}-url`}
                    type="url"
                    required={required}
                    minLength={10}
                    maxLength={512}
                    pattern={String.raw`[Hh][Tt][Tt][Pp][Ss]://[^@\/?#]+/[^?#]+`}
                    value={value.url}
                    onChange={(event) => setValue({ ...value, url: event.target.value })}
                />
            </Field>
            <Field
                label={tx("Repository ref")}
                htmlFor={`${id}-ref`}
                required={required}
                hint={tx("Evidence repository ref hint")}
            >
                <Input
                    id={`${id}-ref`}
                    required={required}
                    maxLength={255}
                    pattern={String.raw`[A-Za-z0-9][A-Za-z0-9_.\/\-]{0,254}`}
                    value={value.ref}
                    onChange={(event) => setValue({ ...value, ref: event.target.value })}
                />
            </Field>
        </fieldset>
    );
}
