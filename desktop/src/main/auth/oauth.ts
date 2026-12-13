import { requirePresent } from "@veriq/contracts/required";
import * as oidc from "openid-client";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { diagnosticFetch } from "@veriq/runtime/diagnostics";
import { isTransientGateway, isTransientNetworkError } from "../transport";

/**
 * Employee access credentials are held only by the trusted host, and business transport can obtain only the access
 * token; cancel and logout do not change the standalone Agent's device registration identity.
 */
export interface NativeAuthorization {
    login(): Promise<void>;
    accessToken(): Promise<string>;
    logout(): Promise<void>;
    cancel(): void;
}

/**
 * The protection store persists only the encrypted refresh credential and configuration binding, with the access token
 * kept in memory; tests may replace storage but cannot replace the actual OAuth validation flow.
 */
export interface OAuthStore {
    ensure?(): Promise<void>;
    read(): Promise<{ binding: string; refreshToken: string; subject: string } | undefined>;
    write(value: { binding: string; refreshToken: string; subject: string }): Promise<void>;
    clear(): Promise<void>;
}

type PublicConfig = { issuer: string; clientId: string; audience: string; scope: string };

// openid-client passes the TypeError of a custom fetch back as-is, preserving the distinction between transport
// failure and authorization rejection.
export class OAuthTransportUnavailable extends TypeError {
    constructor() {
        super("OAUTH_TRANSPORT_UNAVAILABLE");
    }
}

/**
 * Native authorization uses the system browser and a one-time loopback callback, delegating PKCE, state, nonce, token
 * exchange, and signature checks to the standard client library.
 */
export class NativeOAuth implements NativeAuthorization {
    private pending: AbortController | undefined;
    private queue: Promise<unknown> = Promise.resolve();
    private access: { value: string; expires: number } | undefined;
    private configuration?: oidc.Configuration;
    private publicConfig?: PublicConfig;

    constructor(
        private readonly origin: string,
        private readonly fetcher: (url: string, init?: RequestInit) => Promise<Response>,
        private readonly store: OAuthStore,
        private readonly openBrowser: (url: string) => Promise<void>,
    ) {}

    private serial<T>(work: () => Promise<T>): Promise<T> {
        const next = this.queue.then(work);
        this.queue = next.catch(() => {});
        return next;
    }

    private async configure(): Promise<oidc.Configuration> {
        if (this.configuration) return this.configuration;
        const response = await this.network(this.origin + "/api/v1/auth/oauth/config", { method: "GET" });
        if (!response.ok) {
            if (
                isTransientGateway(response.status) &&
                (await response.json().catch(() => undefined))?.code !== "OAUTH_NOT_CONFIGURED"
            )
                throw new OAuthTransportUnavailable();
            throw new Error("OAUTH_NOT_CONFIGURED");
        }
        const cfg = (await response.json()).data as PublicConfig | undefined;
        if (
            !cfg ||
            [cfg.issuer, cfg.clientId, cfg.audience, cfg.scope].some(
                (value) => typeof value !== "string" || !value || value.length > 1024,
            )
        )
            throw new Error("OAUTH_CONFIG_INVALID");
        const issuer = new URL(cfg.issuer);
        const local =
            new URL(this.origin).protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(issuer.hostname);
        if (
            issuer.username ||
            issuer.password ||
            issuer.search ||
            issuer.hash ||
            (issuer.protocol !== "https:" && !(local && issuer.protocol === "http:"))
        )
            throw new Error("OAUTH_CONFIG_INVALID");
        this.publicConfig = cfg;
        this.configuration = await oidc.discovery(issuer, cfg.clientId, undefined, oidc.None(), {
            [oidc.customFetch]: async (url, init) => {
                const response = await this.network(url, {
                    method: init.method,
                    headers: init.headers,
                    ...(init.signal ? { signal: init.signal } : {}),
                    ...(init.body === undefined
                        ? {}
                        : { body: init.body instanceof Uint8Array ? new Uint8Array(init.body).buffer : init.body }),
                });
                if (isTransientGateway(response.status)) throw new OAuthTransportUnavailable();
                return response;
            },
            execute: [oidc.enableNonRepudiationChecks, ...(local ? [oidc.allowInsecureRequests] : [])],
        });
        return this.configuration;
    }

    private async network(url: string, init?: RequestInit): Promise<Response> {
        const response = await diagnosticFetch(this.fetcher, "desktop.oauth", url, {
            ...init,
            credentials: "omit",
            redirect: "error",
            signal: AbortSignal.any([AbortSignal.timeout(15000), ...(init?.signal ? [init.signal] : [])]),
        }).catch((error: unknown) => {
            if (isTransientNetworkError(error)) throw new OAuthTransportUnavailable();
            throw error;
        });
        const reader = response.body?.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
            if (reader)
                while (true) {
                    const part = await reader.read();
                    if (part.done) break;
                    size += part.value.length;
                    if (size > 1024 * 1024) throw new Error("OAUTH_RESPONSE_LIMIT");
                    chunks.push(part.value);
                }
        } catch (error) {
            if (isTransientNetworkError(error)) throw new OAuthTransportUnavailable();
            throw error;
        } finally {
            await reader?.cancel().catch(() => undefined);
        }
        return new Response(Buffer.concat(chunks), { status: response.status, headers: response.headers });
    }

    private binding(): string {
        return createHash("sha256")
            .update(JSON.stringify([this.origin, this.publicConfig]))
            .digest("hex");
    }

    private async accept(tokens: oidc.TokenEndpointResponse, subject: string, previous?: string): Promise<void> {
        if (
            !tokens.access_token ||
            !tokens.refresh_token ||
            tokens.refresh_token === previous ||
            tokens.token_type?.toLowerCase() !== "bearer" ||
            !Number.isFinite(tokens.expires_in) ||
            Number(tokens.expires_in) <= 0
        )
            throw new Error("OAUTH_ROTATING_REFRESH_REQUIRED");
        await this.store.write({ binding: this.binding(), refreshToken: tokens.refresh_token, subject });
        this.access = { value: tokens.access_token, expires: Date.now() + Number(tokens.expires_in) * 1000 };
    }

    login(): Promise<void> {
        if (this.pending) return Promise.reject(new Error("OAUTH_AUTHORIZATION_IN_PROGRESS"));
        const controller = new AbortController();
        this.pending = controller;
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(180000)]);
        return this.serial(async () => {
            let server: ReturnType<typeof createServer> | undefined;
            let config: oidc.Configuration | undefined;
            let issuedRefresh: string | undefined;
            let aborted: (() => void) | undefined;
            try {
                if (signal.aborted) throw new Error("OAUTH_CANCELLED");
                await this.store.ensure?.();
                if (signal.aborted) throw new Error("OAUTH_CANCELLED");
                this.access = undefined;
                await this.store.clear();
                config = await this.configure();
                if (signal.aborted) throw new Error("OAUTH_CANCELLED");
                const verifier = oidc.randomPKCECodeVerifier();
                const challenge = await oidc.calculatePKCECodeChallenge(verifier);
                const state = oidc.randomState(),
                    nonce = oidc.randomNonce();
                let callback!: (url: URL) => void;
                let rejectCallback!: (error: Error) => void;
                let consumed = false;
                const completed = new Promise<URL>((resolve, reject) => {
                    callback = resolve;
                    rejectCallback = reject;
                });
                const outcome = completed.then(
                    (url) => ({ url }),
                    (error: unknown) => ({ error }),
                );
                server = createServer((request, response) => {
                    const address = server?.address();
                    const expected = typeof address === "object" && address ? `127.0.0.1:${address.port}` : "";
                    if (
                        request.method !== "GET" ||
                        request.headers.host !== expected ||
                        !request.url?.startsWith("/oauth/callback?") ||
                        consumed
                    ) {
                        response.writeHead(404).end();
                        return;
                    }
                    const url = new URL(request.url, `http://${expected}`);
                    if (url.searchParams.getAll("state").length !== 1 || url.searchParams.get("state") !== state) {
                        response.writeHead(400).end("Authorization state mismatch");
                        rejectCallback(new Error("OAUTH_STATE_INVALID"));
                        return;
                    }
                    consumed = true;
                    response
                        .writeHead(200, {
                            "Content-Type": "text/plain",
                            "Cache-Control": "no-store",
                            "Content-Security-Policy": "default-src 'none'",
                        })
                        .end("Return to VeriQ.");
                    callback(url);
                });
                aborted = () => rejectCallback(new Error("OAUTH_CANCELLED"));
                signal.addEventListener("abort", aborted, { once: true });
                await new Promise<void>((resolve, reject) => {
                    requirePresent(server).once("error", reject);
                    requirePresent(server).listen(0, "127.0.0.1", resolve);
                });
                const address = server?.address();
                if (typeof address !== "object" || !address) throw new Error("OAUTH_CALLBACK_UNAVAILABLE");
                const redirect = `http://127.0.0.1:${address.port}/oauth/callback`;
                const url = oidc.buildAuthorizationUrl(config, {
                    redirect_uri: redirect,
                    response_type: "code",
                    scope: requirePresent(this.publicConfig).scope,
                    resource: requirePresent(this.publicConfig).audience,
                    code_challenge: challenge,
                    code_challenge_method: "S256",
                    state,
                    nonce,
                    prompt: "login",
                    max_age: "0",
                });
                await this.openBrowser(url.href);
                if (signal.aborted) throw new Error("OAUTH_CANCELLED");
                const result = await outcome;
                if ("error" in result) throw result.error;
                const tokens = await oidc.authorizationCodeGrant(
                    config,
                    result.url,
                    {
                        pkceCodeVerifier: verifier,
                        expectedState: state,
                        expectedNonce: nonce,
                        idTokenExpected: true,
                        maxAge: 0,
                    },
                    { redirect_uri: redirect, resource: requirePresent(this.publicConfig).audience },
                );
                issuedRefresh = tokens.refresh_token;
                if (signal.aborted) throw new Error("OAUTH_CANCELLED");
                const subject = tokens.claims()?.sub;
                if (!subject) throw new Error("OAUTH_IDENTITY_INVALID");
                await this.accept(tokens, subject);
                if (signal.aborted) throw new Error("OAUTH_CANCELLED");
            } catch (error) {
                this.access = undefined;
                try {
                    if (issuedRefresh && config)
                        await oidc.tokenRevocation(config, issuedRefresh, { token_type_hint: "refresh_token" });
                } catch {
                    console.error("OAuth authorization cleanup could not confirm upstream revocation");
                }
                try {
                    await this.store.clear();
                } catch {
                    throw new Error("OAUTH_CREDENTIAL_CLEAR_FAILED");
                }
                throw error instanceof Error &&
                    !(error instanceof OAuthTransportUnavailable) &&
                    /^OAUTH_[A-Z_]+$/.test(error.message)
                    ? error
                    : new Error("OAUTH_AUTHORIZATION_FAILED");
            } finally {
                if (aborted) signal.removeEventListener("abort", aborted);
                if (server) {
                    server.closeAllConnections();
                    await new Promise<void>((resolve) => requirePresent(server).close(() => resolve()));
                }
                if (this.pending === controller) this.pending = undefined;
            }
        });
    }

    accessToken(): Promise<string> {
        return this.serial(async () => {
            if (this.access && this.access.expires > Date.now() + 30000) return this.access.value;
            try {
                const config = await this.configure();
                const saved = await this.store.read();
                if (!saved || saved.binding !== this.binding()) throw new Error("OAUTH_SIGN_IN_REQUIRED");
                const tokens = await oidc.refreshTokenGrant(config, saved.refreshToken, {
                    resource: requirePresent(this.publicConfig).audience,
                });
                if (tokens.claims()?.sub && requirePresent(tokens.claims()).sub !== saved.subject)
                    throw new Error("OAUTH_IDENTITY_CHANGED");
                await this.accept(tokens, saved.subject, saved.refreshToken);
                return requirePresent(this.access).value;
            } catch (error) {
                this.access = undefined;
                if (error instanceof OAuthTransportUnavailable) throw error;
                await this.store.clear();
                throw new Error("OAUTH_SIGN_IN_REQUIRED");
            }
        });
    }

    logout(): Promise<void> {
        this.cancel();
        return this.serial(async () => {
            try {
                const saved = await this.store.read();
                if (saved)
                    await oidc.tokenRevocation(await this.configure(), saved.refreshToken, {
                        token_type_hint: "refresh_token",
                    });
            } catch {
                throw new Error("OAUTH_REVOCATION_UNCONFIRMED");
            } finally {
                this.access = undefined;
                await this.store.clear();
            }
        });
    }

    cancel(): void {
        this.pending?.abort();
    }
}
