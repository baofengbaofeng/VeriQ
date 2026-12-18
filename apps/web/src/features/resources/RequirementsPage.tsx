import { PageLoading } from "../../components/PageLoading";
import { Spinner } from "../../components/Spinner";
import { useTableTimestamp } from "../../i18n/display-time-zone";
import { useContext, useId, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button as HoverTrigger, Tooltip as HoverPanel, TooltipTrigger } from "react-aria-components";
import { Navigate, useNavigate } from "react-router-dom";
import type { components } from "@veriq/contracts/openapi";
import { DialogActions } from "@veriq/ui";
import { attachmentBatchCount, attachmentFileBytes, attachmentNameCharacters } from "@veriq/contracts";
import { Button, Field, FileInput, Input, Tooltip } from "../../components";
import { FormDialog } from "../../components/FormDialog";
import { IconButton } from "../../components/Button";
import { Sheet } from "../../components/Sheet";
import { RowActions, TableActionCell, TableActionHeader } from "../../components/TableActions";
import { useCollectionPage } from "../../components/collection-page";
import { useOperationFeedback } from "../../components/operation-feedback";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
import { Notice, Panel } from "../../components/ui";
import { tx, useAppLocale } from "../../i18n/locale";
import { uploadAttachment, type AttachmentReference } from "../../transport/attachment-upload";
import { pageQueryString } from "../../lib/page-query";
import { ApiError, request } from "../../transport/api";
import icons from "../../styles/admin-icons.svg?no-inline";
import { Auth } from "../accounts/auth-context";
import { useWorkspace } from "../workspaces/WorkspaceContext";
import { useWorkspaceDirectory, WorkspaceStatus } from "../workspaces/WorkspaceDirectory";
import type { Workspace } from "../workspaces/adapters";
import { canExportWorkspaceTable, hasWorkspacePermission } from "../workspaces/workspace-access";
import { RequirementBody } from "./RequirementBody";
import { useRequestLifetime } from "../../transport/request-lifetime";
import { TableFilters } from "../../components/TableFilters";
import { RequirementSubmitterOptions } from "./RequirementSubmitterOptions";
import { RequirementLinks } from "./RequirementLinks";
import { useAgentWindow } from "../agent/agent-window";
import "./requirements.css";

type Schemas = components["schemas"];
type Revision = Schemas["RequirementDocumentDTO"];
type FileType = { mediaType: Schemas["RequirementUpload"]["mediaType"]; icon: string };
const markdown: FileType = { mediaType: "text/markdown", icon: "code" };
const fileTypes = new Map<string, FileType>([
    [".md", markdown],
    [".markdown", markdown],
    [".xlsx", { mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", icon: "table" }],
    [
        ".docx",
        { mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", icon: "nav-document" },
    ],
    [".xmind", { mediaType: "application/x-xmind", icon: "nav-workflow" }],
]);
const accept = Array.from(fileTypes.keys()).join(",");
const parseLabels = { PENDING: "Pending parsing", PARSED: "Parsed", FAILED: "Parsing failed" } as const;

/**
 * Present authorized requirement source revisions separately from executable resources.
 */
export function RequirementsPage() {
    useAppLocale();
    const { user } = useContext(Auth);
    const { workspace } = useWorkspaceDirectory();
    const { signal } = useWorkspace();
    if (!user) return <Navigate to="/login" />;
    return (
        <Panel title="Requirement documents" hideTitle>
            <WorkspaceStatus />
            {workspace && (
                <RequirementDocuments
                    key={`${user.id}/${workspace.id}`}
                    owner={user.id}
                    workspace={workspace}
                    signal={signal}
                />
            )}
        </Panel>
    );
}

function RequirementDocuments({
    owner,
    workspace,
    signal,
}: {
    owner: string;
    workspace: Workspace;
    signal?: AbortSignal;
}) {
    const timestamp = useTableTimestamp();
    const navigate = useNavigate();
    useAppLocale();
    const writable = !workspace.archived && hasWorkspacePermission(workspace, "edit");
    const root = `/workspaces/${workspace.id}/requirement-documents`;
    const [statuses, setStatuses] = useState<string[]>([]);
    const [submitters, setSubmitters] = useState<string[]>([]);
    const filterParams = {
        parseStatuses: statuses.join(","),
        submitterIds: submitters.join(","),
    };
    const [importing, setImporting] = useState(false);
    const [selected, setSelected] = useState<Revision>();
    const viewTrigger = useRef<HTMLButtonElement | null>(null);
    const agentWindow = useAgentWindow();
    const pendingRequirement = useRef<Revision>();
    const requestSignal = (current: AbortSignal) => (signal ? AbortSignal.any([current, signal]) : current);
    const list = useCollectionPage<Schemas["RequirementDocumentPageEnvelope"]["data"]>({
        sorting: {
            table: "requirements",
            fields: { revision: tx("Revision"), parseStatus: tx("Parsing status"), createdAt: tx("Audit time") },
        },
        queryKey: ["requirement-documents", owner, workspace.id, filterParams],
        refetchInterval: (query) =>
            query.state.data?.items.some((row) => row.parseStatus === "PENDING") ? 5000 : false,
        queryFn: ({ pageParam, signal: current }) =>
            request<Schemas["RequirementDocumentPageEnvelope"]["data"]>(
                root + pageQueryString({ ...pageParam, ...filterParams }),
                "GET",
                undefined,
                requestSignal(current),
            ),
    });
    const queryClient = useQueryClient();
    const detailKey = ["requirement-document", owner, workspace.id, selected?.documentId];
    const detail = useQuery<Revision>({
        queryKey: detailKey,
        refetchInterval: (query) => (query.state.data?.parseStatus === "PENDING" ? 5000 : false),
        enabled: Boolean(selected),
        queryFn: ({ signal: current }) =>
            request<Revision>(`${root}/${selected?.documentId}`, "GET", undefined, requestSignal(current)),
    });
    const revoked = detail.error instanceof ApiError && [401, 403, 404].includes(detail.error.status);
    const revision = revoked ? undefined : detail.data;
    const parsed = revision && (revision.parseStatus ?? "PARSED") === "PARSED";
    function updated(result: Revision) {
        queryClient.setQueryData(detailKey, result);
        void list.refetch();
    }
    const data = !list.error && list.isFetchedAfterMount ? list.data : undefined;
    const rows = data?.items ?? [];
    const title = tx("Requirement documents");

    return (
        <>
            <PageLoading pending={list.isPending} initialOnly />
            <DataTable
                label={title}
                searchLabel={tx("Search requirement documents")}
                view={{ ...list.view, rows, filteredCount: data?.total }}
                busy={list.isFetching}
                exportAllowed={list.isSuccess && canExportWorkspaceTable(workspace)}
                exportColumns={[
                    { label: tx("Key"), value: (row) => row.key },
                    { label: tx("Requirement title"), value: (row) => row.title ?? row.sourceName },
                    { label: tx("Revision"), value: (row) => row.revision },
                    { label: tx("Parsing status"), value: (row) => tx(parseLabels[row.parseStatus ?? "PARSED"]) },
                    { label: tx("Attachment count"), value: (row) => row.attachmentCount },
                    { label: tx("Linked case count"), value: (row) => row.linkedCaseCount },
                    { label: tx("Requirement submitter"), value: (row) => row.importedBy?.displayName },
                    { label: tx("Audit time"), value: (row) => timestamp(row.createdAt) },
                ]}
                beforeDownload={
                    <>
                        <TableFilters
                            filters={[
                                {
                                    label: tx("Parsing status"),
                                    multiple: true,
                                    choices: Object.entries(parseLabels).map(
                                        ([value, label]) => [value, tx(label)] as const,
                                    ),
                                    value: statuses,
                                    onChange: setStatuses,
                                },
                                {
                                    label: tx("Requirement submitter"),
                                    multiple: true,
                                    value: submitters,
                                    options: (
                                        <RequirementSubmitterOptions
                                            workspaceId={workspace.id}
                                            signal={signal}
                                            selected={submitters}
                                            onChange={setSubmitters}
                                        />
                                    ),
                                },
                            ]}
                            onReset={() => {
                                setStatuses([]);
                                setSubmitters([]);
                                list.view.setSearch("");
                            }}
                        />
                    </>
                }
                actions={
                    writable && (
                        <Button onClick={() => setImporting(true)}>
                            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
                                <path
                                    d="M8 3v10M3 8h10"
                                    stroke="currentColor"
                                    strokeWidth="1.5"
                                    strokeLinecap="round"
                                />
                            </svg>
                            {tx("Import requirement")}
                        </Button>
                    )
                }
            >
                {list.error && <Notice error={list.error.message} />}
                <TableViewport>
                    <Table appearance="standard" aria-label={title}>
                        <thead>
                            <tr>
                                <th scope="col">{tx("Key")}</th>
                                <th scope="col">{tx("Requirement title")}</th>
                                <th scope="col" className="vq-table-center vq-table-compact vq-requirement-count">
                                    {tx("Revision")}
                                </th>
                                <th scope="col" className="vq-table-center vq-table-compact">
                                    {tx("Parsing status")}
                                </th>
                                {["Attachment count", "Linked case count"].map((label) => (
                                    <th
                                        key={label}
                                        scope="col"
                                        className="vq-table-center vq-table-compact vq-requirement-count"
                                    >
                                        {tx(label)}
                                    </th>
                                ))}
                                <th scope="col">{tx("Requirement submitter")}</th>
                                <th scope="col">{tx("Audit time")}</th>
                                <TableActionHeader />
                            </tr>
                        </thead>
                        <TableBody columns={9} loading={list.isFetching && !data} loadingLabel={tx("Loading VeriQ…")}>
                            {data && !rows.length && (
                                <tr>
                                    <TableStateCell colSpan={9}>{tx("No requirement documents.")}</TableStateCell>
                                </tr>
                            )}
                            {rows.map((row) => (
                                <tr key={row.documentId}>
                                    <td>{row.key}</td>
                                    <td>{row.title ?? row.sourceName}</td>
                                    <td className="vq-requirement-count">{row.revision}</td>
                                    <td>{tx(parseLabels[row.parseStatus ?? "PARSED"])}</td>
                                    <td className="vq-requirement-count">
                                        {row.attachmentCount ? (
                                            <AttachmentCount
                                                count={row.attachmentCount}
                                                owner={owner}
                                                workspaceId={workspace.id}
                                                documentId={row.documentId}
                                                signal={signal}
                                            />
                                        ) : (
                                            (row.attachmentCount ?? "—")
                                        )}
                                    </td>
                                    <td className="vq-requirement-count">{row.linkedCaseCount ?? "—"}</td>
                                    <td>
                                        {row.importedBy ? (
                                            <Tooltip focusable content={row.importedBy.id} disableHoverableContent>
                                                <span>{row.importedBy.displayName}</span>
                                            </Tooltip>
                                        ) : (
                                            "—"
                                        )}
                                    </td>
                                    <td>
                                        <time dateTime={row.createdAt}>{timestamp(row.createdAt)}</time>
                                    </td>
                                    <TableActionCell>
                                        <RowActions>
                                            <IconButton
                                                tone="secondary"
                                                aria-label={tx("View")}
                                                tooltip={tx("View")}
                                                onClick={(event) => {
                                                    viewTrigger.current = event.currentTarget;
                                                    setSelected(row);
                                                }}
                                            >
                                                <svg aria-hidden="true" width="16" height="16">
                                                    <use href={`${icons}#view`} />
                                                </svg>
                                            </IconButton>
                                        </RowActions>
                                    </TableActionCell>
                                </tr>
                            ))}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
            {importing && (
                <RequirementImportDialog
                    workspaceId={workspace.id}
                    signal={signal}
                    close={() => setImporting(false)}
                    saved={() => {
                        setImporting(false);
                        void list.refetch();
                    }}
                />
            )}
            <Sheet
                open={Boolean(selected)}
                size="narrow"
                resizable
                fallbackFocus={viewTrigger}
                onOpenChange={(open) => {
                    if (!open) setSelected(undefined);
                }}
                onAfterClose={() => {
                    const requirement = pendingRequirement.current;
                    pendingRequirement.current = undefined;
                    if (requirement && writable && !signal?.aborted) {
                        agentWindow?.open({
                            kind: "draft",
                            workspaceId: workspace.id,
                            title: `${tx("Requirement revision")} · ${requirement.title ?? requirement.sourceName}`,
                            context: { domain: "TEST_DESIGN", requirementDocumentId: requirement.documentId },
                            summary: {
                                title: requirement.title ?? requirement.sourceName,
                                subtitle: tx("Requirement revision") + " · " + requirement.revision,
                                details: [[tx("Requirement text"), requirement.markdown ?? ""]],
                            },
                            prompt: tx("Design tests from this requirement. Ask about unresolved rules first."),
                            attachments: (requirement.originals ?? []).map(({ attachmentId, name }) => ({
                                id: attachmentId,
                                name,
                                requirementDocumentId: requirement.documentId,
                            })),
                        });
                    }
                }}
                title={detail.data?.title ?? selected?.title ?? selected?.sourceName ?? title}
            >
                {detail.error && <Notice error={detail.error.message} />}
                {!revision && detail.isPending && <Spinner label={tx("Loading VeriQ…")} />}
                {revision && (
                    <div className="vq-requirement-detail">
                        {parsed ? (
                            <RequirementBody
                                key={revision.documentId}
                                revision={revision}
                                path={`${root}/${revision.documentId}`}
                                writable={writable}
                                signal={signal}
                                updated={updated}
                                refresh={async () => {
                                    await detail.refetch({ throwOnError: true });
                                }}
                            />
                        ) : (
                            <section aria-live="polite">
                                <p>
                                    {tx(
                                        revision.parseStatus === "FAILED"
                                            ? "Parsing failed. The original files are available below."
                                            : "The original files are being parsed. " +
                                                  "This page will update automatically.",
                                    )}
                                </p>
                                {revision.parseStatus === "FAILED" && revision.parseErrorCode && (
                                    <p>
                                        {tx("Error code")} <code>{revision.parseErrorCode}</code>
                                    </p>
                                )}
                                {writable && revision.parseStatus === "FAILED" && (
                                    <RetryParsing
                                        path={`${root}/${revision.documentId}/retry`}
                                        signal={signal}
                                        updated={updated}
                                    />
                                )}
                            </section>
                        )}
                        <OriginalDownloads root={root} revision={revision} />
                        {parsed && writable && (
                            <div className="vq-actions vq-requirement-actions">
                                <Button
                                    tone="ghost"
                                    size="regular"
                                    onClick={() =>
                                        navigate(
                                            `/quality/manual-tests?${new URLSearchParams({
                                                workspaceId: workspace.id,
                                                documentId: revision.documentId,
                                            })}`,
                                        )
                                    }
                                >
                                    {tx("Assign manual test")}
                                </Button>
                                {agentWindow && (
                                    <Button
                                        onClick={() => {
                                            pendingRequirement.current = revision;
                                            setSelected(undefined);
                                        }}
                                    >
                                        {tx("Design tests with Agent")}
                                    </Button>
                                )}
                            </div>
                        )}
                        {parsed && (
                            <RequirementLinks
                                allowTableExport={canExportWorkspaceTable(workspace)}
                                key={revision.documentId}
                                revision={revision}
                                workspaceId={workspace.id}
                                owner={owner}
                                writable={writable}
                                signal={signal}
                                onLinked={() => void list.refetch()}
                            />
                        )}
                    </div>
                )}
            </Sheet>
        </>
    );
}

function AttachmentCount({
    count,
    owner,
    workspaceId,
    documentId,
    signal,
}: {
    count: number;
    owner: string;
    workspaceId: string;
    documentId: string;
    signal?: AbortSignal;
}) {
    const [open, setOpen] = useState(false);
    const detail = useQuery({
        queryKey: ["requirement-document", owner, workspaceId, documentId],
        enabled: open,
        queryFn: ({ signal: current }) =>
            request<Revision>(
                `/workspaces/${workspaceId}/requirement-documents/${documentId}`,
                "GET",
                undefined,
                signal ? AbortSignal.any([current, signal]) : current,
            ),
    });
    return (
        <TooltipTrigger delay={200} closeDelay={150} isOpen={open} onOpenChange={setOpen}>
            <HoverTrigger className="vq-requirement-count-trigger" onPress={() => setOpen(true)}>
                {count}
            </HoverTrigger>
            <HoverPanel placement="left" offset={6} className="vq-requirement-originals-popover">
                {detail.isError ? (
                    <Notice error={detail.error.message} />
                ) : !detail.data ? (
                    <Spinner label={tx("Loading VeriQ…")} />
                ) : (
                    <ul className="vq-requirement-files">
                        {detail.data.originals?.map(({ attachmentId, name }) => (
                            <li key={attachmentId}>{name}</li>
                        ))}
                        {!detail.data.originals?.length && (
                            <li>
                                {detail.data.originalAvailable ? detail.data.sourceName : tx("Original unavailable")}
                            </li>
                        )}
                    </ul>
                )}
            </HoverPanel>
        </TooltipTrigger>
    );
}

function OriginalDownloads({ root, revision }: { root: string; revision: Revision }) {
    const url = `/api/v1${root}/${revision.documentId}/original`;
    const files = revision.originals?.length
        ? revision.originals
        : revision.originalAvailable
          ? [{ name: revision.sourceName, attachmentId: undefined }]
          : [];
    return (
        <section>
            <h3>{tx("Original files")}</h3>
            {files.length ? (
                <ul className="vq-requirement-files vq-requirement-selection vq-requirement-downloads">
                    {files.map(({ attachmentId, name }) => (
                        <li key={attachmentId ?? name}>
                            <svg aria-hidden="true" width="18" height="18" className="vq-requirement-file-icon">
                                <use href={`${icons}#${fileType(name)?.icon ?? "nav-document"}`} />
                            </svg>
                            <span className="vq-requirement-filename">{name}</span>
                            <Tooltip content={tx("Download {{name}}", { name })}>
                                <a
                                    className="vq-btn vq-btn-secondary vq-icon-button"
                                    href={attachmentId ? `${url}?${new URLSearchParams({ attachmentId })}` : url}
                                    download={name}
                                >
                                    <span className="vq-visually-hidden">{tx("Download {{name}}", { name })}</span>
                                    <svg
                                        aria-hidden="true"
                                        width="16"
                                        height="16"
                                        viewBox="0 0 24 24"
                                        fill="none"
                                        stroke="currentColor"
                                        strokeWidth="1.6"
                                        strokeLinecap="round"
                                        strokeLinejoin="round"
                                    >
                                        <path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4" />
                                    </svg>
                                </a>
                            </Tooltip>
                        </li>
                    ))}
                </ul>
            ) : (
                <small>{tx("Original unavailable")}</small>
            )}
        </section>
    );
}

function RetryParsing({
    path,
    signal,
    updated,
}: {
    path: string;
    signal?: AbortSignal;
    updated: (revision: Revision) => void;
}) {
    const scoped = useRequestLifetime(signal)?.signal;
    const [busy, setBusy] = useState(false);
    const { showPending } = useOperationFeedback();
    async function retry(trigger: HTMLButtonElement) {
        if (!scoped || scoped.aborted || busy) return;
        setBusy(true);
        const feedback = showPending(tx("Retry parsing"), { trigger, onClose: () => {}, dismissible: false });
        const dismiss = () => feedback.dismiss();
        scoped.addEventListener("abort", dismiss, { once: true });
        try {
            const result = await request<Revision>(path, "POST", {}, scoped);
            scoped.throwIfAborted();
            feedback.complete("success", tx("Parsing queued."));
            updated(result);
        } catch (error) {
            if (!scoped.aborted)
                feedback.complete(
                    "failure",
                    error instanceof Error ? error.message : tx("Unable to complete the request. Try again."),
                );
        } finally {
            scoped.removeEventListener("abort", dismiss);
            if (!scoped.aborted) setBusy(false);
        }
    }
    return (
        <Button tone="secondary" disabled={busy || !scoped} onClick={(event) => void retry(event.currentTarget)}>
            {tx("Retry parsing")}
        </Button>
    );
}

function fileType(name: string) {
    return fileTypes.get(name.toLowerCase().match(/\.[^.]+$/)?.[0] ?? "");
}

function selectionError(files: File[]) {
    if (files.length > attachmentBatchCount) return "Select at most 10 requirement files.";
    if (files.some((file) => !file.size || file.size > attachmentFileBytes))
        return "Each file must be nonempty and no larger than 10 MiB.";
    if (files.some((file) => [...file.name].length > attachmentNameCharacters))
        return "Use filenames of at most 255 characters.";
    if (files.some((file) => !fileType(file.name))) return "Select Markdown, Excel, Word or XMind files.";
    return "";
}

function RequirementImportDialog({
    workspaceId,
    signal,
    close,
    saved,
}: {
    workspaceId: string;
    signal?: AbortSignal;
    close: () => void;
    saved: () => void;
}) {
    const id = useId();
    const [busy, setBusy] = useState(false);
    const fileInput = useRef<HTMLInputElement>(null);
    const [files, setFiles] = useState<{ file: File; id: number }[]>([]);
    const [identifier, setIdentifier] = useState("");
    const [fileError, setFileError] = useState("");
    const replay = useRef<{ key: string; title: string; files: typeof files; id: string }>();
    const { showPending } = useOperationFeedback();

    function removeFile(id: number) {
        const input = fileInput.current;
        if (!input || busy) return;
        const remaining = files.filter((item) => item.id !== id);
        const selection = new DataTransfer();
        for (const { file } of remaining) selection.items.add(file);
        input.files = selection.files;
        setFiles(remaining);
        input.focus();
    }

    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (busy || signal?.aborted) return;
        const values = new FormData(event.currentTarget);
        const key = String(values.get("key"));
        const title = String(values.get("title")).trim();
        if (!files.length || fileError) return;
        setBusy(true);
        const submitter = event.nativeEvent instanceof SubmitEvent ? event.nativeEvent.submitter : null;
        const trigger = submitter instanceof HTMLElement ? submitter : event.currentTarget;
        const feedback = showPending(tx("Import requirement"), { trigger, onClose: () => {}, dismissible: false });
        const dismiss = () => feedback.dismiss();
        signal?.addEventListener("abort", dismiss, { once: true });
        try {
            if (replay.current?.files !== files || replay.current.key !== key || replay.current.title !== title)
                replay.current = { key, title, files, id: crypto.randomUUID() };
            const uploads: AttachmentReference<Schemas["RequirementUpload"]>[] = [];
            for (const { file } of files) {
                const mediaType = fileType(file.name)?.mediaType;
                if (!mediaType) throw new Error(tx("Select Markdown, Excel, Word or XMind files."));
                uploads.push({ ...(await uploadAttachment(workspaceId, "REQUIREMENT", file, signal)), mediaType });
            }
            await request<Revision>(
                `/workspaces/${workspaceId}/requirement-documents`,
                "POST",
                {
                    requestId: replay.current.id,
                    key,
                    title,
                    ...(uploads.length === 1 ? { file: uploads[0] } : { files: uploads }),
                },
                signal,
            );
            signal?.throwIfAborted();
            feedback.complete("success", tx("Requirement imported."), undefined, saved);
        } catch (failure) {
            if (!signal?.aborted) {
                setBusy(false);
                feedback.complete(
                    "failure",
                    failure instanceof Error ? failure.message : tx("Unable to complete the request. Try again."),
                );
            }
        } finally {
            signal?.removeEventListener("abort", dismiss);
        }
    }

    return (
        <FormDialog
            open
            onOpenChange={(open) => {
                if (!open) close();
            }}
            size="medium"
            title={tx("Import requirement")}
            description={tx("Workspace members with access can view this source.")}
            busy={busy}
        >
            <form className="vq-form" onSubmit={(event) => void submit(event)}>
                <Field
                    label={tx("Requirement Key")}
                    htmlFor={`${id}-key`}
                    required
                    hint={tx("Use the same key to import a newer revision.")}
                >
                    <Input
                        id={`${id}-key`}
                        name="key"
                        required
                        maxLength={160}
                        pattern="[A-Z_][A-Z0-9_.\-]*"
                        value={identifier}
                        onChange={(event) => setIdentifier(event.target.value.toUpperCase())}
                        disabled={busy}
                    />
                </Field>
                <Field
                    label={tx("Requirement title")}
                    htmlFor={`${id}-title`}
                    required
                    hint={tx("Give this revision a descriptive title of up to 200 characters.")}
                >
                    <Input
                        id={`${id}-title`}
                        name="title"
                        required
                        maxLength={200}
                        pattern={".*\\S.*"}
                        disabled={busy}
                    />
                </Field>
                <Field
                    label={tx("Requirement file")}
                    htmlFor={`${id}-file`}
                    required
                    invalid={Boolean(fileError)}
                    hint={tx(
                        fileError ||
                            "Import up to 10 Markdown, Excel, Word or XMind files together as one test " +
                                "requirement (10 MiB per file).",
                    )}
                >
                    <FileInput
                        id={`${id}-file`}
                        name="files"
                        ref={fileInput}
                        multiple
                        accept={accept}
                        required
                        disabled={busy}
                        onChange={({ currentTarget }) => {
                            const selection = Array.from(currentTarget.files ?? []);
                            const error = selectionError(selection);
                            if (error) currentTarget.value = "";
                            currentTarget.setCustomValidity(error ? tx(error) : "");
                            setFileError(error);
                            setFiles(error ? [] : selection.map((file, id) => ({ file, id })));
                        }}
                    />
                </Field>
                {files.length > 0 && (
                    <ul className="vq-requirement-files vq-requirement-selection" aria-label={tx("Selected files")}>
                        {files.map(({ file, id }) => (
                            <li key={id}>
                                <svg aria-hidden="true" width="18" height="18" className="vq-requirement-file-icon">
                                    <use href={`${icons}#${fileType(file.name)?.icon}`} />
                                </svg>
                                <Tooltip focusable content={file.name} disableHoverableContent>
                                    <span className="vq-requirement-filename">{file.name}</span>
                                </Tooltip>
                                <IconButton
                                    tone="danger"
                                    aria-label={tx("Remove {{name}}", { name: file.name })}
                                    tooltip={tx("Remove")}
                                    disabled={busy}
                                    onClick={() => removeFile(id)}
                                >
                                    <svg
                                        aria-hidden="true"
                                        width="16"
                                        height="16"
                                        viewBox="0 0 24 24"
                                        fill="none"
                                        stroke="currentColor"
                                        strokeWidth="1.6"
                                        strokeLinecap="round"
                                        strokeLinejoin="round"
                                    >
                                        <path d="M4 7h16M9 7V4h6v3m-9 0 1 13h10l1-13M10 11v5m4-5v5" />
                                    </svg>
                                </IconButton>
                            </li>
                        ))}
                    </ul>
                )}
                <DialogActions>
                    <Button tone="secondary" disabled={busy} onClick={close}>
                        {tx("Cancel")}
                    </Button>
                    <Button type="submit" disabled={busy}>
                        {tx("Import")}
                    </Button>
                </DialogActions>
            </form>
        </FormDialog>
    );
}
