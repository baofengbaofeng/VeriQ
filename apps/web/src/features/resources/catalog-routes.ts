/**
 * 元素目录列表与独立详情共用路径定义，详情链接显式携带所属工作区，刷新后仍由目录按当前成员身份确认资源读取范围。
 */
export const catalogListPath = "/resources/element-catalogs";
export const catalogDetailRoute = `${catalogListPath}/:catalogId`;
export const catalogDetailHref = (workspaceId: string, id: string) =>
    `${catalogListPath}/${encodeURIComponent(id)}?workspaceId=${encodeURIComponent(workspaceId)}`;
