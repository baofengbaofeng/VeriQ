/** Translate private AI directory reads and mutations without broadening the desktop command surface. */
type Page = { page: number; size: number; total: number; items: Record<string, unknown>[] };
type Providers = { providers: string[]; policy: { provider: string } | null };

export function conversationView(workspaceId: string, action: string, response: unknown) {
    if (action === "providers") {
        const { providers, policy } = response as Providers;
        const selected = policy?.provider ?? null;
        return {
            defaultProviderId: selected,
            agentProviderId: null,
            resolvedProviderId: selected,
            providerStatus: !selected ? "UNCONFIGURED" : providers.includes(selected) ? "READY" : "UNAVAILABLE",
        };
    }
    if (action === "conversations" || action === "history") {
        const { items, page, size, total } = response as Page;
        return {
            page,
            size,
            total,
            totalPages: Math.ceil(total / size),
            items: items.map((item) =>
                action === "history"
                    ? {
                          id: item.turnId,
                          text: item.prompt,
                          reply: item.answer ?? undefined,
                          createdAt: item.createdAt,
                          status: item.status === "EXPIRED" ? "FAILED" : item.status,
                          ...(item.status === "EXPIRED" ? { errorCode: "TURN_EXPIRED" } : {}),
                      }
                    : { ...item, workspaceId, archived: Boolean(item.archived) },
            ),
        };
    }
    const item = response as Record<string, unknown>;
    return { ...item, workspaceId, archived: Boolean(item.archived) };
}

export function conversationRequest(path: string, method: string, data?: unknown) {
    const [pathname, search] = path.split("?");
    const match = /^\/workspaces\/([\w-]+)\/agent\/(settings|sessions)(?:\/([\w-]+)(\/turns)?)?$/.exec(pathname ?? "");
    if (!match?.[1]) return;
    const workspaceId = match[1];
    const [, , resource, id, turns] = match;
    const query = new URLSearchParams(search);
    const page = Number(query.get("page") ?? 1),
        size = Number(query.get("size") ?? 10);
    const send = (action: string, payload: object) => ({
        route: "/workspaces/" + workspaceId + "/ai/" + action,
        data: payload,
        project: (result: unknown) => conversationView(workspaceId, action, result),
    });
    if (resource === "settings") return method === "GET" && !id ? send("providers", {}) : undefined;
    if (turns) return method === "GET" ? send("history", { conversationId: id, page, size }) : undefined;
    if (method === "GET")
        return id
            ? send("conversation", { id })
            : send("conversations", {
                  page,
                  size,
                  archived: query.get("archived") === "true",
                  q: query.get("q") ?? "",
              });
    if (method === "POST" && !id)
        return send("create-conversation", { title: (data as { title?: string })?.title ?? "New conversation" });
    if (method === "PATCH" && id)
        return send("rename-conversation", { id, title: (data as { title?: string })?.title });
    if (method === "DELETE" && id) return send("archive-conversation", { id });
}
