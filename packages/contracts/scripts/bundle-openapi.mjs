import { writeFile } from "node:fs/promises";
import { bundle, createConfig } from "@redocly/openapi-core";

const [source, destination] = process.argv.slice(2);
const config = await createConfig({});
const result = await bundle({ ref: source, config, dereference: false });
const errors = result.problems.filter(({ severity }) => severity === "error");
if (errors.length > 0) {
    throw new Error(errors.map(({ message }) => message).join("\n"));
}
await writeFile(destination, JSON.stringify(result.bundle.parsed));
