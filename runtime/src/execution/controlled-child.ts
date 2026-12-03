/**
 * The VeriQ TypeScript entry only forwards the named values and public types of the shared MJS, so existing source
 * consumers keep the original import path; the Worker can later import the same implementation directly with ordinary
 * Node, avoiding a runtime dependency on the checkout's type loader.
 * This file creates no observation state, listeners, or protocol parsers.
 * Lifecycle and cancellation permissions are managed uniformly by controlled-child.mjs.
 * Type declarations live in the corresponding d.mts, and the original interface names remain compatible.
 */
export { trackObservedCli } from "./controlled-child.mjs";
/**
 * The original public types remain named forwards defined uniformly by the shared declaration, so consumers need not
 * change the TypeScript import path; the new cancellation method belongs to the same return interface and introduces no
 * second runtime implementation or forked option contract.
 */
export type { ObservedCliOptions, CliExitObservation, ControlledChildResult } from "./controlled-child.mjs";
