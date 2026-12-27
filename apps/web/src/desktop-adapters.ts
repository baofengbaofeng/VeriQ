/**
 * Transport and domain adapters are usable before the desktop view or locales are loaded.
 */
export { ApiError, installHostTransport, scopeAgentFormSignal, type HostTransport } from "./transport/api";
export { canonicalBytes, writableDatasetField } from "@veriq/contracts";
export {
    CloudResourceAdapter,
    LocalResourceAdapter,
    type ResourceAdapter,
    type LocalResourceSnapshot,
} from "./features/resources/adapters";
export {
    CloudReportAdapter,
    LocalReportAdapter,
    type ReportAdapter,
    type LocalReportSnapshot,
} from "./features/reports/adapters";
export { CloudBundleAdapter, type BundleAdapter } from "./features/bundles/adapters";
export { CloudAgentAdapter } from "./features/agent/adapters";
export { CloudAiAdapter } from "./features/ai/adapters";
export type { TemporaryTableTransport } from "./features/temporary-tables/temporary-table";
export { publicationCandidate, publishCandidate, verifyCandidate } from "./features/resources/candidate";
