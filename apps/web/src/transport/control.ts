/**
 * Map the control service's public DTOs to the existing React views at the transport boundary.
 */
export function controlRoute(path: string, method: string) {
    if (method === "POST" && path === "/auth/login") return "/login";
    if (method === "POST" && path === "/auth/logout") return "/logout";
    if (method === "GET" && (path === "/auth/session" || path === "/account")) return "/me";
    // Rewrite only the complete runtimes path segment for methods supported by the device adapter.
    // Preserve nested paths and query parameters verbatim.
    if (["GET", "PUT", "POST"].includes(method)) {
        return path.replace(/^(\/workspaces\/[^/]+)\/runtimes(?=\/|\?|$)/, "$1/devices");
    }
    return path;
}

/**
 * Require an existing request identity on workspace create and edit payloads. Only the initiating
 * workflow knows when a lost response should reuse its original ID. The server still validates the
 * complete submission.
 */
export function controlInput(path: string, method: string, data: unknown) {
    if (
        ((method === "POST" && path === "/workspaces") || (method === "PATCH" && /^\/workspaces\/[^/]+$/.test(path))) &&
        typeof data === "object" &&
        data !== null &&
        !("requestId" in data)
    ) {
        throw new Error("WORKSPACE_REQUEST_ID_REQUIRED");
    }
    return data;
}

/**
 * Represent the service's membership projection before mapping workspace identifiers and archive flags
 * into the shared view.
 */
type Membership = {
    archived?: boolean;
    archivedEnvironment?: boolean;
    key?: string;
    revision?: number;
    workspaceId: string;
    name: string;
    role: string;
    permissions?: string[];
    createdAt?: string;
};
/**
 * Carry enrollment state separately from connectivity and administrative grants. A reachable device may
 * still be revoked or waiting for approval.
 */
type Device = {
    headless?: boolean | null;
    runtimeId: string;
    revoked?: boolean;
    name: string;
    online: boolean;
    engineId: string;
    capabilities?: { os: string; arch: string; browsers: string[] } | null;
    lastSeenAt?: string | null;
    enrolled?: boolean;
    ownerId?: string;
    ownerType?: "USER" | "SERVICE_ACCOUNT";
    canManage?: boolean;
    allowCredentialDelivery?: boolean;
    trustStatus?: "MANAGED" | "USER_REGISTERED";
    sharedWithWorkspace?: boolean;
    sharedWithUserIds?: string[];
};
/**
 * Share the account fields returned during login and session lookup. Only session views need the
 * expiration alongside the mapped user.
 */
type Identity = {
    displayName?: string;
    systemAdmin?: boolean;
    accountId: string;
    email: string;
    expiresAt: string;
    createdAt?: string;
};

/**
 * Keep workspace archival distinct from an archived environment. Preserve an absent permission list so
 * callers can distinguish omitted details from an explicit empty grant.
 */
function workspace(item: Membership) {
    return {
        id: item.workspaceId,
        name: item.name,
        key: item.key ?? item.workspaceId,
        revision: item.revision,
        role: item.role,
        ...(item.permissions && { permissions: item.permissions }),
        archived: item.archived === true,
        archivedEnvironment: item.archivedEnvironment === true,
        createdAt: item.createdAt,
    };
}

/**
 * Supply the workspace from the matched route and normalize the device response. Revocation and pending
 * enrollment take precedence over the last connectivity sample.
 */
function device(item: Device, workspaceId: string) {
    return {
        workspaceId,
        id: item.runtimeId,
        headless: item.headless,
        name: item.name,
        ownerId: item.ownerId,
        ownerType: item.ownerType,
        status: item.revoked ? "REVOKED" : item.enrolled === false ? "PENDING" : item.online ? "ONLINE" : "OFFLINE",
        location: "CONNECTED_LOCAL",
        // Missing sharing or management flags must not enable privileged controls. An unreported trust
        // class also cannot be displayed as a managed device.
        sharedWithWorkspace: item.sharedWithWorkspace === true,
        sharedWithUserIds: item.sharedWithUserIds ?? [],
        trustStatus: item.trustStatus ?? "USER_REGISTERED",
        lastSeenAt: item.lastSeenAt ?? undefined,
        capabilities: {
            engineVersion: item.engineId,
            ...(item.capabilities && { os: item.capabilities.os, arch: item.capabilities.arch }),
            browsers: item.capabilities?.browsers ?? [],
        },
        allowCredentialDelivery: item.allowCredentialDelivery === true,
        canManage: item.canManage === true,
    };
}

/**
 * Adapt the response using the original feature route. Some endpoints return a bare document, some need
 * a view projection, and the remaining envelope-based operations expose only their data field.
 */
export function controlView(path: string, method: string, body: unknown) {
    const route = path.split("?")[0] ?? "";
    if (
        /^\/runtime\/enrollments\/(?:inspect|[^/]+\/approve)$/.test(route) ||
        /^\/workspaces\/[^/]+\/(?:members|invitations)(?:\/[^/]+)?$/.test(route) ||
        /^\/workspaces\/[^/]+\/role-policy$/.test(route) ||
        /^\/workspaces\/[^/]+\/service-accounts(?:\/[^/]+\/(?:disable|tokens(?:\/[^/]+\/revoke)?))?$/.test(route) ||
        /^\/workspaces\/[^/]+\/attachment-uploads\/[^/]+$/.test(route) ||
        /^\/workspaces\/[^/]+\/(?:attachment-library|step-files|requirement-documents)(?:\/|$)/.test(route) ||
        /^\/workspaces\/[^/]+\/(?:resource-version-options|resources|jobs)(?:\/|$)/.test(route) ||
        /^\/workspaces\/[^/]+\/(?:execution-plans|runs|attempts|manual-tests|test-defects)(?:\/|$)/.test(route) ||
        /^\/workspaces\/[^/]+\/(?:credentials|auth-adapters|quality|table-queries|ai|agent)(?:\/|$)/.test(route) ||
        route === "/auth/invitations/accept" ||
        route === "/desktop/authorize" ||
        route.startsWith("/account/skills") ||
        /^\/workspaces\/[^/]+\/(?:skills(?:\/|$)|devices\/[^/]+\/browser$)/.test(route) ||
        route === "/account/preferences" ||
        route === "/account/password" ||
        route === "/notifications" ||
        route.startsWith("/notifications/") ||
        route === "/admin/config" ||
        route === "/admin/users" ||
        route.startsWith("/admin/users/") ||
        route === "/auth/password-reset" ||
        route === "/auth/password-reset/confirm" ||
        route === "/audit/ui-events" ||
        /^\/(?:admin|workspaces\/[^/]+)\/audit(?:\/options)?$/.test(route) ||
        /^\/account\/sessions(?:\/[^/]+)?$/.test(route) ||
        route === "/setup" ||
        route === "/auth/logout" ||
        /^\/workspaces\/[^/]+\/devices\/[^/]+\/quota$/.test(route)
    )
        return body;
    // Runtime detail and grant updates return the same device projection. Extract the workspace from
    // the original request because the device object alone does not establish its viewing context.
    const detail = /^\/workspaces\/([^/]+)\/runtimes\/[^/]+(?:\/(?:grants|trust|credential-delivery))?$/.exec(route);
    if (detail?.[1]) return device(body as Device, detail[1]);
    if (route === "/account/profile") return body;
    if (route === "/auth/login" || (method === "GET" && ["/account", "/auth/session"].includes(route))) {
        // Account and session reads share the same underlying route but their consumers expect
        // different shapes. Preserve expiration on the session projection without extending the account
        // model.
        const identity = body as Identity;
        const user = {
            id: identity.accountId,
            email: identity.email,
            displayName: identity.displayName || identity.email,
            disabled: false,
            systemAdmin: identity.systemAdmin === true,
            createdAt: identity.createdAt,
        };
        return route === "/account" ? user : { user, expiresAt: identity.expiresAt };
    }
    if ((method === "POST" && route === "/workspaces") || (method === "PATCH" && /^\/workspaces\/[^/]+$/.test(route)))
        return workspace(body as Membership);
    if (method === "GET") {
        const match = /^\/workspaces\/([^/]+)\/runtimes$/.exec(route);
        if (match || route === "/workspaces") {
            const page = body as { page: number; size: number; total: number; items: unknown[] };
            const workspaceId = match?.[1];
            const items = workspaceId
                ? page.items.map((item) => device(item as Device, workspaceId))
                : page.items.map((item) => workspace(item as Membership));
            // Preserve server paging metadata while converting only the current rows. Derive the last
            // page from the filtered total so a short final page cannot shrink the collection.
            return { ...page, items, totalPages: Math.ceil(page.total / page.size) };
        }
        if (/^\/workspaces\/[^/]+$/.test(route)) return workspace(body as Membership);
    }
    return (body as { data?: unknown })?.data;
}
