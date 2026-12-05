import type { AgentSchemas } from "./adapters";

type Shortcut =
    | { domain: "TEST_DESIGN"; requirementDocumentId: string }
    | { domain: "EXECUTION_REPORT"; runId: string }
    | { domain: "DEFECT_REPAIR"; defectId: string };

export type AgentContext = Pick<
    AgentSchemas["AgentTurnSubmit"],
    "domain" | "requirementDocumentId" | "runId" | "defectId"
>;

const fields = ["requirementDocumentId", "runId", "defectId"] as const;
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

export function agentShortcutPath(workspaceId: string, target: Shortcut) {
    return `/agent?${new URLSearchParams({ workspaceId, ...target })}`;
}

export function readAgentShortcut(params: URLSearchParams, authorizedWorkspace: string): AgentContext | undefined {
    const workspaceIds = params.getAll("workspaceId");
    if (
        !authorizedWorkspace ||
        workspaceIds.length !== 1 ||
        workspaceIds[0].toLowerCase() !== authorizedWorkspace ||
        params.has("planId")
    )
        return undefined;
    const selected = fields.filter((field) => params.has(field));
    if (selected.length !== 1) return undefined;
    const field = selected[0];
    const identifiers = params.getAll(field);
    const domains = params.getAll("domain");
    if (identifiers.length !== 1 || !uuid.test(identifiers[0]) || domains.length > 1) return undefined;
    const id = identifiers[0].toLowerCase();
    const domain = domains[0];
    if (field === "requirementDocumentId") {
        if (domain === "TEST_DESIGN") return { domain, requirementDocumentId: id };
        if (domains.length === 0) return { requirementDocumentId: id };
    }
    if (field === "runId" && domain === "EXECUTION_REPORT") return { domain, runId: id };
    if (field === "defectId" && domain === "DEFECT_REPAIR") return { domain, defectId: id };
    return undefined;
}

/** Inferred domains describe the previous reply; only explicit input belongs in a replay. */
export function originalAgentContext(
    routing: AgentSchemas["AgentTurnDTO"]["routing"],
): AgentContext | null | undefined {
    if (!routing) return undefined;
    const { domain, requirementDocumentId, runId, defectId } = routing;
    return domain || requirementDocumentId || runId || defectId
        ? { domain, requirementDocumentId, runId, defectId }
        : null;
}
