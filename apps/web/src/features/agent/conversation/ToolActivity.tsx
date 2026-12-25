import { requirePresent } from "@veriq/contracts/required";
import { ButtonPath } from "../../../components/Button";
import { keyedItems } from "../../../components/keyed-items";
import type { AgentSchemas } from "../adapters";
import { tx } from "../../../i18n/locale";
import { resourcePages } from "../../resources/resource-routes";
import { agentProblem } from "../feedback";

export type Step = Omit<AgentSchemas["AgentTurnStepDTO"], "status"> & {
    id?: string;
    status: "RUNNING" | "SUCCEEDED" | "FAILED";
};

const stepStatus = { RUNNING: "Running", SUCCEEDED: "Succeeded", FAILED: "Failed" };

const executionLabels = {
    caseCount: "Activity cases executed",
    firstPassCount: "Activity first pass",
    retryPassCount: "Activity retry pass",
    infrastructureErrorCount: "Activity infrastructure errors",
} as const;

function StepDetails({ step }: { step: Step }) {
    const lookup = step.configurationSearch;
    return (
        <>
            {lookup && (
                <>
                    <p>
                        {lookup.kind ? tx(resourcePages[lookup.kind].label) : tx("Workspace configuration")} ·{" "}
                        {lookup.matchCount
                            ? tx("Returned {{count}} configuration items", { count: lookup.matchCount })
                            : tx("No matching configuration")}
                    </p>
                    {lookup.matches.length > 0 && (
                        <ul className="vq-agent-step-resources">
                            {keyedItems(lookup.matches, ({ kind, name }) => JSON.stringify([kind, name])).map(
                                ({ item: match, key }) => (
                                    <li key={key}>
                                        <span>{tx(resourcePages[match.kind].label)}</span> {match.name}
                                    </li>
                                ),
                            )}
                        </ul>
                    )}
                    {lookup.matchCount > lookup.matches.length && (
                        <p>{tx("Showing resource sample", { count: lookup.matches.length })}</p>
                    )}
                </>
            )}
            {step.summary && <p>{step.summary}</p>}
            {step.execution && (
                <dl className="vq-agent-execution-facts">
                    {(Object.keys(executionLabels) as (keyof typeof executionLabels)[]).map((key) => (
                        <div key={key}>
                            <dt>{tx(executionLabels[key])}</dt>
                            <dd>{requirePresent(step.execution)[key]}</dd>
                        </div>
                    ))}
                </dl>
            )}
            {step.errorCode && <p className="vq-agent-step-error">{agentProblem(step.errorCode)}</p>}
        </>
    );
}

export function ActivityChevron({ pending = false }: { pending?: boolean }) {
    return (
        <svg
            aria-hidden="true"
            width="12"
            height="12"
            viewBox="0 0 16 16"
            fill="none"
            className="vq-agent-activity-chevron"
        >
            <ButtonPath pending={pending} d="M5 14l6-6-6-6" />
        </svg>
    );
}

export function ToolActivity({ steps }: { steps: Step[] }) {
    return (
        <ol className="vq-agent-steps" aria-label={tx("Tool activity")} aria-live="polite">
            {steps.map((step, index) => {
                const label = (
                    <>
                        <span className="vq-agent-step-icon" aria-hidden="true">
                            {step.status === "RUNNING" ? (
                                <span className="vq-agent-spinner" />
                            ) : step.status === "SUCCEEDED" ? (
                                "✓"
                            ) : (
                                "✕"
                            )}
                        </span>
                        <span className="vq-agent-step-name">{tx(step.name)}</span>
                        <span className="vq-agent-step-status">{tx(stepStatus[step.status])}</span>
                    </>
                );
                const details = step.configurationSearch || step.summary || step.execution || step.errorCode;
                return (
                    <li className="vq-agent-step" data-status={step.status} key={step.id ?? index}>
                        {details ? (
                            <details open>
                                <summary className="vq-agent-step-heading">
                                    <ActivityChevron />
                                    {label}
                                </summary>
                                <div className="vq-agent-step-details">
                                    <StepDetails step={step} />
                                </div>
                            </details>
                        ) : (
                            <div className="vq-agent-step-heading">{label}</div>
                        )}
                    </li>
                );
            })}
        </ol>
    );
}
