import { hasWorkspacePermission } from "../workspaces/workspace-access";
import { Fragment, type ReactNode } from "react";
import { type ResourceKind } from "@veriq/contracts";
import { type Workspace } from "../workspaces/adapters";
import { useRequestLifetime } from "../../transport/request-lifetime";

export const clean = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export const pretty = (value: unknown) => JSON.stringify(value, null, 2);

export const editableRole = (workspace: Workspace, kind: ResourceKind) =>
    !workspace.archived && hasWorkspacePermission(workspace, kind === "ENVIRONMENT" ? "manage_environment" : "edit");

/**
 * * 只挂载持有当前信号的视图，开发模式重放或父边界变更后重新提交查询，旧请求始终保留已关闭的信号。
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
 * * 已选和未选工作区时复用同一个标题映射，执行环境保留侧栏采用的名称，普通资源页沿用各自的类型名称。
 */
export function resourceTitle(kind?: ResourceKind) {
    return kind === "ENVIRONMENT" ? "environments" : kind ? `kinds.${kind}` : "resources";
}

// 夹具和断言用同一个面向用户的名称贯穿创建页与详情标题，保存和草稿校验继续读取契约枚举值。
export const usesLocalizedHeading = (kind?: ResourceKind) => kind === "FIXTURE" || kind === "ASSERTION_TEMPLATE";

export function diagnosticRows<T extends { code: string; path?: string; message: string }>(issues: T[]) {
    // 只读诊断没有可编辑行状态，路径、代码、消息及完整快照项组成语义身份，同一诊断重复出现时再附出现次数；这种 key 保留
    // 顺序和重复项，也无需伪造后端诊断 ID。
    const occurrences = new Map<string, number>();
    return issues.map((issue) => {
        const semantic = JSON.stringify(issue);
        const occurrence = occurrences.get(semantic) ?? 0;
        occurrences.set(semantic, occurrence + 1);
        return { issue, key: JSON.stringify([semantic, occurrence]) };
    });
}
