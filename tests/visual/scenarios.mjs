import { readFile } from "node:fs/promises";

const profiles = [
    { language: "en", theme: "light", width: 1280, height: 800, scale: 1 },
    { language: "zh", theme: "dark", width: 1440, height: 900, scale: 1 },
    { language: "zh", theme: "light", width: 1024, height: 800, scale: 1 },
    { language: "en", theme: "dark", width: 1280, height: 800, scale: 2 },
];
const primary = ["/login", "/runtimes"];

export function webRoutes(markdown) {
    // Only the first table column owns routes. One row can list several registered addresses.
    const routes = markdown
        .split("\n")
        .filter((line) => /^\|\s*`\//.test(line))
        .flatMap((line) => Array.from(line.split("|")[1].matchAll(/`(\/[^`]*?)`/g), (match) => match[1]));
    if (!primary.every((route) => routes.includes(route))) throw Error("Missing primary Web routes");
    if (routes.length !== new Set(routes).size) throw Error("Duplicate Web route");
    return [...primary, ...routes.filter((route) => !primary.includes(route)), "/unregistered"];
}

export const routeName = (route) => route.slice(1).replace(/:\w+/g, "missing").replaceAll("/", "-") || "root";
export const panelName = (count) => (count < 0 ? "offline" : `slots-${count}`);
export const snapshotKey = (profile, name) =>
    [name, profile.language, profile.theme, profile.width, `${profile.scale}x`].join("-");

/**
 * Both processes and the verifier derive their expected keys independently from this plan.
 */
export async function scenarioPlan(target, inventoryFile = new URL("../e2e/WEB-PAGES.md", import.meta.url)) {
    const expected = new Set();
    const cases = [];
    const routes = target === "web" ? webRoutes(await readFile(inventoryFile, "utf8")) : [];
    for (const [index, profile] of profiles.entries()) {
        const add = (...names) => {
            for (const name of names) {
                const key = snapshotKey(profile, name);
                if (expected.has(key)) throw Error(`Duplicate scenario: ${key}`);
                expected.add(key);
            }
        };
        if (target === "web") {
            const pages = index === 0 ? routes : primary;
            cases.push({ profile, pages, interactive: index === 0 });
            add(...pages.map(routeName));
            if (index === 0)
                add(
                    "language-menu",
                    "device-detail",
                    "device-sharing",
                    "device-confirm",
                    "device-loading",
                    "device-empty",
                    "dataset-invalid-workspace",
                );
        } else if (target === "panel") {
            const slots = index === 0 ? [0, 1, 2, 4, 8, -1] : [4];
            cases.push({ profile, slots });
            add(...slots.map(panelName), "settings");
            if (index === 0) add("slot-reused", "draining", "slots-end", "stale");
        } else throw Error("Unknown visual test target");
    }
    return { expected, cases };
}

export function checkInventory(expected, inventory) {
    const missing = [...expected].filter((name) => !Object.hasOwn(inventory, name));
    const extra = Object.keys(inventory).filter((name) => !expected.has(name));
    if (missing.length || extra.length)
        throw Error(`Scenario inventory mismatch. Missing [${missing.join(", ")}], extra [${extra.join(", ")}]`);
}
