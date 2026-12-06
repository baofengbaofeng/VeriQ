import { useId, useMemo, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import type { components } from "@veriq/contracts/openapi";
import { Button, Field, Input } from "../../components";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
import { useCollectionPage } from "../../components/collection-page";
import { useOperationFeedback } from "../../components/operation-feedback";
import { Notice } from "../../components/ui";
import { tx } from "../../i18n/locale";
import { pageQueryString } from "../../lib/page-query";
import { request } from "../../transport/api";
import { useRequestLifetime } from "../../transport/request-lifetime";
import { CloudResourceAdapter } from "./adapters";
import { VersionSelection, VersionSelectionScope } from "./version-selection";

type Schemas = components["schemas"];
type Revision = Schemas["RequirementDocumentDTO"];
type CaseLink = Schemas["RequirementCaseLinkDTO"];
const labels: Record<CaseLink["status"], string> = {
    LINKED: "Linked to this revision",
    UNCHANGED: "Source unchanged",
    RETEST: "Needs retest",
};

/**
 * Show linked published cases and the impact of selecting a newer requirement revision.
 */
export function RequirementLinks({
    revision,
    workspaceId,
    owner,
    writable,
    signal: parent,
}: {
    revision: Revision;
    workspaceId: string;
    owner: string;
    writable: boolean;
    signal?: AbortSignal;
}) {
    const scoped = useRequestLifetime(parent)?.signal;
    const adapter = useMemo(() => new CloudResourceAdapter(workspaceId), [workspaceId]);
    const id = useId();
    const root = `/workspaces/${workspaceId}/requirement-documents/${revision.documentId}/case-links`;
    const [creating, setCreating] = useState(false);
    const [busy, setBusy] = useState(false);
    const [version, setVersion] = useState("");
    const [invalid, setInvalid] = useState(false);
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
    const data = !links.error && links.isFetchedAfterMount ? links.data : undefined;
    const rows = data?.items ?? [];
    const lineSource = revision.sourceFormat !== "XLSX";

    async function create(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (busy || !scoped || scoped.aborted) return;
        if (!version) {
            setInvalid(true);
            return;
        }
        const fields = new FormData(event.currentTarget);
        const location = lineSource
            ? { line: Number(fields.get("line")) }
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
            setCreating(false);
            setVersion("");
            void links.refetch();
            feedback.complete("success", tx("Case version linked."));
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
        <section aria-label={title}>
            <DataTable
                label={title}
                searchLabel={tx("Search linked cases")}
                view={{ ...links.view, rows, filteredCount: data?.total }}
                busy={links.isFetching}
                beforeDownload={
                    writable &&
                    !creating && (
                        <Button tone="secondary" onClick={() => setCreating(true)}>
                            {tx("Link case version")}
                        </Button>
                    )
                }
            >
                {links.error && <Notice error={links.error.message} />}
                <TableViewport>
                    <Table appearance="standard" aria-label={title}>
                        <thead>
                            <tr>
                                {["Case version", "Source location", "Status", "Manual result", "Automated result"].map(
                                    (label) => (
                                        <th scope="col" key={label}>
                                            {tx(label)}
                                        </th>
                                    ),
                                )}
                            </tr>
                        </thead>
                        <TableBody columns={5} loading={links.isFetching && !data} loadingLabel={tx("Loading VeriQ…")}>
                            {data && !rows.length && (
                                <tr>
                                    <TableStateCell colSpan={5}>{tx("No linked cases.")}</TableStateCell>
                                </tr>
                            )}
                            {rows.map((row) => (
                                <tr key={row.id}>
                                    <td>
                                        {row.caseName} · v{row.version}
                                    </td>
                                    <td>
                                        {"line" in row.location
                                            ? `L${row.location.line}`
                                            : `${row.location.sheet}!${row.location.cell}`}
                                    </td>
                                    <td>{tx(labels[row.status])}</td>
                                    <td>
                                        {row.manualEvidence ? (
                                            <Link
                                                to={`/quality/manual-tests?${new URLSearchParams({
                                                    workspaceId,
                                                    manualExecutionId: row.manualEvidence.id,
                                                })}`}
                                            >
                                                {tx(row.manualEvidence.outcome)}
                                            </Link>
                                        ) : (
                                            "—"
                                        )}
                                    </td>
                                    <td>
                                        {row.automatedEvidence ? (
                                            <Link
                                                to={`/reports?${new URLSearchParams({
                                                    workspaceId,
                                                    runId: row.automatedEvidence.id,
                                                })}`}
                                            >
                                                {tx(row.automatedEvidence.outcome)}
                                            </Link>
                                        ) : (
                                            "—"
                                        )}
                                    </td>
                                </tr>
                            ))}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
            {writable && creating && scoped && (
                <VersionSelectionScope workspaceId={workspaceId} adapter={adapter} signal={scoped}>
                    <form className="vq-form" onSubmit={(event) => void create(event)}>
                        {lineSource ? (
                            <Field
                                label={tx("Line number")}
                                htmlFor={`${id}-line`}
                                required
                                hint={tx("Use a location from the requirement preview.")}
                            >
                                <Input id={`${id}-line`} type="number" name="line" min={1} max={25000} required />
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
                        <div className="vq-actions">
                            <Button tone="secondary" disabled={busy} onClick={() => setCreating(false)}>
                                {tx("Cancel")}
                            </Button>
                            <Button type="submit" disabled={busy}>
                                {tx("Link case version")}
                            </Button>
                        </div>
                    </form>
                </VersionSelectionScope>
            )}
        </section>
    );
}
