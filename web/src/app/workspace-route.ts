import { matchPath } from "react-router-dom";
import { catalogDetailRoute, catalogListPath } from "../features/resources/catalog/catalog-routes";
import { datasetDetailRoute, datasetListPath } from "../features/resources/datasets/dataset-routes";
import { resourcePageAt } from "../features/resources/resource-routes";

/**
 * 详情页切换工作区时退回该类资源的列表路径，包括目录和数据集详情，避免在新空间继续使用旧资源编号。
 */
export function resourceListPathForDetail(pathname: string): string | undefined {
    const resource = resourcePageAt(pathname);
    if (resource) return resource.path;
    if (matchPath(catalogDetailRoute, pathname)) return catalogListPath;
    if (matchPath(datasetDetailRoute, pathname)) return datasetListPath;
}
