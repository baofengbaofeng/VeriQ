import { ErrorState, requestErrorMessage } from "../../../components/ErrorState";
import { useQueries } from "@tanstack/react-query";
import { useSelectedOptions } from "../../../components/collection-page";
import type { PageQuery } from "../../../lib/page-query";
import { tx } from "../../../i18n/locale";
import { useId, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import * as Dialog from "@radix-ui/react-dialog";
import { workspaceApi } from "../../workspaces/adapters";
import { Button, Field } from "../../../components";
import { useOperationFeedback } from "../../../components/operation-feedback";
import { CloudResourceAdapter, type ResourceAdapter, type Resource } from "../adapters";
import { SearchCombobox } from "../../../components/SearchCombobox";
import { useEditorTranslationOptions } from "../i18n";
import { ResourceLifetime } from "../editor-support";

export const datasetDialogSelect = "vq-dataset-dialog-select";

/**
 * * Create and copy dialogs on the dataset list reuse the centered layout and close behavior, while each child form
 * owns its request state and the focus to restore after closing.
 */
export function DatasetActionDialog({
    open,
    title,
    busy,
    initialFocus,
    onClose,
    onAfterClose,
    children,
}: {
    open: boolean;
    title: string;
    busy: boolean;
    initialFocus?: RefObject<HTMLElement>;
    onClose: () => void;
    onAfterClose: () => void;
    children: ReactNode;
}) {
    return (
        <Dialog.Root
            open={open}
            onOpenChange={(nextOpen) => {
                if (!nextOpen) onClose();
            }}
        >
            <Dialog.Portal>
                <Dialog.Overlay className="vq-overlay vq-workspace-overlay" />
                <Dialog.Content
                    className="vq-dialog vq-workspace-dialog"
                    aria-describedby={undefined}
                    onOpenAutoFocus={(event) => {
                        if (!initialFocus?.current) return;
                        event.preventDefault();
                        initialFocus.current.focus();
                    }}
                    onEscapeKeyDown={(event) => {
                        if (busy) event.preventDefault();
                    }}
                    onPointerDownOutside={(event) => event.preventDefault()}
                    onCloseAutoFocus={(event) => {
                        event.preventDefault();
                        onAfterClose();
                    }}
                >
                    <div className="vq-card-heading">
                        <Dialog.Title>{title}</Dialog.Title>
                        <Dialog.Close className="vq-sheet-close" aria-label={tx("Close")} disabled={busy}>
                            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16">
                                <path d="m4 4 8 8m0-8-8 8" stroke="currentColor" strokeWidth="1.5" />
                            </svg>
                        </Dialog.Close>
                    </div>
                    {children}
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    );
}

/**
 * The workspace list is paged per the current session and shows only source workspaces that can be downloaded;
 * version queries and copy writes remain bound to the target adapter.
 * Search results contain no bodies, and submission uses the selected published version ID so the server rechecks
 * authorization for both workspaces.
 */
type DatasetCopyFormProps = {
    target: string;
    adapter: ResourceAdapter;
    parent: AbortSignal;
    webConsole: boolean;
    centered: boolean;
    canCopy: () => boolean;
    onBusyChange?: (busy: boolean) => void;
    onCopied: (resource: Resource) => void;
};

export function DatasetCopyForm({ parent, ...props }: DatasetCopyFormProps) {
    return (
        <ResourceLifetime parent={parent}>
            {(signal) => <DatasetCopyFields {...props} signal={signal} />}
        </ResourceLifetime>
    );
}

/**
 * Merge only backend pages the user explicitly loaded, and re-read the selected item precisely separately, so
 * searching and collapsing batches do not lose the selection.
 */
function PagedResourceCombobox<Row>({
    id,
    value,
    onChange,
    queryKey,
    read,
    readSelected,
    rowId,
    rowLabel,
    signal,
    disabled,
    enabled = true,
    placeholder,
    toggleLabel,
    emptyLabel,
    "aria-describedby": describedBy,
}: {
    id: string;
    value: string;
    onChange: (value: string) => void;
    queryKey: readonly unknown[];
    read: (params: PageQuery, signal: AbortSignal) => Promise<{ items: Row[]; totalPages: number }>;
    readSelected: (id: string, signal: AbortSignal) => Promise<Row | undefined>;
    rowId: (row: Row) => string;
    rowLabel: (row: Row) => string;
    signal: AbortSignal;
    disabled: boolean;
    enabled?: boolean;
    placeholder: string;
    toggleLabel: string;
    emptyLabel: string;
    "aria-describedby"?: string;
}) {
    const { t } = useTranslation(undefined, useEditorTranslationOptions);
    const [search, setSearch] = useState("");
    const [query, setQuery] = useState({ search: "", pages: 1 });
    const searching = search.trim() !== query.search;
    useEffect(() => {
        if (!searching) return;
        const timer = setTimeout(() => setQuery({ search: search.trim(), pages: 1 }), 250);
        return () => clearTimeout(timer);
    }, [search, searching]);
    const batches = useQueries({
        queries: Array.from({ length: query.pages }, (_, index) => {
            const params = { page: index + 1, size: 100, q: query.search || undefined };
            return {
                queryKey: [...queryKey, params],
                queryFn: ({ signal: qs }: { signal: AbortSignal }) => read(params, AbortSignal.any([signal, qs])),
                enabled,
                gcTime: 0,
            };
        }),
    });
    const rows = [
        ...new Map(batches.flatMap((batch) => batch.data?.items ?? []).map((row) => [rowId(row), row])).values(),
    ];
    const available = useSelectedOptions([...queryKey, "selected"], [value], rows, rowId, (id, qs) =>
        readSelected(id, AbortSignal.any([signal, qs])),
    );
    const selected = available.find((row) => rowId(row) === value);
    const error = batches.find((batch) => batch.error)?.error;
    return (
        <SearchCombobox
            id={id}
            value={value}
            label={selected ? rowLabel(selected) : value || tx("选择 / Select")}
            options={[
                ...(!search.trim() && rows.length ? [{ id: "", label: tx("选择 / Select") }] : []),
                ...(searching ? [] : rows).map((row) => ({ id: rowId(row), label: rowLabel(row) })),
            ]}
            search={search}
            onSearch={setSearch}
            onReset={() => {
                setSearch("");
                setQuery({ search: "", pages: 1 });
            }}
            onChange={onChange}
            more={query.pages < (batches[0]?.data?.totalPages ?? 0)}
            less={query.pages > 1}
            onMore={() => setQuery((current) => ({ ...current, pages: current.pages + 1 }))}
            onLess={() => setQuery((current) => ({ ...current, pages: current.pages - 1 }))}
            busy={enabled && (searching || batches.some((batch) => batch.isFetching))}
            error={error}
            errorContent={
                error && (
                    <ErrorState
                        error={error}
                        retry={() => {
                            for (const batch of batches) if (batch.error) void batch.refetch();
                        }}
                    />
                )
            }
            disabled={disabled}
            placeholder={placeholder}
            toggleLabel={toggleLabel}
            loadingLabel={t("loading")}
            emptyLabel={emptyLabel}
            required
            aria-describedby={describedBy}
        />
    );
}

function DatasetCopyFields({
    target,
    adapter,
    signal,
    webConsole,
    centered,
    canCopy,
    onBusyChange,
    onCopied,
}: Omit<DatasetCopyFormProps, "parent"> & { signal: AbortSignal }) {
    const { t } = useTranslation(undefined, useEditorTranslationOptions);
    const { showSuccess, showFailure } = useOperationFeedback();
    const sourceId = useId();
    const versionId = useId();
    const keyId = useId();
    const nameId = useId();
    const [source, setSource] = useState("");
    const [version, setVersion] = useState("");
    const [busy, setBusy] = useState(false);
    const request = useRef(false);
    const submit = (
        <Button type="submit" size={webConsole ? "regular" : undefined} disabled={busy || !version}>
            {t("copySubmit")}
        </Button>
    );
    return (
        <form
            className={
                centered
                    ? "vq-workspace-form vq-workspace-compact-form"
                    : webConsole
                      ? "vq-create vq-resource-copy"
                      : "vq-create"
            }
            aria-busy={centered && busy ? true : undefined}
            onSubmit={async (event) => {
                event.preventDefault();
                if (request.current || !source || !version || !canCopy()) return;
                const fields = new FormData(event.currentTarget);
                // Record the request synchronously before updating button state, preventing duplicate submission
                // before event batching or closing a copy dialog still writing via the Escape key.
                request.current = true;
                onBusyChange?.(true);
                setBusy(true);
                try {
                    const resource = await adapter.copyDataset(
                        {
                            sourceWorkspaceId: source,
                            sourceDatasetVersionId: version,
                            key: String(fields.get("key")),
                            name: String(fields.get("name")),
                        },
                        signal,
                    );
                    signal.throwIfAborted();
                    if (centered) onCopied(resource);
                    else {
                        showSuccess(t("copied"), () => {
                            if (!signal.aborted && canCopy()) onCopied(resource);
                        });
                    }
                } catch (reason) {
                    if (!signal.aborted) showFailure(requestErrorMessage(reason));
                } finally {
                    request.current = false;
                    onBusyChange?.(false);
                    if (!signal.aborted) setBusy(false);
                }
            }}
        >
            <Field htmlFor={sourceId} label={t("copySource")} hint={t("copySourceHint")} required>
                <PagedResourceCombobox
                    id={sourceId}
                    disabled={busy}
                    signal={signal}
                    queryKey={["workspace", target, "dataset-copy-workspaces"]}
                    read={(params, qs) =>
                        workspaceApi.workspaces(
                            { ...params, role: "OWNER,ADMIN,EDITOR,EXECUTOR", excludeId: target },
                            qs,
                        )
                    }
                    readSelected={(id, qs) => workspaceApi.workspace(id, qs)}
                    rowId={(row) => row.id}
                    rowLabel={(row) => row.name}
                    placeholder={tx("Search Workspaces")}
                    toggleLabel={t("copySource")}
                    emptyLabel={tx("No matching workspaces.")}
                    value={source}
                    onChange={(selection) => {
                        setSource(selection);
                        setVersion("");
                    }}
                />
            </Field>
            <Field htmlFor={versionId} label={t("copyVersion")} hint={t("copyVersionHint")} required>
                <PagedResourceCombobox
                    key={source}
                    id={versionId}
                    disabled={busy || !source}
                    enabled={!!source}
                    signal={signal}
                    queryKey={["workspace", target, "dataset-copy-versions", source]}
                    read={(params, qs) => adapter.listDatasetCopySources(source, params, qs)}
                    readSelected={async (id, qs) => {
                        const selected = await new CloudResourceAdapter(source).versionOption(id, qs);
                        return selected.kind === "DATASET"
                            ? {
                                  resourceId: selected.resourceId,
                                  key: selected.resourceKey,
                                  name: selected.resourceName,
                                  versionId: selected.id,
                                  versionNo: selected.versionNo,
                              }
                            : undefined;
                    }}
                    rowId={(row) => row.versionId}
                    rowLabel={(row) => `${row.name} · ${row.key} · v${row.versionNo}`}
                    placeholder={tx("Search versions")}
                    toggleLabel={t("copyVersion")}
                    emptyLabel={t("copyNoVersions")}
                    value={version}
                    onChange={setVersion}
                />
            </Field>
            <Field
                htmlFor={keyId}
                label={t("columnKey")}
                hint={centered ? t("copyKeyHint") : undefined}
                longHint={centered ? undefined : t("copyKeyHint")}
                required
            >
                <input
                    id={keyId}
                    name="key"
                    aria-label={t("columnKey")}
                    required
                    disabled={busy}
                    maxLength={160}
                    pattern="[A-Za-z_][A-Za-z0-9_.\-]*"
                />
            </Field>
            <Field htmlFor={nameId} label={t("columnName")} hint={t("copyNameHint")} required>
                <input id={nameId} name="name" aria-label={t("columnName")} required disabled={busy} maxLength={160} />
            </Field>
            {centered ? (
                <div className="vq-workspace-form-actions">
                    <Dialog.Close asChild>
                        <Button tone="secondary" size="regular" disabled={busy}>
                            {tx("Cancel")}
                        </Button>
                    </Dialog.Close>
                    {submit}
                </div>
            ) : (
                submit
            )}
        </form>
    );
}
