/**
 * Exposes role options from the current shared contract and checks the engine boundary of fixed selectors,
 * keeping value constraints consistent across the editor, compiler, and executor.
 */
import { requirePresent } from "./required.js";
import schema from "../schemas/platform-v1.schema.json" with { type: "json" };
import type { LocatorV1 } from "./types.generated.js";

/**
 * All roles come from the locked Playwright support set; contract tests verify changes after toolchain
 * upgrades, avoiding a hand-maintained subset that misses valid roles.
 */
export const ariaRoles = Object.freeze(
    requirePresent(requirePresent(schema.$defs.LocatorV1.oneOf[1]).properties.role).enum,
) as readonly Extract<LocatorV1, { by: "role" }>["role"][];

/**
 * Fixed selectors forbid template bindings and unquoted cross-engine combinators; identical characters inside
 * strings are retained as selector literals and are not executed.
 */
export function isStaticLocatorSelector(value: string): boolean {
    if (!value.trim() || value.length > 4096 || value.includes("{{")) return false;
    let quote = "";
    for (let i = 0; i < value.length; i++) {
        const character = requirePresent(value[i]);
        if (character === "\\") {
            i++;
            continue;
        }
        if (quote) {
            if (character === quote) quote = "";
            continue;
        }
        if (character === '"' || character === "'") {
            quote = character;
            continue;
        }
        if (character === ">" && value[i + 1] === ">") return false;
    }
    return true;
}
