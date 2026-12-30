import { requirePresent } from "./required.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import schema from "../schemas/platform-v1.schema.json" with { type: "json" };

/**
 * The default contract validator compiles on demand in trusted Node or the original Web environment; the desktop
 * shared build replaces this module with a static function generated from the same Ajv configuration; portable
 * JSON checks and error mapping are still handled by the unified contract entry.
 */
const ajv = new Ajv2020({ allErrors: true, strict: true, validateFormats: true });
addFormats.default(ajv);
ajv.addSchema(schema);
let quick: Ajv2020 | undefined;

/**
 * Returns an Ajv function from an already existing contract definition; callers reach here only after validating
 * the name; this narrow boundary lets CSP-restricted desktops compile all definitions at build time without
 * introducing a second validation rule set or trimming field checks.
 */
export function schemaValidator(name: string, stopAtFirstError = false) {
    // Keep the fast success path in a separate validator instance. Changing the shared validator's
    // error mode would make subsequent form submissions lose field-level diagnostics.
    if (stopAtFirstError && !quick) {
        quick = new Ajv2020({ allErrors: false, strict: true, validateFormats: true });
        addFormats.default(quick);
        quick.addSchema(schema);
    }
    // Resolve the definition against the registered schema ID so nested references use the same
    // document root in either mode. An absent validator is a contract installation error.
    return requirePresent((stopAtFirstError ? requirePresent(quick) : ajv).getSchema(`${schema.$id}#/$defs/${name}`));
}
