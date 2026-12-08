import { PageLoading } from "../../components/PageLoading";
import { Spinner } from "../../components/Spinner";
import { useDisplayTimeZone } from "../../i18n/display-time-zone";
import { useContext, useId, useRef, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, Navigate } from "react-router-dom";
import type { components } from "@veriq/contracts/openapi";
import { attachmentFileBytes } from "@veriq/contracts";
import { Button, Field, Input } from "../../components";
import { FormDialog } from "../../components/FormDialog";
import { useCollectionPage } from "../../components/collection-page";
import { useOperationFeedback } from "../../components/operation-feedback";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
import { Notice, Panel } from "../../components/ui";
import { tx, useAppLocale } from "../../i18n/locale";
import { fileBase64 } from "../../lib/file-base64";
import { pageQueryString } from "../../lib/page-query";
import { request } from "../../transport/api";
import { Auth } from "../accounts/auth-context";
import { useWorkspace } from "../workspaces/WorkspaceContext";
import { useWorkspaceDirectory, WorkspaceStatus } from "../workspaces/WorkspaceDirectory";
import type { Workspace } from "../workspaces/adapters";
import { hasWorkspacePermission } from "../workspaces/workspace-access";
import { RequirementLinks } from "./RequirementLinks";
import { useAgentWindow } from "../agent/agent-window";
import "./requirements.css";

type Schemas = components["schemas"];
type Revision = Schemas["RequirementDocumentDTO"];
const fileTypes = new Map<string, Schemas["RequirementDocumentImport"]["file"]["mediaType"]>([
    [".md", "text/markdown"],
    [".markdown", "text/markdown"],
    [".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    [".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
    [".xmind", "application/x-xmind"],
]);
const accept = Array.from(fileTypes.keys()).join(",");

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
        <Panel title="Requirement documents">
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
    const timeZone = useDisplayTimeZone();
    const { language } = useAppLocale();
    const writable = !workspace.archived && hasWorkspacePermission(workspace, "edit");
    const root = `/workspaces/${workspace.id}/requirement-documents`;
    const [importing, setImporting] = useState(false);
    const [selected, setSelected] = useState<Revision>();
    const agentWindow = useAgentWindow();
    const pendingRequirement = useRef<{ id: string; name: string }>();
    const requestSignal = (current: AbortSignal) => (signal ? AbortSignal.any([current, signal]) : current);
    const list = useCollectionPage({
        queryKey: ["requirement-documents", owner, workspace.id],
        queryFn: ({ pageParam, signal: current }) =>
            request<Schemas["RequirementDocumentPageEnvelope"]["data"]>(
                root + pageQueryString(pageParam),
                "GET",
                undefined,
                requestSignal(current),
            ),
    });
    const detail = useQuery({
        queryKey: ["requirement-document", owner, workspace.id, selected?.documentId],
        enabled: Boolean(selected),
        queryFn: ({ signal: current }) =>
            request<Revision>(`${root}/${selected?.documentId}`, "GET", undefined, requestSignal(current)),
    });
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
                beforeDownload={
                    writable && <Button onClick={() => setImporting(true)}>{tx("Import requirement")}</Button>
                }
            >
                {list.error && <Notice error={list.error.message} />}
                <TableViewport>
                    <Table appearance="standard" aria-label={title}>
                        <thead>
                            <tr>
                                {["Key", "File", "Revision", "Audit time"].map((column) => (
                                    <th key={column} scope="col">
                                        {tx(column)}
                                    </th>
                                ))}
                            </tr>
                        </thead>
                        <TableBody columns={4} loading={list.isFetching && !data} loadingLabel={tx("Loading VeriQ…")}>
                            {data && !rows.length && (
                                <tr>
                                    <TableStateCell colSpan={4}>{tx("No requirement documents.")}</TableStateCell>
                                </tr>
                            )}
                            {rows.map((row) => (
                                <tr key={row.documentId}>
                                    <td>
                                        <Button tone="ghost" onClick={() => setSelected(row)}>
                                            {row.key}
                                        </Button>
                                    </td>
                                    <td>{row.sourceName}</td>
                                    <td>{row.revision}</td>
                                    <td>{new Date(row.createdAt).toLocaleString(language, { timeZone })}</td>
                                </tr>
                            ))}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
            {importing && (
                <RequirementImportDialog
                    root={root}
                    signal={signal}
                    close={() => setImporting(false)}
                    saved={() => {
                        setImporting(false);
                        void list.refetch();
                    }}
                />
            )}
            <FormDialog
                open={Boolean(selected)}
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
                            title: `${tx("Requirement revision")} · ${requirement.name}`,
                            context: { domain: "TEST_DESIGN", requirementDocumentId: requirement.id },
                            prompt: tx("Design tests from this requirement. Ask about unresolved rules first."),
                            attachments: [],
                        });
                    }
                }}
                title={selected?.sourceName ?? title}
            >
                {detail.error ? (
                    <Notice error={detail.error.message} />
                ) : detail.data?.source ? (
                    <pre className="vq-requirement-source">{sourceText(detail.data.source)}</pre>
                ) : (
                    <Spinner label={tx("Loading VeriQ…")} />
                )}
                {writable && detail.data && (
                    <div className="vq-actions">
                        {agentWindow && (
                            <Button
                                tone="secondary"
                                onClick={() => {
                                    pendingRequirement.current = {
                                        id: detail.data.documentId,
                                        name: detail.data.sourceName,
                                    };
                                    setSelected(undefined);
                                }}
                            >
                                {tx("Design tests with Agent")}
                            </Button>
                        )}
                        <Link
                            to={`/quality/manual-tests?${new URLSearchParams({
                                workspaceId: workspace.id,
                                documentId: detail.data.documentId,
                            })}`}
                        >
                            {tx("Assign manual test")}
                        </Link>
                    </div>
                )}
                {detail.data && (
                    <RequirementLinks
                        key={detail.data.documentId}
                        revision={detail.data}
                        workspaceId={workspace.id}
                        owner={owner}
                        writable={writable}
                        signal={signal}
                    />
                )}
            </FormDialog>
        </>
    );
}

function sourceText(source: NonNullable<Revision["source"]>) {
    if (source.lines) return source.lines.map(({ line, text }) => `${line}  ${text}`).join("\n");
    return (source.worksheets ?? [])
        .map(({ sheet, rows }) =>
            [
                sheet,
                ...rows.map((row) =>
                    Object.entries(row)
                        .map(([cell, value]) => `${cell}  ${value}`)
                        .join("  |  "),
                ),
            ].join("\n"),
        )
        .join("\n\n");
}

function RequirementImportDialog({
    root,
    signal,
    close,
    saved,
}: {
    root: string;
    signal?: AbortSignal;
    close: () => void;
    saved: () => void;
}) {
    const id = useId();
    const [busy, setBusy] = useState(false);
    const [fileInvalid, setFileInvalid] = useState(false);
    const fileSelection = useRef<File>();
    const replay = useRef<{ name: string; file: File; id: string }>();
    const { showPending } = useOperationFeedback();

    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (busy || signal?.aborted) return;
        const values = new FormData(event.currentTarget);
        const key = String(values.get("key"));
        const file = fileSelection.current;
        const suffix = file instanceof File ? file.name.toLowerCase().match(/\.[^.]+$/)?.[0] : undefined;
        const mediaType = suffix ? fileTypes.get(suffix) : undefined;
        if (!file || !file.size || file.size > attachmentFileBytes || !mediaType) {
            setFileInvalid(true);
            return;
        }
        setFileInvalid(false);
        setBusy(true);
        const submitter = event.nativeEvent instanceof SubmitEvent ? event.nativeEvent.submitter : null;
        const trigger = submitter instanceof HTMLElement ? submitter : event.currentTarget;
        const feedback = showPending(tx("Import requirement"), { trigger, onClose: () => {}, dismissible: false });
        const dismiss = () => feedback.dismiss();
        signal?.addEventListener("abort", dismiss, { once: true });
        try {
            if (replay.current?.file !== file || replay.current.name !== key)
                replay.current = { name: key, file, id: crypto.randomUUID() };
            const dataBase64 = await fileBase64(file, signal);
            await request<Revision>(
                root,
                "POST",
                {
                    requestId: replay.current.id,
                    key,
                    file: { name: file.name, mediaType, dataBase64 },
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
                        pattern="[A-Za-z_][A-Za-z0-9_.\-]*"
                        disabled={busy}
                    />
                </Field>
                <Field
                    label={tx("File")}
                    htmlFor={`${id}-file`}
                    required
                    invalid={fileInvalid}
                    hint={tx("Select a Markdown, Excel, Word or XMind file up to 10 MiB.")}
                >
                    <Input
                        id={`${id}-file`}
                        name="file"
                        type="file"
                        accept={accept}
                        required
                        disabled={busy}
                        onFocus={() => setFileInvalid(false)}
                        onChange={(event) => {
                            fileSelection.current = event.currentTarget.files?.[0];
                            setFileInvalid(false);
                        }}
                    />
                </Field>
                <div className="vq-actions">
                    <Button tone="secondary" disabled={busy} onClick={close}>
                        {tx("Cancel")}
                    </Button>
                    <Button type="submit" disabled={busy}>
                        {tx("Import")}
                    </Button>
                </div>
            </form>
        </FormDialog>
    );
}
