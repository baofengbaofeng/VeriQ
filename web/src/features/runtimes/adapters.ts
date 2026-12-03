import type { PlatformComponents } from "@veriq/contracts";
import { pageQueryString, type PageQuery } from "../../lib/page-query";
import { request } from "../../transport/api";

type Schemas = PlatformComponents["schemas"];

/**
 * RuntimeDTO 别名，登记设备、信任状态、授权矩阵与凭证投递开关。心跳与租约语义由服务端解释；心跳与租约是否过期一律交由
 * 服务端判定。
 * 所有变更必须带 workspaceId；吊销后不可再领取作业。
 */
export type Runtime = Schemas["RuntimeDTO"];
/**
 * Workspace 作用域内 Runtime 登记、授权、信任与服务账号令牌发放的专用 API 集合。服务账号令牌仅用于登记，不替代用户会话
 * 。
 * enrollment inspect/approve 跨空间，但 grant/trust/revoke 始终绑定 workspace 路径。
 */
export const runtimeApi = {
    detail: (ws: string, id: string, signal?: AbortSignal) =>
        request<Runtime>(
            "/workspaces/" + encodeURIComponent(ws) + "/runtimes/" + encodeURIComponent(id),
            "GET",
            undefined,
            signal,
        ),
    delivery: (ws: string, id: string, allowCredentialDelivery: boolean, signal?: AbortSignal) =>
        request<Runtime>(
            `/workspaces/${ws}/runtimes/${id}/credential-delivery`,
            "PUT",
            { allowCredentialDelivery },
            signal,
        ),
    list: (ws: string, options?: PageQuery, signal?: AbortSignal) =>
        request<Schemas["RuntimeDTOPageEnvelope"]["data"]>(
            `/workspaces/${ws}/runtimes` + pageQueryString(options),
            "GET",
            undefined,
            signal,
        ),
    inspect: (userCode: string, signal?: AbortSignal) =>
        request<Schemas["EnrollmentPreview"]>("/runtime/enrollments/inspect", "POST", { userCode }, signal),
    approve: (id: string, data: Schemas["EnrollmentApprove"], signal?: AbortSignal) =>
        request<Runtime>(`/runtime/enrollments/${id}/approve`, "POST", data, signal),
    grants: (ws: string, id: string, data: Schemas["RuntimeGrantWrite"], signal?: AbortSignal) =>
        request<Runtime>(`/workspaces/${ws}/runtimes/${id}/grants`, "PUT", data, signal),
    trust: (ws: string, id: string, data: Schemas["RuntimeTrustWrite"], signal?: AbortSignal) =>
        request<Runtime>(`/workspaces/${ws}/runtimes/${id}/trust`, "PUT", data, signal),
    revoke: (ws: string, id: string, signal?: AbortSignal) =>
        request<Runtime>(`/workspaces/${ws}/runtimes/${id}/revoke`, "POST", {}, signal),
    accounts: (ws: string, options?: PageQuery, signal?: AbortSignal) =>
        request<Schemas["ServiceAccountDTOPageEnvelope"]["data"]>(
            `/workspaces/${ws}/service-accounts` + pageQueryString(options),
            "GET",
            undefined,
            signal,
        ),
    createAccount: (ws: string, name: string, signal?: AbortSignal) =>
        request<Schemas["ServiceAccountDTO"]>(`/workspaces/${ws}/service-accounts`, "POST", { name }, signal),
    issueToken: (ws: string, id: string, signal?: AbortSignal) =>
        request<Schemas["ServiceTokenDTO"]>(
            `/workspaces/${ws}/service-accounts/${id}/tokens`,
            "POST",
            { purpose: "RUNTIME_ENROLLMENT" },
            signal,
        ),
    disableAccount: (ws: string, id: string, signal?: AbortSignal) =>
        request<Schemas["ServiceAccountDTO"]>(`/workspaces/${ws}/service-accounts/${id}/disable`, "POST", {}, signal),
};
