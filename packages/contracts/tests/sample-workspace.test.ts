import { requirePresent } from "../src/required.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { validateSchema, type ElementCatalogV1 } from "../src/index.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const directory = root + "fixtures/sample-workspace/";
const manifest = JSON.parse(readFileSync(directory + "manifest.json", "utf8")) as {
    order: string[];
    versionAliases: Record<string, string>;
};
const sample = {
    manifest,
    sourceInventory: JSON.parse(readFileSync(directory + "inventory.json", "utf8")) as Record<string, string>,
    assets: Object.fromEntries(
        manifest.order.map((key) => {
            if (!/^[a-z]+$/.test(key)) throw Error("Invalid sample key");
            return [key, JSON.parse(readFileSync(directory + "assets/" + key + ".json", "utf8"))];
        }),
    ) as Record<string, { document: unknown }>,
};

test("the sample preserves its dependency order and distinct aliases", () => {
    expect(manifest.order).toEqual(["catalog", "dataset", "fixture", "flow", "case", "suite", "environment"]);
    const aliases = Object.values(manifest.versionAliases);
    expect(new Set(aliases).size).toBe(10);
    expect(Object.keys(manifest.versionAliases).sort()).toEqual(
        [...manifest.order, "adapter", "business", "fixture-secret"].sort(),
    );
});

test("sample catalog document satisfies the current locator contract", () => {
    const mirror = JSON.parse(readFileSync(root + "fixtures/sample-workspace/assets/catalog.json", "utf8"));
    expect(validateSchema("ElementCatalogV1", mirror.document)).toEqual([]);
});

test("sample catalogs reject the retired locator discriminator without an alias", () => {
    const catalog = structuredClone(requirePresent(sample.assets.catalog).document) as ElementCatalogV1;
    const legacy = { ...catalog, elements: [{ ...catalog.elements[0], locator: { by: "testId", value: "name" } }] };
    expect(validateSchema("ElementCatalogV1", legacy)).not.toEqual([]);
});

test("sample package inventory binds every manifest and asset byte", () => {
    for (const [path, hash] of Object.entries(sample.sourceInventory)) {
        const packaged = readFileSync(directory + path);
        expect(createHash("sha256").update(packaged).digest("hex"), path).toBe(hash);
    }
    expect(Object.keys(sample.sourceInventory).sort()).toEqual(
        ["manifest.json", ...sample.manifest.order.map((key) => `assets/${key}.json`)].sort(),
    );
});

test("sample case references retain manifest aliases and catalog targets", () => {
    const document = requirePresent(sample.assets.case).document as {
        catalogVersionId: string;
        datasetVersionId: string;
        fixtureVersionId: string;
        steps: { target?: string; versionId?: string; afterAssertions?: { target?: string }[] }[];
    };
    for (const key of ["catalog", "dataset", "fixture"] as const) {
        expect(document[`${key}VersionId`]).toBe(sample.manifest.versionAliases[key]);
    }
    expect(document.steps.find((step) => step.versionId)?.versionId).toBe(sample.manifest.versionAliases.flow);
    const catalog = requirePresent(sample.assets.catalog).document as ElementCatalogV1;
    const targets = new Set(catalog.elements.map((element) => element.key));
    for (const step of document.steps) {
        if (step.target) expect(targets.has(step.target)).toBe(true);
        for (const assertion of step.afterAssertions ?? []) {
            if (assertion.target) expect(targets.has(assertion.target)).toBe(true);
        }
    }
});
