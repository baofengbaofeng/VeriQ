import type { PlatformComponents } from "@veriq/contracts";
import { attachmentFileBytes } from "@veriq/contracts";
import { DialogActions } from "@veriq/ui";
import { useQueryClient } from "@tanstack/react-query";
import { Check, ExternalLink, History, Link2, Plus, Trash2, Upload, UserRound } from "lucide-react";
import { useContext, useId, useLayoutEffect, useRef, useState } from "react";
import { Button, Field, FileInput, IconButton, Tooltip } from "../../../components";
import { retryTable } from "../../../components/ErrorState";
import { modalPageFocusFallback } from "../../../components/modal-escape";
import { FormDialog } from "../../../components/FormDialog";
import { StatusTag } from "../../../components/StatusTag";
import { TableFilters } from "../../../components/TableFilters";
import {
    RowActions,
    RowActionSlot,
    TableActionCell,
    TableActionHeader,
    IconLink,
} from "../../../components/TableActions";
import { useCollectionPage } from "../../../components/collection-page";
import { useOperationFeedback } from "../../../components/operation-feedback";
import {
    DataTable,
    Table,
    TableBody,
    TableSearch,
    TableStateCell,
    TableViewport,
} from "../../../components/table-view";
import { useTableTimestamp } from "../../../i18n/display-time-zone";
import { tx, useAppLocale } from "../../../i18n/locale";
import { pageQueryString } from "../../../lib/page-query";
import { ApiError, request } from "../../../transport/api";
import { useRequestLifetime } from "../../../transport/request-lifetime";
import { uploadStepFile } from "../../../transport/step-files";
import { Auth } from "../../accounts/auth-context";
import { useAgentWindow } from "../../agent/agent-window";
import type { Workspace } from "../adapters";
import { hasWorkspacePermission } from "../workspace-access";
import { fileSize } from "../../../lib/attachment-size";
import { FileActions, FileDetails, FileDrawer, type Version } from "./FileDetails";
import "./library.css";

type FileRow = PlatformComponents["schemas"]["LibraryFile"];
type Choose = (item: Version) => void;
type FileInspection = { file: FileRow; history: boolean };
const inputs = {
    LIBRARY: "Attachment library",
    STEP_FILE: "Step uploads",
};
const originals = {
    REQUIREMENT: "Requirement attachments",
    DEFECT: "Defect attachments",
    ASSISTANT: "My Agent attachments",
};
const sources = { ...inputs, ...originals };
const types = {
    text: "Text files",
    document: "Document files",
    image: "Image files",
    archive: "Archive files",
    other: "Other files",
};
const choices = (items: Record<string, string>) => Object.entries(items).map(([key, name]) => [key, tx(name)] as const);
const reusable = (row: FileRow) => row.source === "LIBRARY" || row.source === "STEP_FILE";

export function AttachmentLibrary({ workspace, signal }: { workspace: Workspace; signal?: AbortSignal }) {
    const lifetime = useRequestLifetime(signal);
    const download = hasWorkspacePermission(workspace, "download");
    const edit = hasWorkspacePermission(workspace, "edit");
    const seeInputs = edit || hasWorkspacePermission(workspace, "execute");
    if (!download && !seeInputs) return <p>{tx("Library access required")}</p>;
    return (
        lifetime && (
            <Catalog
                workspaceId={workspace.id}
                signal={lifetime.signal}
                download={download}
                seeInputs={seeInputs}
                edit={edit && !workspace.archived}
                manage={hasWorkspacePermission(workspace, "manage_workspace")}
            />
        )
    );
}

export function AttachmentPicker({
    workspaceId,
    signal,
    disabled,
    choose,
}: {
    workspaceId: string;
    signal: AbortSignal;
    disabled: boolean;
    choose: Choose;
}) {
    const [open, setOpen] = useState(false);
    const [details, setDetails] = useState<FileInspection>();
    const back = useRef<HTMLButtonElement>(null);
    const origin = useRef<HTMLButtonElement | null>(null);
    const catalog = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        if (!open) return;
        if (details) back.current?.focus();
        else if (origin.current) {
            const target = origin.current.isConnected
                ? origin.current
                : catalog.current?.querySelector<HTMLInputElement>('input[type="search"]');
            target?.focus({ preventScroll: true });
            origin.current = null;
        }
    }, [open, details]);
    function select(row: Version) {
        choose(row);
        origin.current = null;
        setDetails(undefined);
        setOpen(false);
    }
    const label = tx("Select from library");
    return (
        <>
            <Button tone="secondary" disabled={disabled} onClick={() => setOpen(true)}>
                {label}
            </Button>
            <FormDialog
                open={open}
                size="extra-wide"
                title={details ? tx(details.history ? "File history" : "File references") : label}
                description={details?.file.name ?? tx("Pin library version")}
                onOpenChange={(next) => {
                    if (!next && details) setDetails(undefined);
                    else setOpen(next);
                }}
            >
                {open && (
                    <div ref={catalog} hidden={!!details}>
                        <Catalog
                            workspaceId={workspaceId}
                            signal={signal}
                            choose={select}
                            inspect={(next, from) => {
                                origin.current = from;
                                setDetails(next);
                            }}
                        />
                    </div>
                )}
                {details && (
                    <FileDetails
                        workspaceId={workspaceId}
                        signal={signal}
                        {...details}
                        download={false}
                        choose={select}
                        back={back}
                        close={() => setDetails(undefined)}
                    />
                )}
            </FormDialog>
        </>
    );
}

type Change = { kind: "new" } | { kind: "version" | "retire"; row: FileRow };
function Catalog({
    workspaceId,
    signal,
    download = false,
    seeInputs = true,
    edit = false,
    manage = false,
    choose,
    inspect,
}: {
    workspaceId: string;
    signal: AbortSignal;
    download?: boolean;
    seeInputs?: boolean;
    edit?: boolean;
    manage?: boolean;
    choose?: Choose;
    inspect?: (next: FileInspection, from: HTMLButtonElement) => void;
}) {
    useAppLocale();
    const { user } = useContext(Auth);
    const [source, setSource] = useState<string[]>([]);
    const [fileType, setFileType] = useState<string[]>([]);
    const [uploader, setUploader] = useState("");
    const [unused, setUnused] = useState("");
    const [details, setDetails] = useState<FileInspection>();
    const showDetails = inspect ?? ((next: FileInspection) => setDetails(next));
    const upload = useRef<HTMLButtonElement>(null);
    const [change, setChange] = useState<Change>();
    const [submitting, setSubmitting] = useState(false);
    const timestamp = useTableTimestamp();
    const cache = useQueryClient();
    const feedback = useOperationFeedback();
    const root = "/workspaces/" + workspaceId + "/attachment-library";
    const filters = {
        source: source.join(","),
        fileType: fileType.join(","),
        uploader: uploader.trim(),
        unused: unused || undefined,
        reusable: choose ? true : undefined,
    };
    const key = ["workspace", workspaceId, "attachment-library", user?.id];
    const list = useCollectionPage<PlatformComponents["schemas"]["LibraryFilePage"]>({
        queryKey: [...key, filters, download, seeInputs, edit, manage],
        gcTime: 0,
        sorting: { table: "attachmentLibrary", fields: { createdAt: tx("Upload date"), sizeBytes: tx("File size") } },
        queryFn: ({ pageParam, signal: read }) =>
            request(
                root + pageQueryString({ ...pageParam, ...filters }),
                "GET",
                undefined,
                AbortSignal.any([read, signal]),
            ),
    });
    const rows = list.isError ? [] : (list.data?.items ?? []);
    const title = tx("Attachment library");
    const available = !download ? inputs : seeInputs ? sources : originals;
    const reset = () => {
        setSource([]);
        setFileType([]);
        setUploader("");
        setUnused("");
        list.view.setSearch("");
    };
    async function submit(action: Change, file: File | undefined, trigger: HTMLElement) {
        if (submitting || signal.aborted) return;
        setSubmitting(true);
        const task = feedback.showPending(tx("Working…"), { trigger, onClose: () => {}, dismissible: false });
        const stop = () => task.dismiss();
        signal.addEventListener("abort", stop, { once: true });
        try {
            if (action.kind === "retire") {
                await request(root + "/" + action.row.id, "DELETE", undefined, signal);
                if (rows.length === 1 && list.view.page > 1) list.view.setPage(list.view.page - 1);
            } else if (file) {
                await uploadStepFile(
                    workspaceId,
                    file,
                    signal,
                    action.kind === "version" ? { previous: action.row.id } : {},
                );
                list.view.setPage(1);
            }
            signal.throwIfAborted();
            await cache.invalidateQueries({ queryKey: key });
            if (!signal.aborted)
                task.complete(
                    "success",
                    tx(action.kind === "retire" ? "Unused file removed" : "File uploaded"),
                    undefined,
                    () => {
                        if (!signal.aborted) setChange(undefined);
                    },
                );
        } catch (error) {
            if (!signal.aborted) {
                // A stale target must be selected again. Transient upload failures keep the local file for retry.
                if (action.kind === "retire" || (error instanceof ApiError && [403, 404, 409].includes(error.status)))
                    setChange(undefined);
                task.complete(
                    "failure",
                    tx(
                        error instanceof ApiError && error.status === 409
                            ? "File changed or referenced"
                            : "Library operation failed",
                    ),
                );
                void list.refetch();
            }
        } finally {
            if (!signal.aborted) setSubmitting(false);
            signal.removeEventListener("abort", stop);
        }
    }
    return (
        <>
            <DataTable
                label={title}
                view={{ ...list.view, rows }}
                busy={list.isFetching}
                searchLabel={tx("Search filenames")}
                exportAllowed={download && list.isSuccess}
                exportColumns={[
                    { label: tx("Library filename"), value: (r) => r.name },
                    { label: tx("File type"), value: (r) => tx(types[r.type]) },
                    { label: tx("File size"), value: (r) => fileSize(r.sizeBytes) },
                    { label: tx("File origin"), value: (r) => tx(sources[r.source]) },
                    { label: tx("File version"), value: (r) => r.version },
                    { label: tx("Reference count"), value: (r) => r.references },
                    { label: tx("Uploaded by"), value: (r) => r.uploader },
                    { label: tx("Upload date"), value: (r) => timestamp(r.createdAt) },
                ]}
                actions={
                    edit && (
                        <Button ref={upload} onClick={() => setChange({ kind: "new" })}>
                            <Plus size={16} aria-hidden />
                            {tx("Upload attachment")}
                        </Button>
                    )
                }
                beforeDownload={
                    <>
                        <div className="vq-library-author">
                            <TableSearch
                                label={tx("Uploaded by")}
                                icon={<UserRound aria-hidden="true" size={16} />}
                                value={uploader}
                                maxLength={254}
                                onChange={setUploader}
                            />
                        </div>
                        <TableFilters
                            filters={[
                                {
                                    label: tx("File origin"),
                                    multiple: true,
                                    choices: choices(available),
                                    value: source,
                                    onChange: setSource,
                                },
                                {
                                    label: tx("File type"),
                                    multiple: true,
                                    choices: choices(types),
                                    value: fileType,
                                    onChange: setFileType,
                                },
                                {
                                    label: tx("File usage"),
                                    disabled: !seeInputs,
                                    choices: [
                                        ["", tx("All files")],
                                        ["true", tx("Unused files")],
                                    ],
                                    value: unused,
                                    onChange: setUnused,
                                },
                            ]}
                            onReset={reset}
                        />
                    </>
                }
            >
                <TableViewport>
                    <Table appearance="standard" aria-label={title} className="vq-library-table">
                        <thead>
                            <tr>
                                <th>{tx("Library filename")}</th>
                                <th className="vq-table-compact">{tx("File type")}</th>
                                <th className="vq-table-compact">{tx("File size")}</th>
                                <th className="vq-table-compact">{tx("File origin")}</th>
                                <th className="vq-table-center vq-table-compact">{tx("File version")}</th>
                                <th className="vq-table-center vq-table-compact">{tx("Reference count")}</th>
                                <th>{tx("Uploaded by")}</th>
                                <th className="vq-table-compact">{tx("Upload date")}</th>
                                <TableActionHeader />
                            </tr>
                        </thead>
                        <TableBody columns={9} loading={list.isFetching && !rows.length}>
                            {list.isError && (
                                <tr>
                                    <TableStateCell colSpan={9}>
                                        <div role="alert" className="vq-query-error">
                                            <span>{tx("Library load failed")}</span>
                                            <Button
                                                tone="secondary"
                                                onClick={(event) => retryTable(event.currentTarget, list.refetch)}
                                            >
                                                {tx("Retry")}
                                            </Button>
                                        </div>
                                    </TableStateCell>
                                </tr>
                            )}
                            {!rows.length && !list.isError && (
                                <tr>
                                    <TableStateCell colSpan={9}>{tx("No library files")}</TableStateCell>
                                </tr>
                            )}
                            {rows.map((row) => (
                                <tr key={row.source + row.id}>
                                    <td>
                                        <Tooltip focusable content={row.name}>
                                            <span className="vq-library-filename">{row.name}</span>
                                        </Tooltip>
                                    </td>
                                    <td>{tx(types[row.type])}</td>
                                    <td>{fileSize(row.sizeBytes)}</td>
                                    <td>
                                        <StatusTag tone={reusable(row) ? "accent" : "neutral"}>
                                            {tx(sources[row.source])}
                                        </StatusTag>
                                    </td>
                                    <td className="vq-table-center vq-table-compact">V{row.version}</td>
                                    <td className="vq-table-center vq-table-compact">{row.references}</td>
                                    <td>{row.uploader}</td>
                                    <td>
                                        <time dateTime={row.createdAt}>{timestamp(row.createdAt)}</time>
                                    </td>
                                    <TableActionCell>
                                        <RowActions>
                                            {choose && (
                                                <IconButton
                                                    aria-label={tx("Use this version")}
                                                    tooltip={tx("Use this version")}
                                                    onClick={() => choose(row)}
                                                >
                                                    <Check size={16} />
                                                </IconButton>
                                            )}
                                            {download && (
                                                <FileActions workspaceId={workspaceId} file={row} signal={signal} />
                                            )}
                                            {reusable(row) ? (
                                                <IconButton
                                                    aria-label={tx("File references")}
                                                    tooltip={tx("File references")}
                                                    onClick={(event) =>
                                                        showDetails({ file: row, history: false }, event.currentTarget)
                                                    }
                                                >
                                                    <Link2 size={16} />
                                                </IconButton>
                                            ) : (
                                                <OriginalLink row={row} workspaceId={workspaceId} />
                                            )}
                                            <RowActionSlot>
                                                {reusable(row) && (
                                                    <IconButton
                                                        aria-label={tx("File history")}
                                                        tooltip={tx("File history")}
                                                        onClick={(event) =>
                                                            showDetails(
                                                                { file: row, history: true },
                                                                event.currentTarget,
                                                            )
                                                        }
                                                    >
                                                        <History size={16} />
                                                    </IconButton>
                                                )}
                                            </RowActionSlot>
                                            {edit && (
                                                <RowActionSlot>
                                                    {reusable(row) && (
                                                        <IconButton
                                                            aria-label={tx("Upload new version")}
                                                            tooltip={tx("Upload new version")}
                                                            onClick={() => setChange({ kind: "version", row })}
                                                        >
                                                            <Upload size={16} />
                                                        </IconButton>
                                                    )}
                                                </RowActionSlot>
                                            )}
                                            {edit && manage && (
                                                <RowActionSlot>
                                                    {reusable(row) && !row.references && (
                                                        <IconButton
                                                            tone="danger"
                                                            aria-label={tx("Clean up unused file")}
                                                            tooltip={tx("Clean up unused file")}
                                                            onClick={() => setChange({ kind: "retire", row })}
                                                        >
                                                            <Trash2 size={16} />
                                                        </IconButton>
                                                    )}
                                                </RowActionSlot>
                                            )}
                                        </RowActions>
                                    </TableActionCell>
                                </tr>
                            ))}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
            {!choose && (
                <FileDrawer
                    workspaceId={workspaceId}
                    signal={signal}
                    details={details}
                    download={download}
                    close={() => setDetails(undefined)}
                />
            )}
            {change && (
                <FileChange
                    onAfterClose={() => {
                        // Replacing or retiring a file can remove the row that opened this dialog.
                        if (
                            document.activeElement === document.body ||
                            document.activeElement === modalPageFocusFallback()
                        )
                            upload.current?.focus({ preventScroll: true });
                    }}
                    action={change}
                    busy={submitting}
                    close={() => setChange(undefined)}
                    submit={submit}
                />
            )}
        </>
    );
}

function OriginalLink({ row, workspaceId }: { row: FileRow; workspaceId: string }) {
    const agent = useAgentWindow();
    const title = row.parentName || tx("File references");
    if (!row.parentId) return null;
    if (row.source === "ASSISTANT") {
        const sessionId = row.parentId,
            turnId = row.turnId;
        return (
            <IconButton
                aria-label={title}
                tooltip={title}
                disabled={!agent || !turnId}
                onClick={() => turnId && agent?.open({ kind: "notification", workspaceId, sessionId, turnId })}
            >
                <ExternalLink size={16} />
            </IconButton>
        );
    }
    const href =
        row.source === "REQUIREMENT" ? "/resources/requirements?documentId=" : "/quality/test-defects?defectId=";
    return (
        <Tooltip content={title}>
            <IconLink aria-label={title} to={href + row.parentId + "&workspaceId=" + workspaceId}>
                <ExternalLink size={16} />
            </IconLink>
        </Tooltip>
    );
}

function FileChange({
    action,
    busy,
    submit,
    close,
    onAfterClose,
}: {
    action: Change;
    onAfterClose: () => void;
    busy: boolean;
    submit: (action: Change, file: File | undefined, trigger: HTMLElement) => void;
    close: () => void;
}) {
    const [file, setFile] = useState<File>();
    const id = useId();
    const retire = action.kind === "retire";
    const title = tx(
        retire ? "Clean up unused file" : action.kind === "new" ? "Upload attachment" : "Upload new version",
    );
    const invalid =
        file !== undefined &&
        (!file.size || file.size > attachmentFileBytes || [...file.name].length > 200 || /[:/\\]/.test(file.name));
    return (
        <FormDialog
            open
            busy={busy}
            title={title}
            confirmation={retire}
            onAfterClose={onAfterClose}
            onOpenChange={(open) => !open && close()}
            description={tx(retire ? "Remove entire file history" : "New files are immutable")}
        >
            {action.kind !== "new" && (
                <p className="vq-library-wrap">
                    {action.row.name} · V{action.row.version}
                </p>
            )}
            {!retire && (
                <Field
                    required
                    label={tx("Local file")}
                    htmlFor={id}
                    invalid={invalid}
                    hint={tx("Library file limits")}
                >
                    <FileInput id={id} disabled={busy} onChange={(e) => setFile(e.currentTarget.files?.[0])} />
                </Field>
            )}
            <DialogActions>
                <Button tone="secondary" disabled={busy} onClick={close}>
                    {tx("Cancel")}
                </Button>
                <Button
                    tone={retire ? "danger" : "primary"}
                    disabled={busy || (!retire && (!file || invalid))}
                    onClick={(e) => submit(action, file, e.currentTarget)}
                >
                    {title}
                </Button>
            </DialogActions>
        </FormDialog>
    );
}
