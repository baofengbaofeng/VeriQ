/**
 * Dedicated resource pages share stable routes and workspace identity; details, breadcrumbs, and workspace switches
 * all compute the return-to-list position from the same mapping.
 */
import type { ResourceKind } from "@veriq/contracts";
export const resourcePages = {
    ELEMENT_CATALOG: {
        path: "/resources/element-catalogs",
        label: "Element catalogs",
        detail: "Element catalog details",
    },
    DATASET: { path: "/resources/datasets", label: "Datasets", detail: "Dataset details" },
    FIXTURE: { path: "/resources/fixtures", label: "Fixtures", detail: "Fixture details" },
    ASSERTION_TEMPLATE: { path: "/resources/assertion", label: "Assertion", detail: "Assertion details" },
    ENVIRONMENT: {
        path: "/resources/environments",
        label: "Execution environments",
        detail: "Execution environment details",
    },
    FLOW: { path: "/resources/flows", label: "Flows", detail: "Flow details" },
    CASE: { path: "/resources/cases", label: "Cases", detail: "Case details" },
    SUITE: { path: "/resources/suites", label: "Suites", detail: "Suite details" },
} as const satisfies Record<ResourceKind, { path: string; label: string; detail: string }>;
export const additionalResourceKinds = [
    "FIXTURE",
    "ASSERTION_TEMPLATE",
    "ENVIRONMENT",
    "FLOW",
    "CASE",
    "SUITE",
] as const;
export function resourceDetailHref(kind: ResourceKind, workspaceId: string, id: string) {
    return `${resourcePages[kind].path}/${encodeURIComponent(id)}?workspaceId=${encodeURIComponent(workspaceId)}`;
}
export function resourcePageAt(path: string) {
    return Object.values(resourcePages).find((page) => {
        const rest = path.slice(page.path.length + 1);
        return path.startsWith(page.path + "/") && !!rest && !rest.includes("/");
    });
}
