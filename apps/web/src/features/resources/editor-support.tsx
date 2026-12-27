import { hasWorkspacePermission } from "../workspaces/workspace-access";
import { Fragment, type ReactNode } from "react";
import type { ResourceKind } from "@veriq/contracts";
import type { Workspace } from "../workspaces/adapters";
import { useRequestLifetime } from "../../transport/request-lifetime";
import type { Resource } from "./adapters";
import type { StatusTone } from "../../components/StatusTag";

export const resourceStatusTones = {
    DRAFT: "warning",
    PUBLISHED: "success",
    ARCHIVED: "neutral",
} as const satisfies Record<Resource["status"], StatusTone>;

export const clean = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

// Native pattern validation and explicit dialog validation count Unicode code points, matching the resource API.
export const resourceNamePattern = /^(?=.*\S)[^\p{Cc}]{1,200}$/u;

export const pretty = (value: unknown) => JSON.stringify(value, null, 2);

export function invalidInlineJson(scope: Element | null) {
    return scope?.querySelector<HTMLInputElement>('input[data-resource-inline-json][aria-invalid="true"]');
}

export const editableRole = (workspace: Workspace, kind: ResourceKind) =>
    !workspace.archived && hasWorkspacePermission(workspace, kind === "ENVIRONMENT" ? "manage_environment" : "edit");

/**
 * * Mount only a view holding the current signal; after a development-mode replay or parent boundary change, resubmit
 * queries, while old requests always retain an already-closed signal.
 */
export function ResourceLifetime({
    parent,
    fallback,
    children,
}: {
    parent?: AbortSignal;
    fallback?: ReactNode;
    children: (signal: AbortSignal) => ReactNode;
}) {
    const lifetime = useRequestLifetime(parent);
    return lifetime ? <Fragment key={lifetime.generation}>{children(lifetime.signal)}</Fragment> : fallback;
}

/**
 * * Reuse the same title mapping whether or not a workspace is selected; execution environments keep the name used
 * by the sidebar, while ordinary resource pages use their own kind names.
 */
export function resourceTitle(kind?: ResourceKind) {
    return kind === "ENVIRONMENT" ? "environments" : kind ? `kinds.${kind}` : "resources";
}

// Fixtures and assertions use the same user-facing name across the create page and detail heading, while saving
// and draft validation continue to read contract enum values.
export const usesLocalizedHeading = (kind?: ResourceKind) => kind === "FIXTURE" || kind === "ASSERTION";

export function diagnosticRows<T extends { code: string; path?: string; message: string }>(issues: T[]) {
    // Read-only diagnostics have no editable row state; path, code, message, and the full snapshot item form a
    // semantic identity, and repeated occurrences of the same diagnostic add an occurrence count. This key
    // preserves order and duplicates without fabricating a backend diagnostic ID.
    const occurrences = new Map<string, number>();
    return issues.map((issue) => {
        const semantic = JSON.stringify(issue);
        const occurrence = occurrences.get(semantic) ?? 0;
        occurrences.set(semantic, occurrence + 1);
        return { issue, key: JSON.stringify([semantic, occurrence]) };
    });
}
