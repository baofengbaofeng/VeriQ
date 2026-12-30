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
    // Reject template markers throughout a static selector, including quoted text. Quoting may protect
    // a selector combinator but must not enable runtime interpolation.
    if (!value.trim() || value.length > 4096 || value.includes("{{")) return false;
    // Track only the lexical context needed to detect an unquoted engine separator. The browser's
    // selector engine remains responsible for accepting the complete CSS or XPath expression.
    let quote = "";
    for (let i = 0; i < value.length; i++) {
        const character = requirePresent(value[i]);
        // Skip the escaped character before processing quote transitions. An escaped quote belongs to
        // its literal and must not expose later literal characters as selector syntax.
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
