import { matchPath } from "react-router-dom";
import { catalogDetailRoute, catalogListPath } from "../features/resources/catalog/catalog-routes";
import { datasetDetailRoute, datasetListPath } from "../features/resources/datasets/dataset-routes";
import { resourcePageAt } from "../features/resources/resource-routes";

/**
 * When the workspace changes on a detail page, fall back to the list path of that resource kind, including catalog
 * and dataset details, so the new workspace does not keep using the old resource identifier.
 */
export function resourceListPathForDetail(pathname: string): string | undefined {
    const resource = resourcePageAt(pathname);
    if (resource) return resource.path;
    if (matchPath(catalogDetailRoute, pathname)) return catalogListPath;
    if (matchPath(datasetDetailRoute, pathname)) return datasetListPath;
}
