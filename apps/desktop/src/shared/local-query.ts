import type { PlatformComponents, PlatformPaths, ResourceKind } from "@veriq/contracts";
type S = PlatformComponents["schemas"];

/**
 * 本地协议只允许明确的集合、稳定标识及类型化条件，宿主按选定工作区重新验证每次调用。
 */
export type PageQuery = { page?: number; size?: number; q?: string };
type TableQueryParameters = NonNullable<
    PlatformPaths["/api/v1/workspaces/{workspaceId}/table-queries/{queryId}"]["get"]["parameters"]["query"]
>;
export type TablePageQuery = PageQuery &
    Pick<TableQueryParameters, "choiceField" | "stepIndex" | "exactChoice" | "rowType">;
export type ResourceQuery = PageQuery & {
    kind?: ResourceKind;
    status?: S["ResourceDTO"]["status"];
    key?: string;
    excludeKind?: string;
    excludeStatus?: S["ResourceDTO"]["status"];
};
export type HistoryQuery = PageQuery & {
    state?: "RUNNING" | "FINISHED" | "QUARANTINED";
    uploadState?: "PENDING" | "COMPLETE";
};
export type ResourceRead =
    | { collection: "resources"; query?: ResourceQuery | undefined }
    | {
          collection: "versionOptions";
          query?: PageQuery & { kind?: ResourceKind; excludeArchived?: boolean; resourceId?: string };
      }
    | { collection: "versions" | "dependents"; resourceId: string; query?: PageQuery | undefined }
    | { collection: "versionOption"; versionId: string }
    | { collection: "resource" | "draft"; resourceId: string }
    | { collection: "version" | "sourceFiles"; resourceId: string; versionId: string }
    | { collection: "sourcePage"; resourceId: string; versionId: string; query?: PageQuery & { exactPath?: string } }
    | { collection: "scope" };
export type LocalRead =
    | ({ operation: "readResource"; workspaceId: string; bundleId: string } & ResourceRead)
    | { operation: "operationAuditPage"; query?: PageQuery | undefined }
    | { operation: "bundlePage"; workspaceId: string; query?: PageQuery & { debug?: boolean } }
    | { operation: "historyPage"; workspaceId: string; query?: HistoryQuery | undefined }
    | { operation: "runPage" | "auditPage"; workspaceId: string; query?: PageQuery | undefined }
    | { operation: "reportHeader"; workspaceId: string; runId: string }
    | { operation: "casesPage"; workspaceId: string; runId: string; query?: PageQuery | undefined }
    | { operation: "reportDisplay"; workspaceId: string; runId: string; attemptId: string }
    | {
          operation: "artifactPage";
          workspaceId: string;
          runId: string;
          attemptId: string;
          query?: PageQuery | undefined;
      }
    | { operation: "reportEvents"; workspaceId: string; runId: string; attemptId: string; afterSequence: number };
type Phase = import("../renderer/recording/draft-model").StepPhase;
type Dataset = import("@veriq/contracts").DatasetV1 | import("@veriq/contracts").DatasetV2;
export type RecordingChoiceSource =
    | { type: "columns"; versionId: string; document: Dataset }
    | {
          type: "workspace";
          document?: Dataset;
          variables?: string;
          phases: Record<Phase, import("./recording-draft").DraftStep[]>;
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
    phase?: Phase;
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
