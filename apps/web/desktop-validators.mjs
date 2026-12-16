import { createRequire } from "node:module";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

/**
 * The desktop shared build uses the Ajv and format libraries already locked by the contracts package to
 * generate standalone validator functions, so the running renderer no longer compiles strings; the replacement
 * targets only the contracts-internal validator module, and the default entries of the main process and
 * standalone Node are unaffected.
 */
export function desktopValidators() {
    const contracts = resolve("../../packages/contracts");
    const require = createRequire(resolve(contracts, "package.json"));
    const { Ajv2020 } = require("ajv/dist/2020.js");
    const formats = require("ajv-formats");
    const standalone = require("ajv/dist/standalone").default;
    const output = resolve("dist-desktop/validators.cjs");
    return {
        name: "veriq-static-desktop-validators",
        enforce: "pre",
        async buildStart() {
            const schema = JSON.parse(await readFile(resolve(contracts, "schemas/platform-v1.schema.json"), "utf8"));
            const ajv = new Ajv2020({
                allErrors: true,
                strict: true,
                validateFormats: true,
                code: { source: true },
            });
            formats(ajv);
            ajv.addSchema(schema);
            const validators = Object.fromEntries(
                Object.keys(schema.$defs).map((name) => [name, `${schema.$id}#/$defs/${name}`]),
            );
            // The official generator keeps runtime references for format validation; resolve absolute dependency
            // paths against the contracts package for Vite bundling, so the output retains no local paths or
            // scripts that require an extra download.
            const generated = standalone(ajv, validators).replace(
                /require\("([^" ]+)"\)/g,
                (_match, id) => `require(${JSON.stringify(require.resolve(id))})`,
            );
            const quick = new Ajv2020({
                allErrors: false,
                strict: true,
                validateFormats: true,
                code: { source: true },
            });
            formats(quick);
            quick.addSchema(schema);
            const quickSource = standalone(
                quick,
                Object.fromEntries(
                    ["DatasetDocument", "ResourceDocumentV1"].map((name) => [name, `${schema.$id}#/$defs/${name}`]),
                ),
            ).replace(/require\("([^" ]+)"\)/g, (_match, id) => `require(${JSON.stringify(require.resolve(id))})`);
            await mkdir(resolve("dist-desktop"), { recursive: true });
            await writeFile(
                output,
                generated +
                    "\nconst quickValidators = (() => { const exports = {};\n" +
                    quickSource +
                    "\nreturn exports; })();\n" +
                    "exports.schemaValidator = (name, quick = false) => " +
                    "(quick && quickValidators[name]) || exports[name];\n",
            );
        },
        resolveId(source, importer) {
            if (source === "./validators.js" && importer === resolve(contracts, "src/index.ts")) return output;
        },
    };
}
