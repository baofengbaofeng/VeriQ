import { validateSchema, type PlatformComponents } from "@veriq/contracts";
import { localPageQuery } from "../../../runtime/src/offline/page-query.ts";
import { object } from "../main/policy";
import type { ResourceRead, PageQuery, ResourceQuery } from "../shared/local-query";
type S = PlatformComponents["schemas"];

/**
 * 单次查询只使用同一个已授权版本的行数组，稳定排序后同时产生总数、当前页和越界信息。
 */
export function projectPage<T>(
    rows: T[],
    query: PageQuery,
    fields: (row: T) => unknown[],
    compare?: (a: T, b: T) => number,
) {
    const { page, size, q } = localPageQuery(query);
    const matching = q
        ? rows.filter((row) =>
              fields(row).some((value) =>
                  String(value ?? "")
                      .toLowerCase()
                      .includes(q),
              ),
          )
        : [...rows];
    if (compare) matching.sort(compare);
    return {
        page,
        size,
        total: matching.length,
        totalPages: Math.ceil(matching.length / size),
        items: matching.slice((page - 1) * size, page * size),
    };
}
const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
type Source = {
    resources: S["ResourceDTO"][];
    versions: S["ResourceVersionDTO"][];
    drafts?: S["DraftDTO"][];
    sourceFiles?: Record<string, S["CompiledSourceDTO"]>;
};
const keys: Record<ResourceRead["collection"], string[]> = {
    resources: ["query"],
    versions: ["resourceId", "query"],
    dependents: ["resourceId", "query"],
    versionOptions: ["query"],
    versionOption: ["versionId"],
    resource: ["resourceId"],
    draft: ["resourceId"],
    version: ["resourceId", "versionId"],
    sourceFiles: ["resourceId", "versionId"],
    sourcePage: ["resourceId", "versionId", "query"],
    scope: [],
};
/**
 * 只从 DSL 关联字段提取版本引用，业务行值、描述或脚本中出现相同字符串不会生成依赖。
 */
function references(content: S["ResourceDocumentV1"]) {
    const refs: string[] = [];
    const steps: S["StepV1"][] = [];
    const assertions: S["AssertionV1"][] = [];
    if (content.kind === "CASE") {
        const doc = content.document;
        refs.push(doc.catalogVersionId, ...Object.values(doc.datasetBindings ?? {}));
        if (doc.fixtureVersionId) refs.push(doc.fixtureVersionId);
        if (doc.datasetVersionId) refs.push(doc.datasetVersionId);
        for (const list of [
            doc.lifecycle?.prepare ?? [],
            doc.steps,
            ...(doc.lifecycle?.cleanup ?? []).map((branch) => branch.steps),
        ]) {
            for (const step of list) steps.push(step);
        }
    }
    if (content.kind === "FLOW") for (const step of content.document.steps) steps.push(step);
    if (content.kind === "SUITE") {
        for (const item of content.document.cases) {
            refs.push(item.versionId);
            if (item.datasetVersionId) refs.push(item.datasetVersionId);
        }
    }
    if (content.kind === "ASSERTION_TEMPLATE") assertions.push(...content.document.assertions);
    for (const step of steps) {
        if (step.action === "callFlow") refs.push(step.versionId);
        assertions.push(...(step.beforeAssertions ?? []), ...(step.afterAssertions ?? []));
    }
    for (const assertion of assertions) if (assertion.type === "template") refs.push(assertion.versionId);
    return refs;
}
/**
 * 资源数据已由后台验证签名和工作区，此处逐项校验集合参数并且只返回相应头信息或单条详情。
 */
export function queryResources(source: Source, read: ResourceRead) {
    const collection = read.collection;
    if (!Object.hasOwn(keys, collection)) throw new Error("IPC_OPERATION_DENIED");
    object(read, ["collection", ...keys[collection]]);
    for (const field of keys[collection]) {
        if (field !== "query" && validateSchema("Id", Reflect.get(read, field)).length)
            throw new Error("IPC_PAYLOAD_INVALID");
    }
    const query: ResourceQuery & { excludeArchived?: boolean; resourceId?: string; exactPath?: string } =
        "query" in read ? (read.query ?? {}) : {};
    const extra =
        collection === "resources"
            ? ["kind", "status", "excludeKind", "excludeStatus", "key"]
            : collection === "versionOptions"
              ? ["kind", "excludeArchived", "resourceId"]
              : collection === "sourcePage"
                ? ["exactPath"]
                : [];
    const page = localPageQuery(query, extra);
    if (query.resourceId !== undefined && validateSchema("Id", query.resourceId).length)
        throw new Error("INVALID_FILTER");
    if (
        query.exactPath !== undefined &&
        (typeof query.exactPath !== "string" || !query.exactPath || query.exactPath.length > 512)
    )
        throw new Error("INVALID_FILTER");
    if (query.excludeArchived !== undefined && typeof query.excludeArchived !== "boolean")
        throw new Error("INVALID_FILTER");
    if (query.excludeKind !== undefined && typeof query.excludeKind !== "string") throw new Error("INVALID_FILTER");
    const excluded = query.excludeKind?.split(",") ?? [];
    for (const kind of [query.kind, ...excluded])
        if (kind !== undefined && validateSchema("ResourceKind", kind).length) throw new Error("INVALID_FILTER");
    for (const status of [query.status, query.excludeStatus])
        if (status !== undefined && !["DRAFT", "PUBLISHED", "ARCHIVED"].includes(status))
            throw new Error("INVALID_FILTER");
    if (query.key !== undefined && validateSchema("Key", query.key).length) throw new Error("INVALID_FILTER");
    const resourceId = "resourceId" in read ? read.resourceId : undefined;
    const versionId = "versionId" in read ? read.versionId : undefined;
    const version = versionId
        ? source.versions.find((v) => v.id === versionId && (!resourceId || v.resourceId === resourceId))
        : undefined;
    const resource = source.resources.find((r) => r.id === (resourceId ?? version?.resourceId));
    if ((resourceId && !resource) || (versionId && !version)) throw new Error("SNAPSHOT_RESOURCE_NOT_FOUND");
    const header = (v: S["ResourceVersionDTO"], r: S["ResourceDTO"]) => ({
        id: v.id,
        resourceId: r.id,
        resourceName: r.name,
        resourceKey: r.key,
        kind: r.kind,
        versionNo: v.versionNo,
    });
    switch (collection) {
        case "scope":
            return true;
        case "resource":
            return resource;
        case "version":
            return version;
        case "versionOption":
            return { ...header(version!, resource!), content: version!.content };
        case "draft": {
            const draft = source.drafts?.find((row) => row.resourceId === resourceId);
            if (draft) return draft;
            const latest = source.versions.find(
                (v) => v.resourceId === resourceId && v.id === resource?.latestVersionId,
            );
            if (!latest) throw new Error("SNAPSHOT_VERSION_NOT_FOUND");
            return {
                resourceId,
                revision: latest.versionNo,
                content: latest.content,
                updatedAt: latest.publishedAt,
                documentHash: latest.sha256,
            };
        }
        case "sourcePage": {
            const files = source.sourceFiles?.[versionId!];
            if (!files) throw new Error("SOURCE_NOT_AVAILABLE");
            const rows = files.files.filter((file) => query.exactPath === undefined || query.exactPath === file.path);
            return {
                ...projectPage(
                    rows,
                    page,
                    (f) => [f.path],
                    (a, b) => order(a.path, b.path),
                ),
                descriptorSha256: files.descriptorSha256,
            };
        }
        case "sourceFiles": {
            const files = source.sourceFiles?.[versionId!];
            if (!files) throw new Error("SOURCE_NOT_AVAILABLE");
            return files;
        }
        case "versionOptions": {
            const resources = new Map(source.resources.map((r) => [r.id, r]));
            const rows = source.versions.flatMap((v) => {
                const r = resources.get(v.resourceId);
                return r &&
                    (!query.resourceId || r.id === query.resourceId.toLowerCase()) &&
                    (!query.excludeArchived || r.status !== "ARCHIVED") &&
                    (!query.kind || r.kind === query.kind)
                    ? [{ ...header(v, r), ...(query.resourceId ? { sha256: v.sha256 } : {}) }]
                    : [];
            });
            return projectPage(
                rows,
                page,
                (v) => [v.id, v.kind, v.versionNo, v.resourceName, v.resourceKey],
                (a, b) => order(a.resourceKey, b.resourceKey) || a.versionNo - b.versionNo || order(a.id, b.id),
            );
        }
        case "versions":
            return projectPage(
                source.versions.filter((v) => v.resourceId === resourceId),
                page,
                (v) => [v.id, v.versionNo],
                (a, b) => a.versionNo - b.versionNo || order(a.id, b.id),
            );
        default: {
            let rows = source.resources;
            if (collection === "dependents") {
                const targets = new Set(source.versions.filter((v) => v.resourceId === resourceId).map((v) => v.id));
                const dependents = new Set(
                    source.versions
                        .filter((v) => references(v.content).some((id) => targets.has(id)))
                        .map((v) => v.resourceId),
                );
                rows = rows.filter((r) => dependents.has(r.id));
            } else
                rows = rows.filter(
                    (r) =>
                        (!query.kind || r.kind === query.kind) &&
                        (!query.status || r.status === query.status) &&
                        (!query.key || r.key === query.key) &&
                        r.status !== query.excludeStatus &&
                        !excluded.includes(r.kind),
                );
            return projectPage(
                rows,
                page,
                (r) => [r.name, r.key],
                (a, b) => order(a.key, b.key) || order(a.id, b.id),
            );
        }
    }
}
