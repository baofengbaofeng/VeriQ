/**
 * The element catalog list and standalone detail share path definitions; the detail link explicitly carries its
 * workspace, and after a refresh the directory still confirms resource read scope by current member identity.
 */
export const catalogListPath = "/resources/element-catalogs";
export const catalogDetailRoute = `${catalogListPath}/:catalogId`;
export const catalogDetailHref = (workspaceId: string, id: string) =>
    `${catalogListPath}/${encodeURIComponent(id)}?workspaceId=${encodeURIComponent(workspaceId)}`;
