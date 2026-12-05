import { execFileSync } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { generate } from "orval";

const target = fileURLToPath(new URL("../../../web/src/generated/control-client.ts", import.meta.url));
const mutator = fileURLToPath(new URL("../../../web/src/transport/control-fetch.ts", import.meta.url));
const staging = target.replace(/\.ts$/u, `.generate-${process.pid}.ts`);
const operations = [
    "getWorkspaceRolePolicy",
    "putWorkspaceRolePolicy",
    "getWorkspaceAudit",
    "getSystemAudit",
    "getWorkspaceAuditOptions",
    "getSystemAuditOptions",
];

// Prettier does not wrap JSDoc body text, and the generated output must still satisfy the repository's
// one-hundred-twenty-column gate.
function wrapDocumentation(source: string) {
    const expanded = source.replace(/^([ \t]*)\/\*\* ([^\n]+) \*\/$/gmu, "$1/**\n$1 * $2\n$1 */");
    return expanded.replace(/^( +\* )(?!@)(.+)$/gmu, (_, prefix: string, paragraph: string) => {
        const lines = [prefix];
        for (const word of paragraph.split(" ")) {
            const index = lines.length - 1;
            const line = lines[index]!;
            if (line === prefix) lines[index] = prefix + word;
            else if (line.length + word.length + 1 <= 120) lines[index] = line + " " + word;
            else lines.push(prefix + word);
        }
        return lines.join("\n");
    });
}

try {
    await generate({
        input: {
            target: fileURLToPath(new URL("../openapi/platform.yaml", import.meta.url)),
            parserOptions: { externalRefs: { allow: ["../schemas/platform-v1.schema.json"] } },
            filters: { mode: "include", operationIds: operations },
            override: {
                transformer: (document) => {
                    // The shared JSON transport already unwraps data, so generated functions directly return the
                    // success response model declared by the contract and reuse its fields.
                    const found = new Set<string>();
                    for (const path of Object.values(document.paths ?? {})) {
                        for (const method of ["get", "put"] as const) {
                            const operation = path[method];
                            if (!operation?.operationId || !operations.includes(operation.operationId)) continue;
                            found.add(operation.operationId);
                            const response = operation.responses?.["200"];
                            const media =
                                response && "content" in response ? response.content?.["application/json"] : undefined;
                            const schema = media?.schema;
                            const name =
                                schema && typeof schema === "object" && "$ref" in schema
                                    ? schema.$ref.split("/").at(-1)
                                    : undefined;
                            const envelope = name ? document.components?.schemas?.[name] : undefined;
                            if (
                                !media ||
                                !envelope ||
                                typeof envelope !== "object" ||
                                !("properties" in envelope) ||
                                !envelope.properties?.data
                            ) {
                                throw new Error(`Cannot unwrap response for ${operation.operationId}`);
                            }
                            media.schema = envelope.properties.data;
                        }
                    }
                    if (found.size !== operations.length) throw new Error("A control API operation is missing");
                    return document;
                },
            },
        },
        output: {
            target: staging,
            client: "fetch",
            mode: "single",
            override: {
                mutator: { path: mutator, name: "controlFetch" },
                fetch: { includeHttpResponseReturnType: false, forceSuccessResponse: true },
                useTypeOverInterfaces: true,
            },
        },
    });
    const generated = execFileSync("pnpm", ["exec", "prettier", "--stdin-filepath", target], {
        input: wrapDocumentation(await readFile(staging, "utf8")),
        encoding: "utf8",
    });
    if (process.argv.includes("--check")) {
        if (generated !== (await readFile(target, "utf8"))) throw new Error("Run pnpm contracts:generate");
    } else {
        await writeFile(target, generated);
    }
} finally {
    await rm(staging, { force: true });
}
