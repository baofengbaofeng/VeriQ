import type { PlatformComponents, ResourceKind } from "@veriq/contracts";
type LocalPageQuery = { page?: number; size?: number; q?: string; sort?: string };

type S = PlatformComponents["schemas"];
export type PageQuery = LocalPageQuery;
export type ReportCasesQuery = PageQuery & { status?: S["ReportCaseStatus"]; caseExecutionId?: string };
export type ResourceQuery = PageQuery & {
    kind?: ResourceKind;
    status?: S["ResourceDTO"]["status"];
    key?: string;
    excludeKind?: string;
    excludeStatus?: S["ResourceDTO"]["status"];
};
export type ResourceDependentsQuery = PageQuery & { kinds?: string; status?: S["ResourceDTO"]["status"] };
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
    | { collection: "versions"; resourceId: string; query?: PageQuery | undefined }
    | { collection: "dependents"; resourceId: string; query?: ResourceDependentsQuery | undefined }
    | { collection: "versionOption"; versionId: string }
    | { collection: "resource" | "draft"; resourceId: string }
    | { collection: "version" | "sourceFiles"; resourceId: string; versionId: string }
    | { collection: "sourcePage"; resourceId: string; versionId: string; query?: PageQuery & { exactPath?: string } }
    | { collection: "scope" };
