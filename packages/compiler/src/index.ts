/**
 * Collects dependency utilities, snapshot analysis, artifact compilation, and diagnostic projection for Node
 * callers; the compilation plan types shared with the execution side are still defined by the contracts package.
 * Analysis returns issues and a plan; compilation requires no issues and provides fixed engine distribution
 * inputs; diagnostic projection emits restricted structured failure information.
 */

export * from "./dependency.js";
export * from "./validate.js";
export * from "./compile.js";
export * from "./diagnostics.js";
