import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createServer } from "node:https";
import { createServer as reservation, type AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page, type Route } from "@playwright/test";
import { currentSession } from "./control-session";
import { origin, type EditorScope } from "./editor-fixture";

/**
 * Provision the operator-owned dataset connection only on a disposable API
 * instance. The UI still sends the real request and the API performs TLS, grant
 * checks, mapping, validation and publication against the same isolated store.
 */
export async function withDatasetSource<T>(
    page: Page,
    scope: EditorScope,
    environmentVersionId: string,
    run: (api: string, connection: string, version: string) => Promise<T>,
) {
    const db = new URL(process.env.VERIQ_DATABASE_URL ?? "");
    if (
        db.hostname !== "127.0.0.1" ||
        !/^\/veriq_[a-z0-9_]+_test$/.test(db.pathname) ||
        process.env.VERIQ_ORIGIN !== origin
    )
        throw new Error("Expected an isolated test installation");
    const connection = randomUUID();
    const { user } = await currentSession(page.request);
    const credential = await page.request.post("/api/v1/workspaces/" + scope.workspaceId + "/credentials", {
        headers: scope.headers,
        data: {
            secretRef: "browser_catalog",
            allowedIdentityIds: ["dataset:" + connection],
            value: { token: "browser-only-material" },
        },
    });
    expect(credential.status()).toBe(201);
    const version = (await credential.json()).versionId;
    const root = await mkdtemp(join(tmpdir(), "veriq-preview-"));
    const local = reservation();
    let source: ReturnType<typeof createServer> | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    const match = (url: URL) =>
        url.origin === origin &&
        url.pathname.startsWith("/api/v1/workspaces/" + scope.workspaceId + "/resources/") &&
        /\/(http-connections|http-preview|validation-preview|validate|publish)$/.test(url.pathname);
    try {
        const modulePath = "../../../integration/assets/loopback-cert.mjs";
        const { certificate } = await import(modulePath);
        const file = certificate(root);
        let calls = 0;
        source = createServer({ key: file("site.key"), cert: file("site.pem") }, (req, res) => {
            if (
                req.headers.authorization !== "Bearer browser-only-material" ||
                req.method !== "GET" ||
                req.url !== "/items?q=first&q="
            ) {
                res.writeHead(403).end();
                return;
            }
            calls++;
            res.writeHead(200, { "Content-Type": "application/json" }).end(
                JSON.stringify({ items: [{ id: "one", name: "One" }] }),
            );
        });
        source.listen(0, "127.0.0.1");
        await once(source, "listening");
        const registry = {
            [connection]: {
                workspaceId: scope.workspaceId,
                environmentVersionId,
                userIds: [user.accountId],
                origin: "https://127.0.0.1:" + (source.address() as AddressInfo).port,
                address: "127.0.0.1",
                caPem: file("ca.pem"),
                routes: { "/items": ["GET"] },
                authKinds: ["BEARER"],
                credentials: { browser_catalog: { versionId: version, purposes: ["BEARER"] } },
            },
        };
        local.listen(0, "127.0.0.1");
        await once(local, "listening");
        const address = "127.0.0.1:" + (local.address() as AddressInfo).port;
        await new Promise<void>((resolve) => local.close(() => resolve()));
        const api = "http://" + address;
        child = spawn(process.env.VERIQ_TEST_SERVER ?? "veriq-server", ["--listen", address], {
            stdio: "ignore",
            env: { ...process.env, VERIQ_LISTEN: address, VERIQ_HTTP_DATASETS: JSON.stringify(registry) },
        });
        await once(child, "spawn");
        await expect
            .poll(
                async () =>
                    fetch(api + "/ready", { redirect: "error" }).then(
                        (r) => r.status,
                        () => 0,
                    ),
                { timeout: 15000 },
            )
            .toBe(200);
        await page.route(match, async (route: Route) => {
            const url = new URL(route.request().url());
            const response = await route.fetch({ url: api + url.pathname + url.search, maxRedirects: 0 });
            try {
                await route.fulfill({ response });
            } finally {
                await response.dispose();
            }
        });
        const result = await run(api, connection, version);
        expect(calls).toBe(1);
        return result;
    } finally {
        await page.unroute(match);
        if (child?.pid && child.exitCode === null && child.signalCode === null) {
            const closed = once(child, "close");
            child.kill("SIGTERM");
            await closed;
        }
        if (local.listening) local.close();
        source?.closeAllConnections();
        source?.close();
        await rm(root, { recursive: true, force: true });
    }
}
