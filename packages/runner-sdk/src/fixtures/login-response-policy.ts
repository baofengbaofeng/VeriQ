/**
 * Binds the native outbound policy to the actually received top-level document on known Chromium, filling the
 * connection channels not covered by request-phase interception.
 * Reads a bounded amount of browser-decoded content, preserving upstream status, Cookies, and independent CSP response
 * headers.
 */
import type { CDPSession } from "@playwright/test";

interface ResponseHeader {
    name: string;
    value: string;
}

/**
 * Response-phase events are used only to rebuild the same TLS-passed main document; redirects continue to be handled
 * by the existing hop-by-hop request-phase check.
 */
export interface LoginDocumentResponse {
    requestId: string;
    responseStatusCode?: number;
    responseStatusText?: string;
    responseErrorReason?: string;
    responseHeaders?: ResponseHeader[];
}

const maxDocumentBytes = 4 * 1024 * 1024;
const chunkBytes = 64 * 1024;
const staleBodyHeaders = new Set(["content-length", "transfer-encoding"]);
const nativeHeader = "connection-allowlist";

/**
 * Retains only URLPatterns exactly matching frozen business origins; origin values are not allowed to construct
 * wildcard patterns or header structures.
 */
export function hasExactPolicyOrigin(origin: string): boolean {
    return /^https?:\/\/(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::[0-9]+)?$/u.test(origin);
}

/**
 * Sequentially consumes the constrained CDP stream, checking capacity before accumulating decoded content. Once the
 * stream is open, the caller continues fulfillment or cancels the original request.
 */
async function readDocument(session: CDPSession, requestId: string, stopped: () => boolean): Promise<Buffer> {
    const { stream } = (await session.send("Fetch.takeResponseBodyAsStream", { requestId })) as { stream: string };
    const chunks: Buffer[] = [];
    let total = 0;
    try {
        for (;;) {
            if (stopped()) throw new Error("SSO_ORIGIN_NOT_ALLOWED");
            const chunk = (await session.send("IO.read", { handle: stream, size: chunkBytes })) as {
                data: string;
                base64Encoded?: boolean;
                eof: boolean;
            };
            const bytes = Buffer.from(chunk.data, chunk.base64Encoded ? "base64" : "utf8");
            total += bytes.length;
            if (total > maxDocumentBytes || (!bytes.length && !chunk.eof)) throw new Error("SSO_ORIGIN_NOT_ALLOWED");
            chunks.push(bytes);
            if (chunk.eof) return Buffer.concat(chunks, total);
        }
    } finally {
        await session.send("IO.close", { handle: stream });
    }
}

/**
 * The synthesized document response explicitly carries the original body; changing only headers or omitting the body
 * cannot reliably trigger the native connection restriction of this browser version.
 */
export async function applyLoginDocumentPolicy(
    session: CDPSession,
    response: LoginDocumentResponse,
    allowedOrigins: ReadonlySet<string>,
    idpDocument: boolean,
    stopped: () => boolean,
    submitUrl?: string,
    navigationOrigin?: string,
): Promise<void> {
    const { requestId, responseStatusCode: status } = response;
    if (!status || status === 304 || response.responseErrorReason) throw new Error("SSO_ORIGIN_NOT_ALLOWED");
    if ((status >= 300 && status < 400) || status === 204 || status === 205) {
        await session.send("Fetch.continueResponse", { requestId });
        return;
    }
    const originalHeaders = response.responseHeaders;
    if (status < 200 || !originalHeaders) throw new Error("SSO_ORIGIN_NOT_ALLOWED");
    const sites = (idpDocument ? (navigationOrigin ? [navigationOrigin] : []) : [...allowedOrigins]).map((origin) =>
        JSON.stringify(origin),
    );
    const policy = `(${["response-origin", ...sites].join(" ")}); redirects=allow; webrtc=block`;
    const existing = originalHeaders.filter(({ name }) => name.toLowerCase() === nativeHeader);
    if (existing.length > 1 || (existing.length === 1 && existing[0]?.value.trim() !== policy))
        throw new Error("SSO_ORIGIN_NOT_ALLOWED");
    const encoding = originalHeaders.filter(({ name }) => name.toLowerCase() === "content-encoding");
    const coding = encoding[0]?.value.trim().toLowerCase();
    // On the locked version, only gzip and Brotli actually return decompressed content; unverified encodings must not
    // be assumed decoded.
    if (encoding.length > 1 || (coding !== undefined && !["identity", "gzip", "br"].includes(coding)))
        throw new Error("SSO_ORIGIN_NOT_ALLOWED");

    const body = await readDocument(session, requestId, stopped);
    if (stopped()) throw new Error("SSO_ORIGIN_NOT_ALLOWED");
    const headers = originalHeaders.filter(({ name }) => {
        const lower = name.toLowerCase();
        return !staleBodyHeaders.has(lower) && !(lower === "content-encoding" && coding !== "identity");
    });
    if (!existing.length) headers.push({ name: "Connection-Allowlist", value: policy });
    const sandbox = "worker-src 'none'; child-src 'none'; frame-src 'none'";
    // Restrict script connections to one literal URL. Chromium also checks the request before transmission.
    if (submitUrl && !/^https:\/\/[^\s;,'"]+$/u.test(submitUrl)) throw new Error("SSO_FLOW_INVALID");
    const connect = submitUrl ?? "'none'";
    headers.push(
        { name: "Content-Security-Policy", value: idpDocument ? sandbox + "; connect-src " + connect : sandbox },
        { name: "Content-Length", value: String(body.length) },
    );
    await session.send("Fetch.fulfillRequest", {
        requestId,
        responseCode: status,
        ...(response.responseStatusText === undefined ? {} : { responsePhrase: response.responseStatusText }),
        responseHeaders: headers,
        body: body.toString("base64"),
    });
}
