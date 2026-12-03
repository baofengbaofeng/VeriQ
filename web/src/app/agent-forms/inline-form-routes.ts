/**
 * The embedded page accepts only product paths of the current capability and explicitly supported query parameters,
 * ignoring the browser's global history. When the dataset returns to the list, the fixed workspace is restored.
 */
import { resourcePageAt } from "../../features/resources/resource-routes";
import { datasetListPath } from "../../features/resources/datasets/dataset-routes";
import type { WorkspaceFormReference } from "../../features/agent/forms/workspace-forms";
import { formDestination } from "./form-destination";

type RouteScope = Pick<WorkspaceFormReference, "workspaceId" | "capability">;
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const base = "https://inline.invalid";

export function inlineFormPath(scope: RouteScope, href: string): string | undefined {
    const destination = formDestination({ type: "OPEN_WORKSPACE_FORM", ...scope }, "web");
    if (destination?.platform !== "web" || !href.startsWith("/") || /[\\#\s]/.test(href) || href.startsWith("//"))
        return;
    const target = new URL(href, base);
    const entry = new URL(destination.href, base);
    if (scope.capability === "NOTIFICATION_INBOX" && target.pathname === "/reports") {
        const query = target.searchParams;
        if (
            query.size !== 2 ||
            query.get("workspaceId") !== scope.workspaceId ||
            !uuid.test(query.get("runId") ?? "")
        ) {
            return;
        }
        return target.pathname + target.search;
    }
    const dataset =
        scope.capability === "HTTP_DATASET" &&
        target.pathname.startsWith(`${datasetListPath}/`) &&
        uuid.test(target.pathname.slice(datasetListPath.length + 1));
    const resource = resourcePageAt(target.pathname);
    const scopedResource =
        resource?.path === entry.pathname &&
        ["ENVIRONMENT", "FIXTURE"].includes(scope.capability) &&
        uuid.test(target.pathname.slice(entry.pathname.length + 1));
    if (target.origin !== base || (target.pathname !== entry.pathname && !dataset && !scopedResource)) return;
    const query = target.searchParams;
    const extra =
        scope.capability === "NOTIFICATION_INBOX"
            ? "notificationId"
            : entry.pathname === "/reports"
              ? "runId"
              : undefined;
    for (const [key, value] of query) {
        if (query.getAll(key).length !== 1) return;
        if (key === extra && uuid.test(value)) continue;
        if (!entry.searchParams.has(key) || entry.searchParams.get(key) !== value) return;
    }
    if (entry.searchParams.get("tab") !== query.get("tab")) return;
    for (const [key, value] of entry.searchParams) query.set(key, value);
    return target.pathname + target.search;
}
