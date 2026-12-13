import { requirePresent } from "@veriq/contracts/required";
import { RuntimePayloadError, type Arch } from "./runtime-payload-inputs.ts";
import https from "node:https";
import { createHash } from "node:crypto";
import type { ClientRequest, IncomingMessage } from "node:http";
import { InputReader, freeze, fail } from "./runtime-payload-tree.ts";
import { ArchiveTransaction } from "./runtime-payload-transaction.ts";
import type { StageOptions } from "./runtime-payload-archive.ts";
import {
    OFFICIAL_ASSETS,
    assetArch,
    assetOptions,
    assetUrls,
    parseSourceObservation,
    bindAssetSources,
    checkNodeChecksum,
    writeAssetJson,
    assetFailure,
    type SourceObservation,
    type FetchFact,
    type Hop,
    type FetchEvidence,
    type AssetsObservationInput,
    type AssetsAcquisitionResult,
} from "./runtime-assets-observation.ts";

/**
 * Raw response headers are collected by case-insensitive name with duplicate facts preserved, and
 * only a single unambiguous value may enter fixed-field decisions. The library's merged lenient
 * headers object is not accepted, and other response headers, error pages, credentials, or
 * uncontrolled remote messages are never written to logs.
 */
function header(raw: readonly string[], name: string): string | null {
    if (raw.length % 2) fail("PAYLOAD_IO");
    const values: string[] = [];
    for (let i = 0; i < raw.length; i += 2)
        if (requirePresent(raw[i]).toLowerCase() === name) values.push(requirePresent(raw[i + 1]));
    if (values.length > 1) fail("PAYLOAD_IO");
    return values[0] ?? null;
}
/**
 * The declared length must be a single decimal safe integer without sign, space, or comma, and the
 * body's actual length is still accumulated separately. Nullable mode is only for a redirect with
 * no-body fact; a real two-hundred response always requires an explicit Content-Length matching the
 * frozen exact length.
 */
function length(raw: readonly string[], required: boolean): number | null {
    const value = header(raw, "content-length");
    if (value === null && !required) return null;
    if (value === null || !/^(0|[1-9][0-9]*)$/.test(value)) fail("PAYLOAD_IO");
    const number = Number(value);
    if (!Number.isSafeInteger(number)) fail("PAYLOAD_IO");
    return number;
}
/**
 * Each final production response passes through this actual stream consumer's check of status, raw
 * headers, exact length, and real digest, then enters the transaction in sixty-four KiB blocks. A
 * null digest only means Chrome has no independent expected digest, and tests may exercise the same
 * path with a real miniature body without changing official constants.
 */
export async function* validatedAssetBody(
    response: {
        statusCode: number;
        rawHeaders: readonly string[];
        body: AsyncIterable<Uint8Array>;
    },
    expected: Readonly<{ sizeBytes: number; sha256: string | null; maximumBytes: number }>,
    signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
    const { sizeBytes, sha256, maximumBytes } = expected;
    if (![sizeBytes, maximumBytes].every((n) => Number.isSafeInteger(n) && n >= 0) || sizeBytes > maximumBytes)
        fail("PAYLOAD_LIMIT");
    if (sha256 !== null && !/^[a-f0-9]{64}$/.test(sha256)) fail("PAYLOAD_INPUT_INVALID");
    const check = () => {
        if (signal?.aborted) fail("PAYLOAD_CANCELLED");
    };
    check();
    if (
        response.statusCode !== 200 ||
        ![null, "identity"].includes(header(response.rawHeaders, "content-encoding")) ||
        header(response.rawHeaders, "transfer-encoding") !== null
    )
        fail("PAYLOAD_IO");
    if (length(response.rawHeaders, true) !== sizeBytes) fail("PAYLOAD_ARCHIVE_HASH");
    const digest = createHash("sha256");
    let actual = 0;
    for await (const data of response.body) {
        check();
        if (!(data instanceof Uint8Array)) fail("PAYLOAD_IO");
        actual += data.byteLength;
        if (actual > sizeBytes || actual > maximumBytes) fail("PAYLOAD_LIMIT");
        for (let offset = 0; offset < data.byteLength; offset += 65536) {
            check();
            const chunk = data.subarray(offset, offset + 65536);
            digest.update(chunk);
            yield chunk;
        }
    }
    check();
    if (actual !== sizeBytes || (sha256 !== null && digest.digest("hex") !== sha256)) fail("PAYLOAD_ARCHIVE_HASH");
}
/**
 * Environment proxies and extra CAs would change the frozen HTTPS fetch context of this piece, so
 * any explicit appearance is rejected rather than guessing whether its value is safe. CI clears the
 * same list before starting the real CLI, and the default system CA remains a host trust fact, not
 * publisher proof certified by this tool.
 */
export function assertAssetTransportEnvironment(): void {
    for (const key of [
        "NODE_TLS_REJECT_UNAUTHORIZED",
        "NODE_EXTRA_CA_CERTS",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
        "NODE_USE_ENV_PROXY",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    ])
        if (Object.hasOwn(process.env, key)) fail("PAYLOAD_INPUT_INVALID");
}
/**
 * Each request has its own headers deadline and response no-progress deadline, and the close fact is
 * registered immediately after creation so close is never lost. Redirects and error pages are never
 * drained and recorded; after the owner is destroyed it must wait for close confirmation, otherwise
 * the marker transaction is retained and a directory possibly still being written is not
 * recursively deleted.
 */
async function request(
    tx: ArchiveTransaction,
    url: string,
    consume: (response: IncomingMessage) => Promise<FetchFact | string>,
    signal: AbortSignal,
): Promise<FetchFact | string> {
    let req: ClientRequest | undefined,
        response: IncomingMessage | undefined,
        reqClosed: Promise<void> | undefined,
        resClosed: Promise<void> | undefined;
    let primary: unknown, timer: ReturnType<typeof setTimeout> | undefined;
    const abort = () => {
        req?.destroy(new RuntimePayloadError(tx.signal?.aborted ? "PAYLOAD_CANCELLED" : "PAYLOAD_IO"));
        response?.destroy();
    };
    try {
        const received = new Promise<IncomingMessage>((resolve, reject) => {
            req = https.request(
                url,
                {
                    method: "GET",
                    headers: { "Accept-Encoding": "identity" },
                    maxHeaderSize: 16384,
                    agent: false,
                },
                (value) => {
                    response = value;
                    resClosed = new Promise((resolve) => value.once("close", resolve));
                    value.on("error", () => {});
                    clearTimeout(timer);
                    value.setTimeout(30000, abort);
                    resolve(value);
                },
            );
            reqClosed = new Promise((resolve) => requirePresent(req).once("close", resolve));
            req.once("error", reject);
            timer = setTimeout(() => {
                abort();
                reject(new RuntimePayloadError("PAYLOAD_IO"));
            }, 30000);
            req.end();
        });
        signal.addEventListener("abort", abort, { once: true });
        tx.check();
        if (signal.aborted) {
            abort();
            tx.fail("PAYLOAD_IO");
        }
        const res = await received;
        tx.check();
        return await consume(res);
    } catch (error) {
        primary = error;
        if (tx.signal?.aborted) tx.fail("PAYLOAD_CANCELLED");
        if (error instanceof RuntimePayloadError) throw error;
        return tx.fail("PAYLOAD_IO");
    } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        req?.destroy();
        response?.destroy();
        let closeTimer: ReturnType<typeof setTimeout> | undefined;
        const confirmed = await Promise.race([
            Promise.all([reqClosed, resClosed]).then(() => true),
            new Promise<false>((resolve) => {
                closeTimer = setTimeout(() => resolve(false), 5000);
            }),
        ]);
        clearTimeout(closeTimer);
        if (!confirmed) {
            tx.noteCloseFailure();
            if (!primary) tx.fail("PAYLOAD_IO", "INCOMPLETE");
        }
    }
}
/**
 * The fixed download stage consumes a single response stream in order; Node and checksum completely
 * reject redirects, while Chrome allows at most one and only to the exact Google same-architecture
 * target. The final body Ref is returned only after a real complete write, and a partial body never
 * enters success-acquisition evidence or forges a result.
 */
async function fetchAsset(
    tx: ArchiveTransaction,
    requestedUrl: string,
    destination: string,
    expected: Readonly<{ sizeBytes: number; sha256: string | null; maximumBytes: number }>,
    redirect: string | null,
    totalSignal: AbortSignal,
): Promise<FetchFact> {
    const hops: Hop[] = [];
    let current = requestedUrl;
    let step = "CHECKSUM";
    if (destination === "archives/node.tar.gz") step = "NODE";
    if (destination === "archives/chrome.zip") step = "CHROME";
    const progress = { step, bytes: 0 };
    acquisitionProgress.set(tx, progress);
    const controller = new AbortController(),
        signal = AbortSignal.any([controller.signal, totalSignal, ...(tx.signal ? [tx.signal] : [])]);
    const deadline = setTimeout(() => controller.abort(), 600000);
    const cancel = () => controller.abort();
    tx.signal?.addEventListener("abort", cancel, { once: true });
    try {
        for (let index = 0; index < 2; index++) {
            tx.check();
            if (signal.aborted) tx.fail("PAYLOAD_IO");
            const result = await request(
                tx,
                current,
                async (response) => {
                    const status = response.statusCode ?? 0;
                    if ([301, 302, 303, 307, 308].includes(status)) {
                        const location = header(response.rawHeaders, "location");
                        if (!redirect || index !== 0 || location !== redirect) tx.fail("PAYLOAD_IO");
                        hops.push({
                            url: current,
                            status: status as Hop["status"],
                            location,
                            contentLength: length(response.rawHeaders, false),
                        });
                        return location;
                    }
                    if (status !== 200) tx.fail("PAYLOAD_IO");
                    const body = await tx.write(
                        destination,
                        validatedAssetBody(
                            {
                                statusCode: status,
                                rawHeaders: response.rawHeaders,
                                body: countedBody(response, progress),
                            },
                            expected,
                            signal,
                        ),
                    );
                    hops.push({
                        url: current,
                        status: 200,
                        location: null,
                        contentLength: body.sizeBytes,
                    });
                    return freeze({ requestedUrl, hops, body });
                },
                signal,
            );
            if (typeof result !== "string") return result;
            current = result;
        }
        return tx.fail("PAYLOAD_IO");
    } catch (error) {
        if (signal.aborted && !tx.signal?.aborted) return tx.fail("PAYLOAD_IO");
        throw error;
    } finally {
        clearTimeout(deadline);
        tx.signal?.removeEventListener("abort", cancel);
    }
}
const acquisitionProgress = new WeakMap<ArchiveTransaction, { step: string; bytes: number }>();
const acquisitionFailures = new WeakMap<object, Readonly<{ step: string; bytes: number }>>();
/**
 * The failure counter records only body-chunk bytes actually received during the current fixed
 * stage and stores no remote body, response headers, or request credentials. This internal
 * generator sits between the real response and the verifier, so a final chunk exceeding the
 * declared size also counts as a failure fact and is never mistaken for accepted or written bytes.
 */
async function* countedBody(response: AsyncIterable<Uint8Array>, progress: { bytes: number }) {
    for await (const chunk of response) {
        progress.bytes += chunk.byteLength;
        yield chunk;
    }
}
/**
 * The CLI can read only the bounded download failure count bound to this run's real exception; the
 * map has no public writer or caller callback, so transport and trust policy cannot be replaced.
 * The returned content contains only the fixed stage and actually received bytes and does not change
 * the frozen DTO or first-error semantics of the unified RuntimePayloadError.
 */
export function assetAcquisitionFailure(error: unknown): Readonly<{ step: string; bytes: number }> | null {
    return error && typeof error === "object" ? (acquisitionFailures.get(error) ?? null) : null;
}
/**
 * The single top-level acquisition entry fixes architecture, source, and options synchronously, then
 * verifies real source evidence and the twenty host source items before any request may be
 * created. Official descriptors, URLs, and limits have no overridable parameters, and output
 * contains only six required files plus a default empty transaction directory, generating no
 * Runtime or approved layout.
 */
export async function acquireMacRuntimeAssets(
    arch: Arch,
    source: SourceObservation,
    options: StageOptions,
): Promise<AssetsAcquisitionResult> {
    const target = assetArch(arch),
        binding = parseSourceObservation(source),
        o = assetOptions(options);
    const tx = new ArchiveTransaction(o.inputRoot, o.outputParent, o.candidateName, o.signal);
    tx.phase = "INPUTS";
    const reader = new InputReader(o.inputRoot, o.signal, []),
        controller = new AbortController();
    const cancel = () => controller.abort();
    o.signal?.addEventListener("abort", cancel, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        await reader.initialize();
        const host = await bindAssetSources(reader, binding, target);
        await reader.finish();
        await tx.initialize();
        await tx.observeRefs([binding.evidence]);
        await reader.finish();
        await tx.plan(
            binding.evidence.sizeBytes +
                OFFICIAL_ASSETS.checksum.sizeBytes +
                OFFICIAL_ASSETS[target].nodeBytes +
                OFFICIAL_ASSETS[target].chromeBytes +
                65536,
            6,
        );
        await tx.snapshot(binding.evidence, "evidence/source.json");
        await host.finish();
        await tx.finishSources();
        tx.phase = "INTAKE";
        timer = setTimeout(() => controller.abort(), 900000);
        const urls = assetUrls(target),
            pin = OFFICIAL_ASSETS[target];
        const checksum = await fetchAsset(
            tx,
            OFFICIAL_ASSETS.checksum.url,
            "evidence/SHASUMS256.txt",
            {
                sizeBytes: OFFICIAL_ASSETS.checksum.sizeBytes,
                sha256: OFFICIAL_ASSETS.checksum.sha256,
                maximumBytes: 65536,
            },
            null,
            controller.signal,
        );
        const checksumReader = new InputReader(tx.scratch, o.signal, []);
        await checksumReader.initialize();
        checkNodeChecksum(await checksumReader.input(checksum.body.path));
        await checksumReader.finish();
        const node = await fetchAsset(
            tx,
            urls.node,
            "archives/node.tar.gz",
            { sizeBytes: pin.nodeBytes, sha256: pin.nodeSha, maximumBytes: 64 * 1024 ** 2 },
            null,
            controller.signal,
        );
        const chrome = await fetchAsset(
            tx,
            urls.chrome,
            "archives/chrome.zip",
            { sizeBytes: pin.chromeBytes, sha256: null, maximumBytes: 256 * 1024 ** 2 },
            urls.chromeRedirect,
            controller.signal,
        );
        const evidence: FetchEvidence = {
            schemaVersion: 1,
            kind: "OFFICIAL_ASSET_FETCH_EVIDENCE",
            arch: target,
            sourceStatus: "UNREVIEWED_SOURCE",
            nodeChecksumText: checksum,
            node,
            chrome,
            nodeCheck: "MATCHED_PINNED_HTTPS_TEXT",
            chromeCheck: "BODY_HASH_OBSERVED_ONLY",
            publisherSignature: "NOT_VERIFIED",
        };
        const fetchEvidence = await writeAssetJson(tx, "evidence/fetch.json", evidence);
        const input: AssetsObservationInput = {
            schemaVersion: 1,
            kind: "MAC_RUNTIME_ASSETS_OBSERVATION_INPUT",
            arch: target,
            nodeVersion: "24.22.1",
            chromeVersion: "158.0.8127.18",
            playwrightVersion: "1.65.0",
            revision: "1254",
            source: binding,
            node: node.body,
            chrome: chrome.body,
            fetchEvidence,
        };
        const ref = await writeAssetJson(tx, "assets-input.json", input);
        await reader.finish();
        await host.finish();
        await tx.finishSources();
        await tx.audit();
        tx.phase = "PUBLISH";
        const cleanup = await tx.publish();
        return freeze({
            kind: "MAC_RUNTIME_ASSETS_ACQUISITION_RESULT",
            directory: tx.directory,
            input: ref,
            status: "UNREVIEWED_SOURCE",
            committed: true,
            cleanup,
        });
    } catch (error) {
        try {
            return await assetFailure(tx, error);
        } catch (failure) {
            if (failure && typeof failure === "object")
                acquisitionFailures.set(
                    failure,
                    Object.freeze({
                        ...(acquisitionProgress.get(tx) ?? { step: "SOURCE", bytes: 0 }),
                    }),
                );
            throw failure;
        }
    } finally {
        clearTimeout(timer);
        o.signal?.removeEventListener("abort", cancel);
    }
}
