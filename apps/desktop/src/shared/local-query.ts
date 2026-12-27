import type { PlatformComponents, PlatformPaths } from "@veriq/contracts";
import type { StepPhase } from "./recording-draft.js";

import type { HistoryQuery, PageQuery, ReportCasesQuery, ResourceRead } from "./query-types";
export type { HistoryQuery, PageQuery, ResourceQuery, ResourceRead } from "./query-types";

type S = PlatformComponents["schemas"];
type TableQueryParameters = NonNullable<
    PlatformPaths["/api/v1/workspaces/{workspaceId}/table-queries/{queryId}"]["get"]["parameters"]["query"]
>;
/**
 * Reuses the contract's selector fields for a host-side page. A step index belongs to
 * the original editing sequence and remains stable when filtering or changing pages.
 */
export type TablePageQuery = PageQuery &
    Pick<TableQueryParameters, "choiceField" | "stepIndex" | "exactChoice" | "rowType">;
/**
 * Looks up a saved ID outside the visible page. The native reader rejects simultaneous
 * exact and free-text filters so a stale search cannot hide a still-valid binding.
 */
export type RecordingChoiceQuery = PageQuery & Pick<TableQueryParameters, "exactChoice">;
/**
 * Describes local reads by business identity. The native service resolves files and
 * checks the requested workspace, bundle or attempt before exposing a result.
 */
export type LocalRead =
    | ({ operation: "readResource"; workspaceId: string; bundleId: string } & ResourceRead)
    | { operation: "operationAuditPage"; query?: PageQuery | undefined }
    | { operation: "bundlePage"; workspaceId: string; query?: PageQuery & { debug?: boolean } }
    | { operation: "historyPage"; workspaceId: string; query?: HistoryQuery | undefined }
    | { operation: "runPage" | "auditPage"; workspaceId: string; query?: PageQuery | undefined }
    | { operation: "reportHeader"; workspaceId: string; runId: string }
    | { operation: "casesPage"; workspaceId: string; runId: string; query?: ReportCasesQuery | undefined }
    | { operation: "reportDisplay"; workspaceId: string; runId: string; attemptId: string }
    | {
          operation: "artifactPage";
          workspaceId: string;
          runId: string;
          attemptId: string;
          query?: PageQuery | undefined;
      }
    | { operation: "reportEvents"; workspaceId: string; runId: string; attemptId: string; afterSequence: number };
type Dataset = import("@veriq/contracts").DatasetV1 | import("@veriq/contracts").DatasetV2;
/**
 * Supplies a snapshot for one native reader. Column bindings retain the reviewed
 * dataset version. Step selectors need the original phases to compute what was visible
 * at the selected step before applying search and pagination.
 */
export type RecordingChoiceSource =
    | { type: "columns"; versionId: string; document: Dataset }
    | {
          type: "workspace";
          document?: Dataset;
          variables?: string;
          phases: Record<StepPhase, import("./recording-draft").DraftStep[]>;
          candidates: import("./recording").RecordingCandidate[];
      };
/**
 * Selects a family of options within a recording snapshot. Step-specific fields require
 * both phase and step ID. Post-action page choices may include a page opened by that step.
 */
export type ChoiceSelector = {
    field:
        | "bindings"
        | "pages"
        | "afterPages"
        | "network"
        | "requests"
        | "responses"
        | "sources"
        | "locators"
        | "stepLocators";
    phase?: StepPhase;
    stepId?: string;
};
/**
 * Identifies the workspace and optional offline bundle associated with a temporary table.
 * The host checks this scope even when a caller already holds the reader ID.
 */
export type TableSource = { workspaceId: string; bundleId?: string };
/**
 * Creation returns a handle and revision. Reads and replacements name that revision
 * so a late request cannot validate an option against a newer set of rows. A close
 * request only releases the handle and never publishes an editing snapshot.
 */
export type TableCommand = TableSource &
    (
        | {
              action: "create";
              kind: S["TableQueryCreate"]["kind"] | "RECORDING_CHOICES";
              rows: S["TableQueryCreate"]["rows"] | Uint8Array;
          }
        | { action: "source"; source: RecordingChoiceSource }
        | { action: "choices"; id: string; revision: number; query: RecordingChoiceQuery; selector?: ChoiceSelector }
        | { action: "choice"; id: string; revision: number; rowId: string; versionId: string }
        | { action: "replace"; id: string; revision: number; rows: S["TableQueryCreate"]["rows"] | Uint8Array }
        | { action: "query"; id: string; revision: number; query: TablePageQuery }
        | { action: "close"; id: string }
        | { action: "preflight"; data: S["TableImportPreviewRequest"] }
    );
