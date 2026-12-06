import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

/**
 * Each desktop acceptance run issues one random handoff identifier and clears old manifests only during global setup.
 *
 * A restarted worker inherits the same-round identifier and must not read last round's success archive to pass.
 * Old private archives are kept for diagnostics while only the fixed handoff file is removed; the new manifest,
 * bound to both the candidate and this round's identifier, is written only after this round completes the
 * real workflow.
 */
export default async function prepareDesktopSuite(): Promise<void> {
    const root = resolve("..");
    const evidence = resolve(root, process.env.VERIQ_DESKTOP_EVIDENCE ?? ".superpowers/sdd/veriq-1/evidence/t19");
    await mkdir(evidence, { recursive: true });
    const suiteId = randomUUID();
    process.env.VERIQ_DESKTOP_SUITE_ID = suiteId;
    await rm(resolve(evidence, "connected-workflow-fixture.json"), { force: true });
    await writeFile(resolve(evidence, "desktop-suite.json"), JSON.stringify({ suiteId }, null, 4) + "\n");
}
