import { DialogActions } from "@veriq/ui";
import { requestErrorMessage } from "../../../components/ErrorState";
import { tx } from "../../../i18n/locale";
import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as Dialog from "@radix-ui/react-dialog";
import { workspaceApi } from "../../workspaces/adapters";
import { Button, Field } from "../../../components";
import { useOperationFeedback } from "../../../components/operation-feedback";
import { CloudResourceAdapter, type ResourceAdapter, type Resource } from "../adapters";
import { PagedSearchCombobox } from "../../../components/PagedSearchCombobox";
import { useEditorTranslationOptions } from "../i18n";
import { ResourceLifetime, resourceNamePattern } from "../editor-support";

export const datasetDialogSelect = "vq-dataset-dialog-select";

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
    const { showPending, showFailure } = useOperationFeedback();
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
            className={centered ? "vq-workspace-form vq-workspace-compact-form" : "vq-resource-copy"}
            aria-busy={busy || undefined}
            onSubmit={async (event) => {
                event.preventDefault();
                if (request.current || !source || !version || !canCopy()) return;
                const fields = new FormData(event.currentTarget);
                const trigger = (event.nativeEvent as SubmitEvent).submitter ?? event.currentTarget;
                // Record the request synchronously before updating button state, preventing duplicate submission
                // before event batching or closing a copy dialog still writing via the Escape key.
                const pending = centered
                    ? undefined
                    : showPending(t("copying"), {
                          trigger,
                          dismissible: false,
                          onClose() {},
                      });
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
                    if (!pending) onCopied(resource);
                    else {
                        pending.complete("success", t("copied"), undefined, () => {
                            if (!signal.aborted && canCopy()) onCopied(resource);
                        });
                    }
                } catch (reason) {
                    if (signal.aborted) pending?.dismiss();
                    else if (pending) pending.complete("failure", requestErrorMessage(reason));
                    else showFailure(requestErrorMessage(reason), trigger);
                } finally {
                    request.current = false;
                    onBusyChange?.(false);
                    if (!signal.aborted) setBusy(false);
                }
            }}
        >
            <Field htmlFor={sourceId} label={t("copySource")} hint={t("copySourceHint")} required>
                <PagedSearchCombobox
                    eager
                    gcTime={0}
                    required
                    emptyOption={{ label: tx("选择 / Select"), when: "unfiltered-with-results" }}
                    loadingLabel={t("loading")}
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
                    fallbackLabel={source || tx("选择 / Select")}
                    value={source}
                    onChange={(selection) => {
                        setSource(selection);
                        setVersion("");
                    }}
                />
            </Field>
            <Field htmlFor={versionId} label={t("copyVersion")} hint={t("copyVersionHint")} required>
                <PagedSearchCombobox
                    eager
                    gcTime={0}
                    required
                    emptyOption={{ label: tx("选择 / Select"), when: "unfiltered-with-results" }}
                    loadingLabel={t("loading")}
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
                    singleLineOptions
                    columnHeaders={[tx("Name"), tx("Key"), tx("Version")]}
                    rowColumns={(row) => [row.name, row.key, `v${row.versionNo}`]}
                    selectionSummary={([primary, code, version]) => ({ primary, code, version })}
                    placeholder={tx("Search versions")}
                    toggleLabel={t("copyVersion")}
                    emptyLabel={t("copyNoVersions")}
                    fallbackLabel={version || tx("选择 / Select")}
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
                    onInput={(event) => {
                        event.currentTarget.value = event.currentTarget.value.toUpperCase();
                    }}
                    pattern="[A-Z_][A-Z0-9_.\-]*"
                />
            </Field>
            <Field htmlFor={nameId} label={t("columnName")} hint={t("copyNameHint")} required>
                <input
                    id={nameId}
                    name="name"
                    aria-label={t("columnName")}
                    required
                    disabled={busy}
                    pattern={resourceNamePattern.source}
                />
            </Field>
            {centered ? (
                <DialogActions>
                    <Dialog.Close asChild>
                        <Button tone="secondary" size="regular" disabled={busy}>
                            {tx("Cancel")}
                        </Button>
                    </Dialog.Close>
                    {submit}
                </DialogActions>
            ) : (
                submit
            )}
        </form>
    );
}
