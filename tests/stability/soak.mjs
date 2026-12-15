// Use the same disposable Linux test stack and environment as benchmarks/runtime.mjs.
// SLOTS=2 TASKS=16 WINDOW_BATCHES=10 node tests/stability/soak.mjs
// SECONDS_TO_RUN defaults to 7 days. Always finish the last batch and verify its evidence.
import { run } from "../../benchmarks/runtime.mjs";

await run("soak");
