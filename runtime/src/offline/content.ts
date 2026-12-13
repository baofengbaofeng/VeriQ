/**
 * This file performs cross-member source checks after signature and hash verification, verifying snapshot, manifest,
 * and asset reference consistency before installation (content/BUNDLE_DEPENDENCY_MISSING).
 */

/**
 * After the offline bundle passes signature and member hash verification, installation still cross-checks the
 * dependency closure formed by the manifest, resource versions, and snapshot references.
 */
import { requirePresent } from "@veriq/contracts/required";
import { createHash } from "node:crypto";
import { analyze, verifyFiles, verifyDistribution } from "@veriq/compiler";
import {
    canonicalBytes,
    assetSourceBytes,
    validateSchema,
    type AssetSnapshotV1,
    type AssetVersionV1,
    type BundleManifestV1,
    type CompiledAssetBundle,
    type BundleResourcesV1,
    type ResourceDocumentV1,
    type ApprovedEngineInventoryV1,
} from "@veriq/contracts";
const hash = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const equal = (a: unknown, b: unknown) => Buffer.from(canonicalBytes(a)).equals(Buffer.from(canonicalBytes(b)));

function catalogKind<T>(kind: T): Exclude<T, "ASSERTION_TEMPLATE"> | "ASSERTION" {
    return (kind === "ASSERTION_TEMPLATE" ? "ASSERTION" : kind) as Exclude<T, "ASSERTION_TEMPLATE"> | "ASSERTION";
}

/**
 * Project authenticated v1 asset bytes into the current catalog vocabulary.
 */
export function catalogAssetDocument(asset: AssetVersionV1) {
    const content = { kind: catalogKind(asset.kind), document: asset.document } as ResourceDocumentV1;
    return { content, sha256: hash(canonicalBytes(content)) };
}

function catalogBundleResources(value: unknown): BundleResourcesV1 {
    // Only the two resource discriminator fields are projected. The signed members and their original digests
    // are checked independently against the frozen asset before returning catalog data.
    if (
        value &&
        typeof value === "object" &&
        "resources" in value &&
        "versions" in value &&
        Array.isArray(value.resources) &&
        Array.isArray(value.versions)
    ) {
        value = {
            ...value,
            resources: value.resources.map((row: unknown) =>
                row && typeof row === "object" && "kind" in row ? { ...row, kind: catalogKind(row.kind) } : row,
            ),
            versions: value.versions.map((row: unknown) =>
                row &&
                typeof row === "object" &&
                "content" in row &&
                row.content &&
                typeof row.content === "object" &&
                "kind" in row.content
                    ? { ...row, content: { ...row.content, kind: catalogKind(row.content.kind) } }
                    : row,
            ),
        };
    }
    if (validateSchema("BundleResourcesV1", value).length) throw new Error("INVALID_BUNDLE_SCHEMA");
    return value as BundleResourcesV1;
}
/**
 * Offline installation and execution both re-read the snapshot and check the complete asset set to identify suite
 * coverage that hides a new default dataset and to protect same-kind dependencies in the source snapshot.
 */
function requireLegacyDatasets(snapshot: AssetSnapshotV1): void {
    if (snapshot.assets.some((asset) => asset.kind === "DATASET" && asset.document.schemaVersion === "2.0"))
        throw new Error("OFFLINE_DATASET_VERSION_UNSUPPORTED");
}

/**
 * The public function validateContent cross-checks references among the manifest, snapshot, and member hashes and
 * rejects installation immediately on drift, preventing a bundle that passes the signature but has inconsistent content
 * from landing.
 */
export function validateContent(
    contents: Map<string, Buffer>,
    manifest: BundleManifestV1,
    snapshot: AssetSnapshotV1,
): { resources: BundleResourcesV1; dslOnly: boolean } {
    function read<T>(path: string, schema?: string): T {
        const raw = contents.get(path);
        if (!raw) throw new Error("BUNDLE_DEPENDENCY_MISSING");
        const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
        if (schema && validateSchema(schema, value).length) throw new Error("INVALID_BUNDLE_SCHEMA");
        return value as T;
    }
    requireLegacyDatasets(snapshot);
    const selection = read<{
        caseVersionIds?: string[];
        suiteVersionId?: string;
        draftValidationJobId?: string;
        environmentVersionId: string;
        validationStatus: string;
    }>("selection.json", "BundleSelectionV1");
    const dslOnly = !!selection.draftValidationJobId;
    if (
        selection.validationStatus !== manifest.validationStatus ||
        (dslOnly && manifest.validationStatus !== "UNVALIDATED_DEBUG")
    )
        throw new Error("INVALID_BUNDLE_MODE");
    const resources = catalogBundleResources(read("resources.json"));
    if (snapshot.assets.length > 1000 || requirePresent(contents.get("snapshot.json")).length > 16 * 1024 * 1024)
        throw new Error("BUNDLE_SIZE_LIMIT");
    const assets = new Map(snapshot.assets.map((a) => [a.versionId, a]));
    if (
        assets.size !== snapshot.assets.length ||
        resources.resources.some((r) => r.workspaceId !== manifest.workspaceId) ||
        resources.versions.some((v) => v.workspaceId !== manifest.workspaceId) ||
        new Set(resources.versions.map((v) => v.id)).size !== resources.versions.length ||
        new Set(resources.resources.map((r) => r.id)).size !== resources.resources.length
    )
        throw new Error("BUNDLE_SNAPSHOT_MISMATCH");
    const environment = assets.get(selection.environmentVersionId);
    if (environment?.kind !== "ENVIRONMENT") throw new Error("BUNDLE_ENVIRONMENT_MISSING");
    // Shared compilation analysis verifies Schema references and public authentication bindings; draft business and
    // type diagnostics may remain, and only binding diagnostics block the check.
    // The composite bundle also incorporates the separately selected ENVIRONMENT into the execution root and verifies
    // the dependency closure together.
    const bindings = new Set([
        "INVALID_ENTRY_CASE",
        "DUPLICATE_ENTRY_CASE",
        "INVALID_VALIDATION_TARGET",
        "DUPLICATE_VERSION",
        "UNRELATED_AUTH_ADAPTER",
        "AUTH_ADAPTER_WORKSPACE_MISMATCH",
        "AUTH_ADAPTER_HASH_MISMATCH",
        "AUTH_ADAPTER_REQUIRED",
    ]);
    const issues = analyze(snapshot).issues.filter(
        (issue) => bindings.has(issue.code) || issue.path === "/authAdapters",
    );
    if (issues.length) throw new Error("BUNDLE_BINDING_MISMATCH");
    let engine: ApprovedEngineInventoryV1["engines"][number] | undefined;
    let draft: AssetSnapshotV1 | undefined;
    if (dslOnly) {
        const metadata = read<{ frozenAt: string }>("draft/metadata.json");
        if (validateSchema("Timestamp", metadata.frozenAt).length) throw new Error("BUNDLE_PROVENANCE_MISMATCH");
        draft = read<AssetSnapshotV1>("draft/source.json", "AssetSnapshotV1");
        requireLegacyDatasets(draft);
        if (
            !draft.validationTarget ||
            !equal(draft.validationTarget, snapshot.validationTarget) ||
            hash(assetSourceBytes(draft as unknown as Record<string, unknown>)) !== draft.sourceHash ||
            draft.workspaceId !== manifest.workspaceId ||
            draft.engineVersion !== manifest.engineVersion
        )
            throw new Error("BUNDLE_PROVENANCE_MISMATCH");
        if ([...contents.keys()].some((p) => p.startsWith("compiled/"))) throw new Error("INVALID_BUNDLE_MODE");
        const requirements = read<{
            engineVersion: string;
            localCompilationRequired: boolean;
        }>("engine/requirements.json");
        if (requirements.engineVersion !== manifest.engineVersion || requirements.localCompilationRequired !== true)
            throw new Error("BUNDLE_ENGINE_MISMATCH");
    } else {
        const engines = read<ApprovedEngineInventoryV1>("engine/inventory.json", "ApprovedEngineInventoryV1").engines;
        engine = engines[0];
        if (engines.length !== 1 || requirePresent(engine).engineVersion !== manifest.engineVersion)
            throw new Error("BUNDLE_ENGINE_MISMATCH");
        for (const path of ["package.json", "package-lock.json", "dependencies.json"]) {
            const entry = requirePresent(engine).files.find((f) => f.path === path),
                raw = contents.get("engine/" + path);
            if (!entry || !raw || raw.length !== entry.sizeBytes || hash(raw) !== entry.sha256)
                throw new Error("BUNDLE_ENGINE_MISMATCH");
        }
    }
    const rootIds = dslOnly
        ? [requirePresent(requirePresent(draft).validationTarget).versionId]
        : selection.suiteVersionId
          ? [selection.suiteVersionId]
          : requirePresent(selection.caseVersionIds);
    if (
        !rootIds?.length ||
        rootIds.some(
            (id) =>
                assets.get(id)?.kind !== (selection.suiteVersionId ? "SUITE" : dslOnly ? assets.get(id)?.kind : "CASE"),
        )
    )
        throw new Error("BUNDLE_SELECTION_MISMATCH");
    const selectedRoot = assets.get(requirePresent(rootIds[0]));
    const expectedEntries = dslOnly
        ? requirePresent(draft).entryCaseVersionIds
        : selection.suiteVersionId && selectedRoot?.kind === "SUITE"
          ? [...new Set(selectedRoot.document.cases.map((row) => row.versionId))]
          : requirePresent(selection.caseVersionIds);
    if (!equal([...snapshot.entryCaseVersionIds].sort(), [...expectedEntries].sort()))
        throw new Error("BUNDLE_SELECTION_MISMATCH");
    const visited = new Set<string>(),
        visiting = new Set<string>();
    function visit(id: string, kind?: string) {
        const asset = assets.get(id);
        if (!asset || (kind && asset.kind !== kind)) throw new Error("BUNDLE_DEPENDENCY_MISSING");
        if (visiting.has(id) || visiting.size >= 100) throw new Error("BUNDLE_DEPENDENCY_CYCLE");
        if (visited.has(id)) return;
        visiting.add(id);
        const doc = asset.document as unknown as Record<string, unknown>;
        if (asset.kind === "CASE")
            for (const [field, target] of [
                ["catalogVersionId", "ELEMENT_CATALOG"],
                ["datasetVersionId", "DATASET"],
                ["fixtureVersionId", "FIXTURE"],
            ])
                if (doc[requirePresent(field)]) visit(doc[requirePresent(field)] as string, target);
        if (asset.kind === "SUITE")
            for (const row of doc.cases as {
                versionId: string;
                datasetVersionId?: string;
            }[]) {
                visit(row.versionId, "CASE");
                if (row.datasetVersionId) visit(row.datasetVersionId, "DATASET");
            }
        const assertions: Record<string, unknown>[] = [
            ...(asset.kind === "ASSERTION_TEMPLATE" ? (doc.assertions as Record<string, unknown>[]) : []),
        ];
        if (asset.kind === "CASE" || asset.kind === "FLOW")
            for (const step of doc.steps as Record<string, unknown>[]) {
                if (step.action === "callFlow") visit(step.versionId as string, "FLOW");
                assertions.push(
                    ...((step.beforeAssertions as Record<string, unknown>[]) ?? []),
                    ...((step.afterAssertions as Record<string, unknown>[]) ?? []),
                );
            }
        for (const a of assertions) if (a.type === "template") visit(a.versionId as string, "ASSERTION_TEMPLATE");
        visiting.delete(id);
        visited.add(id);
    }
    for (const id of [...rootIds, selection.environmentVersionId]) visit(id);
    if (visited.size !== assets.size) throw new Error("BUNDLE_EXTRA_DEPENDENCY");
    for (const asset of snapshot.assets) {
        if (
            hash(canonicalBytes({ kind: asset.kind, document: asset.document })) !== asset.sha256 ||
            !equal(read(`assets/${asset.versionId}.json`), asset)
        )
            throw new Error("BUNDLE_ASSET_MISMATCH");
        if (!resources.resources.some((r) => r.id === asset.resourceId && r.kind === catalogKind(asset.kind)))
            throw new Error("BUNDLE_RESOURCES_MISSING");
        if (dslOnly && asset.versionId === requirePresent(requirePresent(draft).validationTarget).versionId) continue;
        const version = resources.versions.find((v) => v.id === asset.versionId);
        if (
            !version ||
            version.resourceId !== asset.resourceId ||
            version.sha256 !== asset.sha256 ||
            !equal(version.content, { kind: catalogKind(asset.kind), document: asset.document })
        )
            throw new Error("BUNDLE_ASSET_MISMATCH");
        const prefix = `provenance/${asset.versionId}`;
        const source = read<AssetSnapshotV1>(prefix + "/source.json", "AssetSnapshotV1");
        requireLegacyDatasets(source);
        const descriptor = read<CompiledAssetBundle>(prefix + "/descriptor.json", "CompiledAssetBundle");
        const receipt = read<{
            sourceHash: string;
            compiledBundleSha256: string;
            engineVersion: string;
            compilerTrust: string;
            revision: number;
        }>(prefix + "/receipt.json");
        if (
            source.workspaceId !== manifest.workspaceId ||
            source.engineVersion !== manifest.engineVersion ||
            hash(assetSourceBytes(source as unknown as Record<string, unknown>)) !== source.sourceHash ||
            !equal(
                source.assets.find((a) => a.versionId === asset.versionId),
                asset,
            ) ||
            source.validationTarget?.versionId !== asset.versionId ||
            source.validationTarget?.resourceId !== asset.resourceId ||
            receipt.revision !== source.validationTarget?.revision ||
            receipt.compilerTrust !== "MANAGED" ||
            receipt.sourceHash !== source.sourceHash ||
            receipt.engineVersion !== manifest.engineVersion ||
            descriptor.sourceHash !== source.sourceHash ||
            descriptor.engineVersion !== manifest.engineVersion ||
            hash(requirePresent(contents.get(prefix + "/descriptor.json"))) !== receipt.compiledBundleSha256
        )
            throw new Error("BUNDLE_PROVENANCE_MISMATCH");
        const entries = descriptor.entrypoints.map((e) => e.caseVersionId);
        if (
            new Set(entries).size !== entries.length ||
            !equal([...entries].sort(), [...source.entryCaseVersionIds].sort()) ||
            !!descriptor.validationOnly !== (entries.length === 0) ||
            descriptor.entrypoints.some((e) => !descriptor.files.some((f) => f.path === e.path)) ||
            analyze(source).issues.length ||
            source.assets.some((a) => !equal(a, assets.get(a.versionId))) ||
            (source.authAdapters ?? []).some(
                (a) =>
                    !equal(
                        a,
                        snapshot.authAdapters?.find((current) => current.versionId === a.versionId),
                    ),
            )
        )
            throw new Error("BUNDLE_PROVENANCE_MISMATCH");
        if (
            engine &&
            (descriptor.compilerVersion !== engine.compilerVersion ||
                descriptor.runnerSdkVersion !== engine.runnerSdkVersion ||
                !equal(descriptor.dependencies, engine.dependencies))
        )
            throw new Error("BUNDLE_ENGINE_MISMATCH");
        if (!dslOnly) {
            const prefix = `compiled/${asset.versionId}/`;
            const files = Object.fromEntries(
                [...contents].filter(([p]) => p.startsWith(prefix)).map(([p, raw]) => [p.slice(prefix.length), raw]),
            );
            try {
                verifyFiles(descriptor, files);
            } catch {
                throw new Error("BUNDLE_COMPILED_MISMATCH");
            }
            for (const path of ["package.json", "package-lock.json", "dependencies.json"])
                if (!files[path]?.equals(requirePresent(contents.get("engine/" + path))))
                    throw new Error("BUNDLE_ENGINE_MISMATCH");
            if (!equal(read("engine/dependencies.json"), descriptor.dependencies))
                throw new Error("BUNDLE_ENGINE_MISMATCH");
            try {
                verifyDistribution(
                    {
                        engineVersion: descriptor.engineVersion,
                        runnerSdkVersion: descriptor.runnerSdkVersion,
                        dependencies: descriptor.dependencies,
                        packageJson: requirePresent(files["package.json"]),
                        packageLock: requirePresent(files["package-lock.json"]),
                        files: Object.fromEntries(Object.entries(files).filter(([path]) => path.startsWith("vendor/"))),
                    },
                    manifest.engineVersion,
                );
            } catch {
                throw new Error("BUNDLE_ENGINE_MISMATCH");
            }
        }
        if (!dslOnly)
            for (const file of descriptor.files) {
                const raw = contents.get(`compiled/${asset.versionId}/${file.path}`);
                if (!raw || raw.length !== file.sizeBytes || hash(raw) !== file.sha256)
                    throw new Error("BUNDLE_DEPENDENCY_MISSING");
            }
    }
    const expectedVersionCount = assets.size - (dslOnly ? 1 : 0);
    if (resources.versions.length !== expectedVersionCount) throw new Error("BUNDLE_EXTRA_DEPENDENCY");
    if (draft?.assets.some((a) => !equal(a, assets.get(a.versionId)))) throw new Error("BUNDLE_PROVENANCE_MISMATCH");
    return {
        resources: {
            resources: resources.resources,
            versions: resources.versions.map((version) =>
                version.content.kind === "ASSERTION"
                    ? { ...version, sha256: hash(canonicalBytes(version.content)) }
                    : version,
            ),
        },
        dslOnly,
    };
}
