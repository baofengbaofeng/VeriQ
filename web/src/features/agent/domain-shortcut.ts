import type { AgentSchemas } from "./adapters";

export type AgentContext = Pick<
    AgentSchemas["AgentTurnSubmit"],
    "domain" | "requirementDocumentId" | "runId" | "defectId"
>;

export type AgentContextSummary = {
    title: string;
    subtitle: string;
    details: readonly (readonly [label: string, value: string])[];
};

/**
 * Inferred domains describe the previous reply; only explicit input belongs in a replay.
 */
export function originalAgentContext(
    routing: AgentSchemas["AgentTurnDTO"]["routing"],
): AgentContext | null | undefined {
    if (!routing) return undefined;
    const { domain, requirementDocumentId, runId, defectId } = routing;
    return domain || requirementDocumentId || runId || defectId
        ? { domain, requirementDocumentId, runId, defectId }
        : null;
}
