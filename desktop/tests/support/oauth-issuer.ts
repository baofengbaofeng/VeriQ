import { requirePresent } from "@veriq/contracts/required";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { NativeOAuth, type OAuthStore } from "../../src/main/auth/oauth.ts";

/**
 * The loopback authorization service actually receives PKCE exchange, issues RSA ID tokens and rotates refresh
 * tokens, and the test replaces only the system browser launch and protection store.
 */
export async function startOAuthIssuer(
    mode: "normal" | "state" | "nonce" = "normal",
    control?: (request: IncomingMessage, response: ServerResponse, path: URL) => Promise<boolean>,
) {
    const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
    let origin = "";
    let saved: Awaited<ReturnType<OAuthStore["read"]>>;
    let refreshes = 0,
        revoked = 0;
    const grants = new Map<string, URLSearchParams>();
    const server = createServer(async (req, res) => {
        const url = new URL(requirePresent(req.url), origin);
        res.setHeader("Content-Type", "application/json");
        if (await control?.(req, res, url)) return;
        if (url.pathname === "/api/v1/auth/session" || url.pathname === "/api/v1/account") {
            assert.equal(req.headers.authorization, "Bearer access-refreshed");
            assert.equal(req.headers.cookie, undefined);
            res.end(
                JSON.stringify({
                    data:
                        url.pathname === "/api/v1/account"
                            ? {
                                  id: "11111111-1111-4111-8111-111111111111",
                                  email: "employee@example.com",
                                  displayName: "Employee",
                                  disabled: false,
                                  systemAdmin: true,
                                  createdAt: "2026-01-01T00:00:00Z",
                              }
                            : {
                                  user: {
                                      id: "11111111-1111-4111-8111-111111111111",
                                      email: "employee@example.com",
                                      displayName: "Employee",
                                      disabled: false,
                                  },
                                  expiresAt: new Date(Date.now() + 3600000).toISOString(),
                                  csrfToken: "not-applicable",
                              },
                }),
            );
            return;
        }
        if (url.pathname === "/api/v1/workspaces") {
            assert.equal(req.headers.authorization, "Bearer access-refreshed");
            res.end(JSON.stringify({ data: { items: [], nextCursor: null } }));
            return;
        }
        if (url.pathname === "/api/v1/auth/logout") {
            res.end(JSON.stringify({ data: {} }));
            return;
        }
        if (url.pathname === "/api/v1/auth/oauth/config") {
            res.end(
                JSON.stringify({
                    data: {
                        issuer: origin,
                        clientId: "desktop",
                        audience: "veriq-api",
                        scope: "openid offline_access veriq:employee",
                    },
                }),
            );
            return;
        }
        if (url.pathname === "/.well-known/openid-configuration") {
            res.end(
                JSON.stringify({
                    issuer: origin,
                    authorization_endpoint: origin + "/authorize",
                    token_endpoint: origin + "/token",
                    revocation_endpoint: origin + "/revoke",
                    jwks_uri: origin + "/keys",
                    response_types_supported: ["code"],
                    subject_types_supported: ["public"],
                    id_token_signing_alg_values_supported: ["RS256"],
                    code_challenge_methods_supported: ["S256"],
                    token_endpoint_auth_methods_supported: ["none"],
                }),
            );
            return;
        }
        if (url.pathname === "/keys") {
            res.end(
                JSON.stringify({ keys: [{ ...keys.publicKey.export({ format: "jwk" }), kid: "one", alg: "RS256" }] }),
            );
            return;
        }
        if (url.pathname === "/authorize") {
            assert.equal(url.searchParams.get("code_challenge_method"), "S256");
            assert.equal(url.searchParams.get("response_type"), "code");
            const code = randomUUID();
            grants.set(code, url.searchParams);
            const callback = new URL(requirePresent(url.searchParams.get("redirect_uri")));
            callback.searchParams.set("code", code);
            callback.searchParams.set(
                "state",
                requirePresent(url.searchParams.get("state")) + (mode === "state" ? "wrong" : ""),
            );
            res.writeHead(302, { Location: callback.href }).end();
            return;
        }
        const parts: Buffer[] = [];
        for await (const part of req) parts.push(part);
        const form = new URLSearchParams(Buffer.concat(parts).toString());
        if (url.pathname === "/revoke") {
            revoked++;
            res.end();
            return;
        }
        if (url.pathname !== "/token") {
            res.writeHead(404).end();
            return;
        }
        let nonce: string | undefined;
        const refresh = form.get("grant_type") === "refresh_token";
        if (refresh) {
            refreshes++;
            assert.equal(form.get("refresh_token"), "refresh-first");
        } else {
            const request = grants.get(requirePresent(form.get("code")));
            assert.ok(request);
            assert.equal(
                createHash("sha256")
                    .update(requirePresent(form.get("code_verifier")))
                    .digest("base64url"),
                request.get("code_challenge"),
            );
            assert.equal(form.get("redirect_uri"), request.get("redirect_uri"));
            nonce = mode === "nonce" ? "wrong-nonce" : requirePresent(request.get("nonce"));
        }
        const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "one" })).toString("base64url");
        const payload = Buffer.from(
            JSON.stringify({
                iss: origin,
                aud: "desktop",
                sub: "employee",
                iat: Math.floor(Date.now() / 1000),
                exp: Math.floor(Date.now() / 1000) + 300,
                auth_time: Math.floor(Date.now() / 1000),
                ...(nonce ? { nonce } : {}),
            }),
        ).toString("base64url");
        const input = header + "." + payload;
        const idToken = input + "." + sign("RSA-SHA256", Buffer.from(input), keys.privateKey).toString("base64url");
        res.end(
            JSON.stringify({
                access_token: refresh ? "access-refreshed" : "access-first",
                token_type: "Bearer",
                expires_in: refresh ? 300 : 1,
                refresh_token: refresh ? "refresh-rotated" : "refresh-first",
                id_token: idToken,
            }),
        );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    origin = `http://127.0.0.1:${address.port}`;
    const store: OAuthStore = {
        read: async () => saved,
        write: async (value) => {
            saved = value;
        },
        clear: async () => {
            saved = undefined;
        },
    };
    const oauth = new NativeOAuth(origin, fetch, store, async (url) => {
        await fetch(url);
    });
    return {
        origin,
        oauth,
        store,
        counters: () => ({ refreshes, revoked }),
        close: async () => {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
    };
}
