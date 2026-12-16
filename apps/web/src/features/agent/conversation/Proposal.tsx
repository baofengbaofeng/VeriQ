/**
 * Proposals in the conversation show server-reviewed selections and the original plan snapshot, while receipts
 * separately show completed save or dispatch results.
 */
import { tx } from "../../../i18n/locale";
import { Button } from "../../../components/Button";
import type { AgentSchemas } from "../adapters";

type ProposalValue = AgentSchemas["AgentProposal"];
type Receipt = AgentSchemas["AgentReceipt"];
type Preview = AgentSchemas["AgentPlanPreview"];
type Field = readonly [label: string, value: string | number | undefined, previous?: string | number];

const headings = {
    SAVE_PLAN: "Plan preview",
    TRIGGER_PLAN: "Saved plan run",
    RUN_ONCE: "One-time run",
    SAVE_RESOURCE_DRAFT: "Resource draft preview",
    SAVE_RESOURCE_DRAFTS: "Resource draft group",
    VALIDATE_RESOURCE: "Validate resource draft",
    PUBLISH_RESOURCE: "Publish resource revision",
    CANCEL_RUN: "Cancel run",
    RERUN_RUN: "Rerun from snapshot",
};
const confirmations = {
    SAVE_PLAN: "Confirm save plan",
    TRIGGER_PLAN: "Confirm run saved plan",
    RUN_ONCE: "Confirm one-time run",
    SAVE_RESOURCE_DRAFT: "Confirm save resource draft",
    SAVE_RESOURCE_DRAFTS: "Confirm save draft group",
    VALIDATE_RESOURCE: "Confirm validation",
    PUBLISH_RESOURCE: "Confirm publication",
    CANCEL_RUN: "Confirm cancellation",
    RERUN_RUN: "Confirm rerun",
};
const resourceKinds: Record<Extract<ProposalValue, { type: "SAVE_RESOURCE_DRAFT" }>["resource"]["kind"], string> = {
    CASE: "Case",
    SUITE: "Suite",
    DATASET: "Dataset",
    ELEMENT_CATALOG: "Element catalog",
    ASSERTION: "Assertion",
    FLOW: "Flow",
};
const list = (values: readonly string[]) => values.join(", ") || "—";

// The original plan and the new preview use the same field order; each column compares only plan data allowed to be
// public, and plan variables never appear in this table.
function fields(plan: Preview): Field[] {
    return [
        ["Plan name", plan.name],
        ["Revision", plan.revision],
        ["Suite version", plan.suiteVersionId],
        ["Environment version", plan.environmentVersionId],
        ["Browsers", list(plan.browsers)],
        ["Runtime IDs", list(plan.runtimeIds)],
        ["Role keys", list(plan.roleKeys)],
        ["Overlap policy", plan.overlapPolicy],
        ["Case retries", plan.maxCaseRetries],
    ];
}

// Validation and publishing share the reviewed resource identity; these identifiers appear only in server messages
// that carry the corresponding evidence or a published version.
function resourceFields(
    value: Extract<ProposalValue | Receipt, { type: "VALIDATE_RESOURCE" | "PUBLISH_RESOURCE" }>,
): Field[] {
    return [
        ["Resource ID", value.resourceId],
        ["Revision", value.revision],
        ["Draft source hash", value.sourceHash],
        ["Validation job ID", "validationJobId" in value ? value.validationJobId : undefined],
        ["Validation receipt ID", "validationReceiptId" in value ? value.validationReceiptId : undefined],
        ["Version ID", "versionId" in value ? value.versionId : undefined],
    ];
}

function selection(proposal: ProposalValue): Field[] {
    if (proposal.type === "SAVE_RESOURCE_DRAFTS") return [];
    if (proposal.type === "VALIDATE_RESOURCE" || proposal.type === "PUBLISH_RESOURCE") return resourceFields(proposal);
    if ("sourceSnapshotHash" in proposal)
        return [
            ["Source run ID", proposal.sourceRunId],
            ["Source snapshot hash", proposal.sourceSnapshotHash],
        ];
    if (proposal.type === "SAVE_RESOURCE_DRAFT") {
        return [
            ["Resource ID", proposal.resourceId],
            ["Revision", proposal.revision],
            ["Resource kind", tx(resourceKinds[proposal.resource.kind])],
            ["Resource key", proposal.resource.key],
            ["Resource name", proposal.resource.name],
        ];
    }
    if (proposal.type === "SAVE_PLAN") {
        const previous = proposal.previousPlan ? fields(proposal.previousPlan) : undefined;
        return [
            ["Plan ID", proposal.planId],
            ...fields(proposal.plan).map(([label, value], index): Field => [label, value, previous?.[index]?.[1]]),
        ];
    }
    const base: Field[] = [
        ["Plan ID", proposal.planId],
        ["Revision", proposal.planRevision],
    ];
    if (proposal.type === "TRIGGER_PLAN")
        return [...base, ["Build SHA", proposal.triggerInput?.buildSha], ["Reason", proposal.triggerInput?.reason]];

    // A run keeps the actual preselected scope; the client does not present a group of published cases as a persisted
    // suite or overwrite the original plan.
    const run = proposal.selection;
    return [
        ...base,
        "suiteVersionId" in run ? ["Suite version", run.suiteVersionId] : ["Case versions", list(run.caseVersionIds)],
        ["Environment version", run.environmentVersionId],
        ["Browsers", list(run.browsers)],
        ["Runtime IDs", list(run.runtimeIds)],
        ["Role keys", list(run.roleKeys)],
        ["Case retries", run.maxRetries],
    ];
}

// Use the same definition-list layout to show pending-review values and receipts, marking a plan change only when the
// server provides an original value that differs from the new one.
function ReviewedFields({ rows }: { rows: Field[] }) {
    return (
        <dl>
            {rows.map(([label, value, previous]) =>
                value === undefined ? null : (
                    <div className="vq-agent-field" key={label}>
                        <dt>{tx(label)}</dt>
                        <dd>
                            {previous !== undefined && previous !== value ? (
                                <>
                                    <span>
                                        {tx("Previous")} <del>{previous}</del>
                                    </span>
                                    <span>
                                        {tx("Proposed")} <ins>{value}</ins>
                                    </span>
                                </>
                            ) : (
                                value
                            )}
                        </dd>
                    </div>
                ),
            )}
        </dl>
    );
}

/**
 * The preview does not infer operations from reply strings; buttons are controlled by the verified proposal category
 * and external permissions, and each operation kind uses an explicit action name.
 */
export function Proposal({
    proposal,
    delegationMode,
    confirm,
    disabled,
}: {
    proposal: ProposalValue;
    delegationMode?: AgentSchemas["AgentDelegationMode"];
    confirm?: () => void;
    disabled: boolean;
}) {
    const title = tx(headings[proposal.type]);
    const replacement = proposal.type === "SAVE_RESOURCE_DRAFT" ? proposal : undefined;
    const run = proposal.type === "RUN_ONCE" || proposal.type === "TRIGGER_PLAN" || proposal.type === "RERUN_RUN";
    const background =
        run &&
        delegationMode !== undefined &&
        delegationMode !== "MAIN" &&
        (delegationMode === "SUBAGENT" || !("delegateRun" in proposal) || proposal.delegateRun !== false);
    const rows: Field[] = [
        ...selection(proposal),
        [
            "Run follow-up",
            run && delegationMode ? tx(background ? "Delegate follow-up" : "Main conversation only") : undefined,
        ],
        [
            "Background analysis requested",
            background && "analyzeRun" in proposal && proposal.analyzeRun ? tx("Yes") : undefined,
        ],
    ];
    return (
        <section className="vq-agent-card" aria-label={title}>
            <h4>{title}</h4>
            {proposal.type === "SAVE_RESOURCE_DRAFTS" ? (
                proposal.items.map((item) => (
                    <Proposal
                        key={item.resourceId ?? `${item.resource.kind}:${item.resource.key}`}
                        proposal={item}
                        disabled={disabled}
                    />
                ))
            ) : (
                <ReviewedFields rows={rows} />
            )}
            {replacement && (
                <>
                    {replacement.resourceId && <p>{tx("This replaces the entire current draft.")}</p>}
                    <details className="vq-agent-draft-document" open>
                        <summary>{tx("Proposed configuration")}</summary>
                        <pre className="vq-agent-draft-document-content">
                            {JSON.stringify(replacement.resource.content, null, 2)}
                        </pre>
                    </details>
                </>
            )}
            {confirm && (
                <div className="vq-agent-message-actions">
                    <Button tone="ghost" disabled={disabled} onClick={confirm}>
                        {tx(confirmations[proposal.type])}
                    </Button>
                </div>
            )}
        </section>
    );
}

// Receipts for new operations preserve the distinction between the original proposal and the created business
// object; a confirmation cancellation says only that the request was sent, and the report card refreshes the final
// execution state.
function ReceiptCard({ title, rows }: { title: string; rows: Field[] }) {
    return (
        <section className="vq-agent-card" aria-label={tx(title)}>
            <strong>{tx(title)}</strong>
            <ReviewedFields rows={rows} />
        </section>
    );
}

/**
 * Each turn keeps its business receipt, including different dispatch decisions on the same Run; run status and the
 * gate are then read and updated independently by the deduplicated report card.
 */
export function ActionReceipt({ receipt }: { receipt: Receipt }) {
    if (receipt.type === "SAVE_RESOURCE_DRAFTS")
        return (
            <section className="vq-agent-card" aria-label={tx("Resource drafts saved")}>
                <strong>{tx("Resource drafts saved")}</strong>
                {receipt.items.map((item) => (
                    <ActionReceipt key={item.resourceId} receipt={item} />
                ))}
            </section>
        );
    if (receipt.type === "VALIDATE_RESOURCE" || receipt.type === "PUBLISH_RESOURCE")
        return (
            <ReceiptCard
                title={receipt.type === "VALIDATE_RESOURCE" ? "Validation requested" : "Resource published"}
                rows={resourceFields(receipt)}
            />
        );
    if (receipt.type === "CANCEL_RUN")
        return <ReceiptCard title="Cancellation requested" rows={[["Source run ID", receipt.runId]]} />;
    if (receipt.type === "RERUN_RUN")
        return (
            <ReceiptCard
                title="Rerun created"
                rows={[
                    ["Source run ID", receipt.sourceRunId],
                    ["New run ID", receipt.runId],
                ]}
            />
        );
    if (receipt.type === "SAVE_RESOURCE_DRAFT")
        return (
            <section className="vq-agent-card" aria-label={tx("Resource draft saved")}>
                <strong>{tx("Resource draft saved")}</strong>
                <p>
                    {tx(resourceKinds[receipt.kind])} <span data-vq-identifier>{receipt.resourceId}</span> ·{" "}
                    {tx("Revision")} {receipt.revision}
                </p>
            </section>
        );
    if (receipt.type === "RUN_ONCE")
        return (
            <p>
                {tx("Run receipt")} <span data-vq-identifier>{receipt.runId}</span>
            </p>
        );
    if (receipt.type === "TRIGGER_PLAN")
        return (
            <p>
                {tx("Run receipt")} <span data-vq-identifier>{receipt.runId}</span> · {receipt.decision}
                {" · "} {tx("Revision")} {receipt.planRevision}
            </p>
        );
    return (
        <section className="vq-agent-card" aria-label={tx("Plan saved")}>
            <strong>{tx("Plan saved")}</strong>
            <p>
                {tx("Plan ID")} <span data-vq-identifier>{receipt.planId}</span> · {tx("Revision")}{" "}
                {receipt.planRevision}
            </p>
        </section>
    );
}
