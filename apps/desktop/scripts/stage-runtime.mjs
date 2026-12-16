import { mkdir, copyFile, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { desktopInventory } from "./desktop-inventory.mjs";

/**
 * The Runtime's online and offline modules locate existing workers in the same directory and the parent execution
 * directory respectively, and after bundling the main entry stays adjacent to the chunks; only the same reviewed source
 * is copied here, with no new executor or dynamic code entry created.
 */
const root = resolve("../runtime");
const files = [];
for (const target of ["out/main", "out/execution"]) {
    await mkdir(target, { recursive: true });
    for (const name of [
        "worker.mjs",
        "provider.mjs",
        "compile-entry.mjs",
        "archive.mjs",
        "controlled-command.mjs",
        "controlled-child.mjs",
        "controlled-child-protocol.mjs",
        "controlled-child-preload.mjs",
    ]) {
        const source = resolve(root, "src/execution", name);
        await copyFile(source, resolve(target, name));
        files.push({
            path: target + "/" + name,
            sha256: createHash("sha256")
                .update(await readFile(source))
                .digest("hex"),
        });
    }
}
if (process.platform === "linux" && !process.argv.includes("--gui-only")) {
    await mkdir("build", { recursive: true });
    await copyFile(resolve(root, "build/veriq_runner"), resolve("build/veriq_runner"));
    files.push({
        path: "build/veriq_runner",
        sha256: createHash("sha256")
            .update(await readFile("build/veriq_runner"))
            .digest("hex"),
    });
}
await writeFile("out/runtime-files.json", JSON.stringify(files, null, 4) + "\n");

/**
 * Product licenses and third-party notices must enter the same reviewable inventory as the actual local GUI bytes, not
 * remain only in the development checkout; after copying they are bound by the external GUI digest, and subsequent
 * license and SBOM gates must still check the real target dependencies rather than treating the presence of text as a
 * completed license audit.
 */
await copyFile(resolve("../LICENSE"), resolve("out/LICENSE"));
await copyFile(resolve("../THIRD_PARTY_NOTICES.md"), resolve("out/THIRD_PARTY_NOTICES.md"));

/**
 * The local GUI byte inventory is produced after all existing worker copies are complete and is placed outside out to
 * avoid digest recursion; this is only for independent review to bind the real build inputs, and the installer must
 * compare against an external expectation rather than automatically treating this self-reported digest as approval.
 */
const inventory = await desktopInventory("out");
await writeFile("desktop-inventory.json", inventory.bytes);
