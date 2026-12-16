import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { format, resolveConfig } from "prettier";

const formatting = await resolveConfig(fileURLToPath(import.meta.url));

/**
 * The three host contracts are generated directly in the repository's unified format, ensuring that re-running the
 * generator can verify existing versions character by character and show only real protocol changes.
 */
async function writeGenerated(name, content) {
    const target = new URL(`../src/shared/${name}`, import.meta.url);
    const generated = await format(content, { ...formatting, filepath: fileURLToPath(target) });
    if (process.argv.includes("--check")) {
        if ((await readFile(target, "utf8")) !== generated) {
            console.error(`${name} is stale. Run node apps/desktop/scripts/generate-operations.mjs`);
            process.exitCode = 1;
        }
        return;
    }
    await writeFile(target, generated);
}

/**
 * Cloud business operations callable by the desktop are listed in src-tauri/operations.json. Read the existing
 * OpenAPI to avoid duplicating routes and payload types, and newly added server endpoints do not automatically become
 * new permissions for the renderer process.
 */
const document = JSON.parse(
    await readFile(new URL("../../../packages/contracts/openapi/platform.yaml", import.meta.url)),
);
const approval = JSON.parse(await readFile(new URL("../src-tauri/operations.json", import.meta.url)));
const mappings = new Map(Object.entries(approval).map(([name, rule]) => [rule.operation ?? name, { name, ...rule }]));
const catalog = {};
const types = { cloud: [], local: [], download: [], stream: [] };
for (const [path, item] of Object.entries(document.paths)) {
    for (const [method, operation] of Object.entries(item)) {
        const mapping = mappings.get(operation.operationId);
        if (!mapping) continue;
        const { name, channel, handler } = mapping;
        if (!Object.hasOwn(types, channel) || (channel === "local") !== !!handler) throw Error(name);
        if (!operation.security?.some((security) => Object.hasOwn(security, "EmployeeOAuth"))) continue;
        if (operation["x-veriq-host-only"]) continue;
        const parameters = (operation.parameters ?? []).map((parameter) =>
            parameter.$ref ? document.components.parameters[parameter.$ref.split("/").at(-1)] : parameter,
        );
        const request =
            mapping.request ?? operation.requestBody?.content?.["application/json"]?.schema?.$ref?.split("/").at(-1);
        const ids = parameters.filter((parameter) => parameter.in === "path").map((parameter) => parameter.name);
        const queries = Object.fromEntries(
            parameters
                .filter((parameter) => parameter.in === "query")
                .map(({ name, schema, explode }) => [
                    name,
                    schema.type === "array" ? { ...schema, explode: explode ?? true } : schema,
                ]),
        );
        const idempotency = parameters.some(
            (parameter) => parameter.in === "header" && parameter.name === "Idempotency-Key",
        );
        const agentForm = (operation.parameters ?? []).some(
            (parameter) => parameter.$ref === "#/components/parameters/AgentFormOrigin",
        );
        const binary = Object.hasOwn(operation.responses?.["200"]?.content ?? {}, "application/octet-stream");
        catalog[name] = {
            channel,
            ...(handler ? { handler } : {}),
            path: mapping.path ?? path,
            ...(mapping.path && !mapping.operation ? { adapterPath: path } : {}),
            method: method.toUpperCase(),
            ids,
            queries,
            request: request ?? null,
            idempotency,
            ...(agentForm ? { agentForm: true } : {}),
            kind:
                channel === "stream"
                    ? "stream"
                    : binary || name === "getCIJUnit"
                      ? "binary"
                      : name === "getPublishedCompiledSource"
                        ? "source"
                        : "json",
        };
        const multi = Object.values(queries).some((query) => query.type === "array");
        const body =
            request === "DraftTrial"
                ? "DraftTrial"
                : request === "MemberRemoval"
                  ? "{expectedRevision:number}"
                  : request === "MemberWrite" && name === "updateMember"
                    ? 'S["MemberWrite"] & {expectedRevision:number}'
                    : `S[${JSON.stringify(request)}]`;
        types[channel].push(
            [
                "    | {",
                `        operation: ${JSON.stringify(name)};`,
                ...(ids.length
                    ? ["        params: {", ...ids.map((id) => `            ${id}: string;`), "        };"]
                    : []),
                ...(Object.keys(queries).length
                    ? [`        query?: Record<string, string | number | boolean${multi ? " | string[]" : ""}>;`]
                    : []),
                ...(request ? [`        data: ${body};`] : []),
                ...(agentForm ? ["        agentFormTurnId?: string;"] : []),
                ...(idempotency ? ["        idempotencyKey: string;"] : []),
                "    }",
            ].join("\n"),
        );
    }
}
if (Object.keys(catalog).length !== Object.keys(approval).length)
    throw Error("Missing or ineligible desktop operation");
await writeGenerated("operations.generated.json", JSON.stringify(catalog, null, 4) + "\n");
await writeGenerated(
    "operations.generated.ts",
    [
        "/**",
        " * Generated by generate-operations.mjs from the explicit desktop allowlist and OpenAPI; business request",
        " * types permit only fixed operations and contract payloads. Modify the generator and regenerate; do not",
        " * expand host permissions directly.",
        " */",
        'import type { PlatformComponents } from "@veriq/contracts";',
        'type S = PlatformComponents["schemas"];',
        `export type DraftTrial = {
            draftValidationJobId: string;
            environmentVersionId: string;
            roleKeys: [string];
            browsers: ["chromium"];
            runtimeIds: [string];
            variables: Record<string, unknown>;
            dataRowKeys?: string[];
        };`,
        ...Object.entries(types).map(
            ([kind, rows]) => `export type ${kind[0].toUpperCase() + kind.slice(1)}Operation =\n${rows.join("\n")};\n`,
        ),
        "export type RequestOperation = CloudOperation | LocalOperation;",
    ].join("\n"),
);

/**
 * Payloads such as the OpenAPI login body are not part of the platform DSL definition set, so the generation stage
 * keeps the namespaces of both definitions and rewrites references; the host then checks the complete payload with
 * its JSON Schema validator.
 */
const platform = JSON.parse(
    await readFile(new URL("../../../packages/contracts/schemas/platform-v1.schema.json", import.meta.url)),
);
const definitions = { ...platform.$defs };
for (const [name, schema] of Object.entries(document.components.schemas)) {
    const normalized = JSON.stringify(schema)
        .replaceAll("#/components/schemas/", "#/$defs/api_")
        .replaceAll("../schemas/platform-v1.schema.json#/$defs/", "#/$defs/");
    definitions["api_" + name] = JSON.parse(normalized);
}
// Request types specific to the Rust control API are not present in the platform DSL.
const control = JSON.parse(await readFile(new URL("../../../contracts/openapi/v1/openapi.yaml", import.meta.url)));
for (const [name, { bodyRoute }] of Object.entries(approval)) {
    if (!bodyRoute) continue;
    const { request, method } = catalog[name];
    const body = control.paths[bodyRoute][method.toLowerCase()].requestBody.content["application/json"].schema;
    if (body.additionalProperties !== false || !request) throw Error(name);
    definitions["api_" + request] = body;
}
await writeGenerated(
    "validation.generated.json",
    JSON.stringify(
        {
            $schema: "https://json-schema.org/draft/2020-12/schema",
            $id: "https://veriq.invalid/desktop-inputs",
            $defs: definitions,
        },
        null,
        4,
    ) + "\n",
);
