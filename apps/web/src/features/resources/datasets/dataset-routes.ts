/**
 * The dataset detail link carries both the resource and workspace IDs; the list, navigation, and authorization
 * directory share the same path, so the owning space can still be confirmed on refresh.
 */

/**
 * The resource page, breadcrumbs, and return targets when switching workspaces share the list path, unifying the
 * current sidebar selection and the real navigation link.
 */
export const datasetListPath = "/resources/datasets";

/**
 * The detail route is shared by callers that recognize list subpaths; before an actual request, both the resource and
 * workspace IDs must still be validated independently.
 */
export const datasetDetailRoute = `${datasetListPath}/:datasetId`;

/**
 * The detail entry accepts only the resource and workspace IDs returned by the server; after explicit encoding, the
 * directory verifies workspace membership before mounting the view.
 */
export function datasetDetailHref(workspaceId: string, datasetId: string) {
    return `${datasetListPath}/${encodeURIComponent(datasetId)}?workspaceId=${encodeURIComponent(workspaceId)}`;
}

/**
 * The list return position belongs to the current workspace and this navigation; browser history entries carry only
 * page view parameters and take no part in data-read authorization.
 */
export type DatasetListPosition = {
    workspaceId: string;
    search: string;
    status: string;
    datasetFormats?: string[];
    assertionTypes?: string[];
    severities?: string[];
    page: number;
    pageSize: number;
};

/**
 * Restores the list position matching the workspace when returning from details; opening details directly or
 * switching to another space still uses that list's default parameters.
 */
export function restoreDatasetListPosition(state: unknown, workspaceId: string): DatasetListPosition | undefined {
    if (!state || typeof state !== "object") return;
    const position = state as Partial<DatasetListPosition>;
    if (
        position.workspaceId === workspaceId &&
        typeof position.search === "string" &&
        typeof position.status === "string" &&
        typeof position.page === "number" &&
        Number.isSafeInteger(position.page) &&
        position.page > 0 &&
        typeof position.pageSize === "number" &&
        [5, 10, 20, 25, 50, 100].includes(position.pageSize)
    )
        return {
            workspaceId,
            search: position.search,
            status: position.status,
            ...(Array.isArray(position.datasetFormats) && { datasetFormats: position.datasetFormats }),
            ...(Array.isArray(position.assertionTypes) && { assertionTypes: position.assertionTypes }),
            ...(Array.isArray(position.severities) && { severities: position.severities }),
            page: position.page,
            pageSize: position.pageSize,
        };
}
