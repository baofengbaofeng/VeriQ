// The distribution ships TypeScript workspace sources and no development loader.
// Resolve relative .js imports only in the runner SDK and contract source trees.
import { locations } from "./positions.mjs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { readFileSync } from "node:fs";
const roots = [new URL("./", import.meta.url).href, new URL("./", import.meta.resolve("@veriq/contracts")).href];
const owned = (url) => roots.some((root) => url?.startsWith(root));
registerHooks({
    resolve(specifier, context, next) {
        if (owned(context.parentURL) && specifier.startsWith(".") && specifier.endsWith(".js")) {
            const url = new URL(specifier.slice(0, -3) + ".ts", context.parentURL).href;
            if (owned(url)) return { url, shortCircuit: true };
        }
        return next(specifier, context);
    },
    load(url, context, next) {
        if (owned(url) && url.endsWith(".ts"))
            return {
                shortCircuit: true,
                format: "module",
                source: stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), {
                    mode: "transform",
                }),
            };
        return next(url, context);
    },
});
const { stepFiles } = await import("./step-files.ts");
const { executeCase } = await import("./register-case.ts");
const { createHttpLifecycle } = await import("./fixtures/client.ts");
const { validateSchema, assetSourceBytes } = await import("@veriq/contracts");
const { createHash } = await import("node:crypto");

// The only caller is the managed path in the isolated worker. No source from
// the job is dynamically imported and only pinned references are resolved.
export async function run(page, artifact, message, readHttpDataset, capture) {
    const { source, plan } = artifact;
    const { execution, identity } = message.context;
    if (
        validateSchema("AssetSnapshotV1", source).length ||
        createHash("sha256").update(assetSourceBytes(source)).digest("hex") !== source.sourceHash ||
        plan.caseVersionId !== source.validationTarget?.versionId ||
        !identity ||
        typeof identity !== "string"
    )
        throw Error("INVALID_MANAGED_CASE");
    const lifecycle = createHttpLifecycle();
    const result = await executeCase(plan, source, {
        page,
        execution,
        datasetProtected: true,
        capture,
        readHttpDataset,
        ...(message.context.stepFiles ? { files: stepFiles(message.context.stepFiles, readHttpDataset) } : {}),
        finalizeExecution: (context) => context.close(),
        lifecycle: {
            ...lifecycle,
            async authenticate(context) {
                const auth = await lifecycle.authenticate(context);
                if (auth.identityId !== identity) throw Error("UNEXPECTED_BUSINESS_IDENTITY");
                return auth;
            },
        },
        credentials: {
            async resolve(reference, signal) {
                signal.throwIfAborted();
                const roles = [
                    execution.environment.roles.find((r) => r.roleKey === execution.roleKey),
                    execution.environment.fixtureIdentity,
                ];
                const index = roles.findIndex(
                    (role) => role?.secretVersionId === reference.versionId && role.secretRef === reference.secretRef,
                );
                if (reference.workspaceId !== source.workspaceId || index < 0 || !message.secret?.[index])
                    throw Error("UNBOUND_CREDENTIAL");
                return message.secret[index];
            },
        },
    });
    // Project by ordinal. Neither assertion values, user-supplied names nor
    // raw errors are safe to include in general report events.
    const summary = {
        businessOutcome: result.businessOutcome,
        retrySafety: result.retrySafety ?? "UNKNOWN",
        cleanupStatus: result.cleanupStatus,
        truncated: result.steps.length > 1024,
        steps: [],
    };
    let remaining = 4096;
    for (const step of result.steps.slice(0, 1024)) {
        const assertions = step.assertions.slice(0, remaining).map((item) => item.status);
        if (assertions.length !== step.assertions.length) summary.truncated = true;
        remaining -= assertions.length;
        summary.steps.push({
            status: step.status,
            durationMs: Math.min(4294967295, Math.max(0, Math.round(step.durationMs))),
            assertions,
        });
    }
    if (message.locationVersion === 1) {
        const positions = locations(plan, result.steps, summary.truncated);
        if (positions) summary.locations = positions;
    }
    const outcome = result.outcome === "PASSED" || result.outcome === "FAILED" ? result.outcome : "ERROR";
    return { outcome, summary, result };
}
