import { useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type { components } from "@veriq/contracts/openapi";
import { DialogActions } from "@veriq/ui";
import { FormDialog } from "../../components/FormDialog";
import { SourceEditor } from "../../components/SourceEditor";
import { IconButton } from "../../components/Button";
import { originalLocations } from "./RequirementBody";
import { Button, Field, Input } from "../../components";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
import { TableActionCell, TableActionHeader } from "../../components/TableActions";
import { StatusTag } from "../../components/StatusTag";
import { useCollectionPage } from "../../components/collection-page";
import { useOperationFeedback } from "../../components/operation-feedback";
import { useAction } from "../../components/ui";
import { ErrorState } from "../../components/ErrorState";
import { ConfirmDialog } from "../../i18n/locale-ui";
import { tx } from "../../i18n/locale";
import { pageQueryString } from "../../lib/page-query";
import { request } from "../../transport/api";
import { useRequestLifetime } from "../../transport/request-lifetime";
import { CloudResourceAdapter } from "./adapters";
import { ResourceTableValue } from "./ResourceTableValue";
import { VersionSelection, VersionSelectionScope } from "./version-selection";

type Schemas = components["schemas"];
type Revision = Schemas["RequirementDocumentDTO"];
type CaseLink = Schemas["RequirementCaseLinkDTO"];
const labels: Record<CaseLink["status"], string> = {
    LINKED: "Linked to this revision",
    UNCHANGED: "Source unchanged",
    RETEST: "Needs retest",
};

function OriginalSourcePreview({ source }: { source: NonNullable<Revision["source"]> }) {
    const [expanded, setExpanded] = useState(true);
    const hintId = useId();
    const preview = useMemo(() => {
        if (!source.lines) return { text: originalLocations(source), numbers: false as const };
        const numbers: (number | undefined)[] = [];
        const text = source.lines
            .map(({ line, text }) => {
                numbers.push(line);
                // Continuation lines belong to the same original location.
                for (const _ of text.matchAll(/\r\n?|\n/g)) numbers.push(undefined);
                return text;
            })
            .join("\n");
        return { text, numbers };
    }, [source]);
    return (
        <div className="vq-field vq-requirement-source">
            <details open={expanded} onToggle={(event) => setExpanded(event.currentTarget.open)}>
                <summary aria-describedby={hintId}>{tx("Original source locations")}</summary>
                {expanded && (
                    <SourceEditor
                        label="Original source locations"
                        aria-describedby={hintId}
                        language="plaintext"
                        value={preview.text}
                        sourceLineNumbers={preview.numbers}
                        selectLineOnDoubleClick
                        wordWrap="off"
                        readOnly
                        automaticTabNavigation
                    />
                )}
            </details>
            <small className="vq-field-hint" id={hintId}>
                {source.lines
                    ? tx("Check the line number in the original. Scroll sideways for long lines.")
                    : tx("Check the worksheet and cell address. Scroll sideways for long rows.")}
            </small>
        </div>
    );
}

/**
 * Show linked published cases and the impact of selecting a newer requirement revision.
 */
export function RequirementLinks({
    revision,
    workspaceId,
    owner,
    writable,
    signal: parent,
    onLinked,
}: {
    revision: Revision;
    workspaceId: string;
    owner: string;
    writable: boolean;
    signal?: AbortSignal;
    onLinked: () => void;
}) {
    const scoped = useRequestLifetime(parent)?.signal;
    const adapter = useMemo(() => new CloudResourceAdapter(workspaceId), [workspaceId]);
    const id = useId();
    const root = `/workspaces/${workspaceId}/requirement-documents/${revision.documentId}/case-links`;
    const linkTrigger = useRef<HTMLButtonElement>(null);
    const [creating, setCreating] = useState(false);
    const [busy, setBusy] = useState(false);
    const [version, setVersion] = useState("");
    const [invalid, setInvalid] = useState(false);
    const unlink = useAction();
    const { showPending } = useOperationFeedback();
    const links = useCollectionPage({
        queryKey: ["workspace", workspaceId, "requirement-case-links", owner, revision.documentId],
        enabled: !!scoped,
        queryFn: ({ pageParam, signal }) =>
            request<Schemas["RequirementCaseLinkPageEnvelope"]["data"]>(
                root + pageQueryString(pageParam),
                "GET",
                undefined,
                scoped ? AbortSignal.any([scoped, signal]) : signal,
            ),
    });
    const title = tx("Linked test cases");
    const columns: {
        label: string;
        value: (row: CaseLink) => ReactNode;
        center?: boolean;
        href?: (row: CaseLink) => string | undefined;
    }[] = [
        {
            label: tx("Case version"),
            value: (row) => (
                <ResourceTableValue label={tx("Case version")} value={`${row.caseName} · v${row.version}`} />
            ),
        },
        {
            label: tx("Source location"),
            value: (row) =>
                "line" in row.location ? "L" + row.location.line : row.location.sheet + "!" + row.location.cell,
        },
        {
            label: tx("Status"),
            center: true,
            value: (row) => (
                <StatusTag tone={row.status === "RETEST" ? "warning" : "neutral"}>{tx(labels[row.status])}</StatusTag>
            ),
        },
        {
            label: tx("Manual result"),
            center: true,
            href: ({ manualEvidence }) =>
                manualEvidence &&
                `/quality/manual-tests?${new URLSearchParams({ workspaceId, manualExecutionId: manualEvidence.id })}`,
            value: (row) => row.manualEvidence && tx(row.manualEvidence.outcome),
        },
        {
            label: tx("Automated result"),
            center: true,
            href: ({ automatedEvidence }) =>
                automatedEvidence && `/reports?${new URLSearchParams({ workspaceId, runId: automatedEvidence.id })}`,
            value: (row) => row.automatedEvidence && tx(row.automatedEvidence.outcome),
        },
    ];
    const columnCount = columns.length + (writable ? 1 : 0);
    const data = !links.error && links.isFetchedAfterMount ? links.data : undefined;
    const rows = data?.items ?? [];
    const lineSource = revision.sourceFormat !== "XLSX";

    function remove(row: CaseLink, trigger: HTMLButtonElement | null) {
        if (!scoped || scoped.aborted || !writable || !trigger) return;
        void unlink.submit(
            async (complete) => {
                const path = `/workspaces/${workspaceId}/requirement-documents/${row.documentId}/case-links/${row.id}`;
                await request(path, "DELETE", undefined, scoped);
                scoped.throwIfAborted();
                complete("Case version unlinked.");
                onLinked();
                if (rows.length === 1 && links.view.page > 1) links.view.setPage(links.view.page - 1);
                else await links.refetch();
            },
            { waitingFrom: trigger, signal: scoped, dismissible: false },
        );
    }

    function closeLinkDialog() {
        setCreating(false);
        setVersion("");
        setInvalid(false);
    }

    async function create(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (busy || !writable || !scoped || scoped.aborted) return;
        if (!version) {
            setInvalid(true);
            return;
        }
        const fields = new FormData(event.currentTarget);
        const line = Number(fields.get("line"));
        if (lineSource && (!Number.isSafeInteger(line) || line < 1)) {
            event.currentTarget.querySelector<HTMLInputElement>('input[name="line"]')?.focus();
            return;
        }
        const location = lineSource
            ? { line }
            : {
                  sheet: String(fields.get("sheet")),
                  cell: String(fields.get("cell")).toUpperCase(),
              };
        const submitter = event.nativeEvent instanceof SubmitEvent ? event.nativeEvent.submitter : null;
        setBusy(true);
        const feedback = showPending(tx("Link case version"), {
            trigger: submitter instanceof HTMLElement ? submitter : event.currentTarget,
            onClose: () => {},
            dismissible: false,
        });
        const dismiss = () => feedback.dismiss();
        scoped.addEventListener("abort", dismiss, { once: true });
        try {
            await request<CaseLink>(root, "POST", { caseVersionId: version, location }, scoped);
            scoped.throwIfAborted();
            closeLinkDialog();
            // Refresh the first page in the current sort order without a search constraint.
            links.view.setSearch("");
            if (links.params.page === 1 && !links.params.q) void links.refetch();
            onLinked();
            feedback.complete("success", tx("Case version linked."), undefined, () =>
                linkTrigger.current?.focus({ preventScroll: true }),
            );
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
        <section className="vq-requirement-links" aria-label={title}>
            <DataTable
                label={title}
                searchLabel={tx("Search linked cases")}
                view={{ ...links.view, rows, filteredCount: data?.total }}
                busy={links.isFetching}
                compactControls
                actions={
                    writable && (
                        <IconButton
                            ref={linkTrigger}
                            tone="secondary"
                            aria-label={tx("Link case version")}
                            tooltip={tx("Link case version")}
                            onClick={() => setCreating(true)}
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
                                <path
                                    d={
                                        "m10 13 4-4m-6 6-1 1a3.5 3.5 0 0 1-5-5l4-4a3.5 3.5 0 0 1 5 0" +
                                        "m2 2 1-1a3.5 3.5 0 0 1 5 5l-4 4a3.5 3.5 0 0 1-5 0"
                                    }
                                />
                            </svg>
                        </IconButton>
                    )
                }
            >
                <TableViewport>
                    <Table appearance="standard" aria-label={title}>
                        <thead>
                            <tr>
                                {columns.map(({ label, center }) => (
                                    <th scope="col" className={center ? "vq-table-center" : undefined} key={label}>
                                        {label}
                                    </th>
                                ))}
                                {writable && <TableActionHeader />}
                            </tr>
                        </thead>
                        <TableBody
                            columns={columnCount}
                            loading={links.isFetching && !data}
                            loadingLabel={tx("Loading VeriQ…")}
                        >
                            {links.error ? (
                                <tr>
                                    <TableStateCell colSpan={columnCount}>
                                        <ErrorState error={links.error} retry={() => void links.refetch()} />
                                    </TableStateCell>
                                </tr>
                            ) : (
                                data &&
                                !rows.length && (
                                    <tr>
                                        <TableStateCell colSpan={columnCount}>{tx("No data")}</TableStateCell>
                                    </tr>
                                )
                            )}
                            {rows.map((row) => (
                                <tr key={row.id}>
                                    {columns.map(({ label, value, center, href }) => {
                                        const to = href?.(row);
                                        const content = value(row);
                                        return (
                                            <td key={label} className={center ? "vq-table-center" : undefined}>
                                                {to ? <Link to={to}>{content}</Link> : content}
                                            </td>
                                        );
                                    })}
                                    {writable && (
                                        <TableActionCell>
                                            <ConfirmDialog
                                                title="Unlink case version"
                                                trigger="Unlink case version"
                                                triggerClassName="vq-icon-button vq-btn-danger"
                                                triggerIcon={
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
                                                        <path d="M3 6h18M9 6V4h6v2M5 6l1 15h12l1-15M10 10v7m4-7v7" />
                                                    </svg>
                                                }
                                                confirmClassName="vq-btn-danger"
                                                confirmLabel={tx("Unlink")}
                                                disabled={busy || unlink.busy}
                                                confirmAfterClose
                                                onConfirm={(trigger) => remove(row, trigger)}
                                            >
                                                {tx(
                                                    "Remove the link to {{name}}? " +
                                                        "The case and its test results will be kept.",
                                                    { name: `${row.caseName} · v${row.version}` },
                                                )}
                                                {row.documentId !== revision.documentId &&
                                                    " " +
                                                        tx(
                                                            "This link was created in an earlier revision. " +
                                                                "Removing it also affects " +
                                                                "revisions that inherit it.",
                                                        )}
                                            </ConfirmDialog>
                                        </TableActionCell>
                                    )}
                                </tr>
                            ))}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
            {writable && creating && scoped && (
                <FormDialog
                    open
                    onOpenChange={(next) => {
                        if (!next) closeLinkDialog();
                    }}
                    title={tx("Link case version")}
                    description={tx("Link a published case version to a location in this requirement revision.")}
                    size="wide"
                    className="vq-dialog-fixed-size vq-requirement-link-dialog"
                    busy={busy}
                >
                    <VersionSelectionScope workspaceId={workspaceId} adapter={adapter} signal={scoped} searchable>
                        <form className="vq-form" onSubmit={(event) => void create(event)}>
                            {revision.source && <OriginalSourcePreview source={revision.source} />}
                            <div className="vq-requirement-link-fields">
                                {lineSource ? (
                                    <Field
                                        label={tx("Line number")}
                                        htmlFor={`${id}-line`}
                                        required
                                        hint={tx("Use a location from the requirement preview.")}
                                    >
                                        <Input id={`${id}-line`} type="number" name="line" min={1} required />
                                    </Field>
                                ) : (
                                    <>
                                        <Field
                                            label={tx("Worksheet")}
                                            htmlFor={`${id}-sheet`}
                                            required
                                            hint={tx("Use a location from the requirement preview.")}
                                        >
                                            <Input id={`${id}-sheet`} name="sheet" maxLength={31} required />
                                        </Field>
                                        <Field
                                            label={tx("Cell")}
                                            htmlFor={`${id}-cell`}
                                            required
                                            hint={tx("Use a cell reference such as B8.")}
                                        >
                                            <Input
                                                id={`${id}-cell`}
                                                name="cell"
                                                pattern="[A-Za-z]{1,3}[1-9][0-9]{0,6}"
                                                required
                                            />
                                        </Field>
                                    </>
                                )}
                                <VersionSelection
                                    label={tx("Case version")}
                                    kind="CASE"
                                    value={version}
                                    required
                                    invalid={invalid}
                                    hint={tx("Select a published case version.")}
                                    onChange={(value) => {
                                        setVersion(value);
                                        setInvalid(false);
                                    }}
                                />
                            </div>
                            <DialogActions>
                                <Button tone="secondary" disabled={busy} onClick={closeLinkDialog}>
                                    {tx("Cancel")}
                                </Button>
                                <Button type="submit" disabled={busy}>
                                    {tx("Save")}
                                </Button>
                            </DialogActions>
                        </form>
                    </VersionSelectionScope>
                </FormDialog>
            )}
        </section>
    );
}
