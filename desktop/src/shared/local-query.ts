import type { PlatformComponents, PlatformPaths } from "@veriq/contracts";
import type { StepPhase } from "./recording-draft.js";

import type { HistoryQuery, PageQuery, ReportCasesQuery, ResourceRead } from "@veriq/runtime/local-query";
export type { HistoryQuery, PageQuery, ResourceQuery, ResourceRead } from "@veriq/runtime/local-query";

type S = PlatformComponents["schemas"];
type TableQueryParameters = NonNullable<
    PlatformPaths["/api/v1/workspaces/{workspaceId}/table-queries/{queryId}"]["get"]["parameters"]["query"]
>;
export type TablePageQuery = PageQuery &
    Pick<TableQueryParameters, "choiceField" | "stepIndex" | "exactChoice" | "rowType">;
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
export type RecordingChoiceSource =
    | { type: "columns"; versionId: string; document: Dataset }
    | {
          type: "workspace";
          document?: Dataset;
          variables?: string;
          phases: Record<StepPhase, import("./recording-draft").DraftStep[]>;
          candidates: import("./recording").RecordingCandidate[];
      };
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
export type TableSource = { workspaceId: string; bundleId?: string };
export type TableCommand = TableSource &
    (
        | {
              action: "create";
              kind: S["TableQueryCreate"]["kind"] | "RECORDING_CHOICES";
              rows: S["TableQueryCreate"]["rows"] | Uint8Array;
          }
        | { action: "source"; source: RecordingChoiceSource }
        | { action: "choices"; id: string; revision: number; query: PageQuery; selector?: ChoiceSelector }
        | { action: "choice"; id: string; revision: number; rowId: string; versionId: string }
        | { action: "replace"; id: string; revision: number; rows: S["TableQueryCreate"]["rows"] | Uint8Array }
        | { action: "query"; id: string; revision: number; query: TablePageQuery }
        | { action: "close"; id: string }
        | { action: "preflight"; data: S["TableImportPreviewRequest"] }
    );
