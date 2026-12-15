// The distribution ships TypeScript workspace sources and no development loader.
// Resolve relative .js imports only in the runner SDK and contract source trees.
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
                source: stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), { mode: "transform" }),
            };
        return next(url, context);
    },
});
const { executeCase } = await import("./register-case.ts");
const { createHttpLifecycle } = await import("./fixtures/client.ts");
const { validateSchema, assetSourceBytes } = await import("@veriq/contracts");
const { createHash } = await import("node:crypto");

// The only caller is the managed path in the isolated worker. No source from
// the job is dynamically imported and only pinned references are resolved.
export async function run(page, artifact, message) {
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
                const role = execution.environment.roles.find((r) => r.roleKey === execution.roleKey);
                if (
                    reference.workspaceId !== source.workspaceId ||
                    role?.secretVersionId !== reference.versionId ||
                    role.secretRef !== reference.secretRef ||
                    !message.secret
                )
                    throw Error("UNBOUND_CREDENTIAL");
                return message.secret;
            },
        },
    });
    return result.outcome === "PASSED" || result.outcome === "FAILED" ? result.outcome : "ERROR";
}
