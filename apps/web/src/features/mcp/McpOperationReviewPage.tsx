import { UuidText } from "@veriq/ui";
import { PageLoading } from "../../components/PageLoading";
import { useTableTimestamp } from "../../i18n/display-time-zone";
import { TableViewport, Table, TableBody } from "../../components/table-view";
import { StatusTag, type StatusTone } from "../../components/StatusTag";
import type { PlatformComponents } from "@veriq/contracts";
import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { ApiError, request } from "../../transport/api";
import { Button } from "../../components/Button";
import { tx, useAppLocale } from "../../i18n/locale";
import { Panel } from "../../components/ui";

type Review = PlatformComponents["schemas"]["McpOperationReviewDTO"];
type State = PlatformComponents["schemas"]["McpOperationStateDTO"];
type Decision = PlatformComponents["schemas"]["McpOperationDecision"]["decision"];

export const mcpOperationReviewPath = "/integrations/mcp/review";
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const statusLabels: Record<State["status"], string> = {
    PENDING_APPROVAL: "Awaiting approval",
    APPROVED: "Approved. Return to the AI conversation to submit.",
    APPLIED: "Operation applied",
    REJECTED: "Operation rejected",
    EXPIRED: "Approval expired",
    STALE: "Operation has changed. Request a new preview.",
};
const statusTones: Record<State["status"], StatusTone> = {
    PENDING_APPROVAL: "warning",
    APPROVED: "success",
    APPLIED: "success",
    REJECTED: "danger",
    EXPIRED: "neutral",
    STALE: "warning",
};

export function McpOperationReviewPage() {
    useAppLocale();
    const [params] = useSearchParams();
    const workspaceId = params.get("workspaceId") ?? "";
    const operationId = params.get("operationId") ?? "";
    const valid =
        idPattern.test(workspaceId) &&
        idPattern.test(operationId) &&
        params.getAll("workspaceId").length === 1 &&
        params.getAll("operationId").length === 1;
    return (
        <Panel title={tx("Review MCP operation")}>
            {valid ? (
                <ReviewView
                    key={workspaceId + "/" + operationId}
                    path={`/workspaces/${workspaceId}/mcp-operations/${operationId}`}
                />
            ) : (
                <p role="alert">{tx("This operation review link is invalid.")}</p>
            )}
        </Panel>
    );
}

function ReviewView({ path }: { path: string }) {
    const timestamp = useTableTimestamp();
    const [review, setReview] = useState<Review>();
    const [failure, setFailure] = useState("");
    const [pending, setPending] = useState(false);
    const lifetime = useRef<AbortController>();
    useEffect(() => {
        const controller = new AbortController();
        lifetime.current = controller;
        const { signal } = controller;
        void request<Review>(path, "GET", undefined, signal).then(
            (data) => setReview(data),
            (error: unknown) => {
                if (!signal.aborted) {
                    setFailure(
                        error instanceof ApiError && error.code === "OPERATION_EXPIRED"
                            ? "Approval expired"
                            : "Unable to load the MCP operation.",
                    );
                }
            },
        );
        return () => controller.abort();
    }, [path]);

    async function decide(decision: Decision) {
        if (!review || pending || !lifetime.current) return;
        const { signal } = lifetime.current;
        setPending(true);
        setFailure("");
        try {
            const result = await request<State>(
                path + "/decision",
                "POST",
                { decision, payloadHash: review.payloadHash },
                signal,
            );
            setReview({ ...review, ...result });
        } catch {
            if (!signal.aborted) setFailure("Unable to save the decision. Refresh the review and try again.");
        } finally {
            if (!signal.aborted) setPending(false);
        }
    }

    if (!review) return failure ? <p role="alert">{tx(failure)}</p> : <PageLoading />;
    return (
        <>
            <dl>
                <dt>{tx("Workspace")}</dt>
                <dd>
                    {review.workspaceName} <code>{review.workspaceKey}</code>
                </dd>
                <dt>{tx("Action")}</dt>
                <dd>{review.action}</dd>
                <dt>{tx("Expires at")}</dt>
                <dd>
                    <time dateTime={review.expiresAt}>{timestamp(review.expiresAt)}</time>
                </dd>
            </dl>
            <p>{review.summary}</p>
            {review.diff.length > 0 && (
                <TableViewport>
                    <Table aria-label={tx("Operation changes")}>
                        <thead>
                            <tr>
                                <th scope="col">{tx("Field")}</th>
                                <th scope="col">{tx("Change")}</th>
                                <th scope="col">{tx("Before")}</th>
                                <th scope="col">{tx("After")}</th>
                            </tr>
                        </thead>
                        <TableBody columns={4}>
                            {review.diff.map((change, index) => (
                                <tr key={change.path + String(index)}>
                                    <th scope="row">
                                        <code>{change.path}</code>
                                    </th>
                                    <td>{change.changeType}</td>
                                    <td>{showValue(change.before, change.redacted)}</td>
                                    <td>{showValue(change.after, change.redacted)}</td>
                                </tr>
                            ))}
                        </TableBody>
                    </Table>
                </TableViewport>
            )}
            {review.referenceIds.length > 0 && (
                <dl>
                    <dt>{tx("References")}</dt>
                    <dd>
                        <ul>
                            {review.referenceIds.map((id) => (
                                <li key={id}>
                                    <UuidText>{id}</UuidText>
                                </li>
                            ))}
                        </ul>
                    </dd>
                </dl>
            )}
            <p role="status">
                <StatusTag tone={pending ? "accent" : statusTones[review.status]}>
                    {tx(pending ? "Saving decision…" : statusLabels[review.status])}
                </StatusTag>
            </p>
            {failure && <p role="alert">{tx(failure)}</p>}
            {review.status === "PENDING_APPROVAL" && (
                <div className="vq-action-row">
                    <Button type="button" disabled={pending} onClick={() => void decide("APPROVE")}>
                        {tx("Approve operation")}
                    </Button>
                    <Button type="button" tone="danger" disabled={pending} onClick={() => void decide("REJECT")}>
                        {tx("Reject operation")}
                    </Button>
                </div>
            )}
        </>
    );
}

function showValue(value: Review["diff"][number]["before"], redacted?: boolean) {
    if (redacted) return tx("Redacted");
    if (value === undefined) return null;
    return <code>{typeof value === "string" ? value : JSON.stringify(value)}</code>;
}
